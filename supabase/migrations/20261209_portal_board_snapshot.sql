-- Employer portal: the same candidate data points in list, board and profile
-- (6 Dec). Adds to portal_board.summary: must_haves {met,partial,total},
-- cv_counts {pros,gaps}, why (first AI-summary highlight, else first CV
-- strength), call_duration. Additive: existing keys unchanged.
CREATE OR REPLACE FUNCTION public.portal_board(p_client uuid, p_job uuid)
 RETURNS TABLE(id uuid, candidate_id uuid, status text, shared_at timestamp with time zone, viewed_at timestamp with time zone, updated_at timestamp with time zone, decided_at timestamp with time zone, decided_by text, note text, reason text, undo_until timestamp with time zone, card_built_at timestamp with time zone, hr_note text, summary jsonb, interview jsonb)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with latest as (
    select distinct on (c.candidate_id) c.*
      from shortlist_shares s
      join shortlist_share_candidates c on c.share_id = s.id
     where s.client_id = p_client and s.job_id = p_job
     order by c.candidate_id, c.created_at desc
  )
  select l.id, l.candidate_id, l.status, l.created_at, l.viewed_at, l.client_updated_at,
         l.decided_at, l.decided_by, l.decision_note, l.pass_reason_code, l.undo_until,
         l.card_built_at, l.hr_note,
         case when l.client_card is null then null else jsonb_build_object(
           'headline', l.client_card->'headline',
           'facts', l.client_card->'facts',
           'verdict', l.client_card#>'{call,verdict}',
           'call_available', l.client_card#>'{call,available}',
           'recording_available', l.client_card#>'{call,recording_available}',
           'resume_score', l.client_card#>'{resume_fit,score}',
           'skills', l.client_card->'skills',
           'evidence', coalesce((
             select jsonb_agg(jsonb_build_object('label', e->'label', 'status', e->'status'))
               from jsonb_array_elements(coalesce(l.client_card#>'{call,evidence}', '[]'::jsonb)) e
           ), '[]'::jsonb),
           'must_haves', (
             select jsonb_build_object('met', count(*) filter (where m->>'status' = 'met'),
                                       'partial', count(*) filter (where m->>'status' = 'partial'),
                                       'total', count(*))
               from jsonb_array_elements(case when jsonb_typeof(l.client_card#>'{resume_fit,must_haves}') = 'array' then l.client_card#>'{resume_fit,must_haves}' else '[]'::jsonb end) m
           ),
           'cv_counts', jsonb_build_object(
             'pros', case when jsonb_typeof(l.client_card#>'{resume_fit,pros}') = 'array' then jsonb_array_length(l.client_card#>'{resume_fit,pros}') else 0 end,
             'gaps', case when jsonb_typeof(l.client_card#>'{resume_fit,gaps}') = 'array' then jsonb_array_length(l.client_card#>'{resume_fit,gaps}') else 0 end
           ),
           'why', coalesce(l.client_card#>>'{brief,highlights,0}', l.client_card#>>'{resume_fit,pros,0}'),
           'call_duration', l.client_card#>'{call,duration_sec}'
         ) end,
         (select jsonb_build_object('status', i.status, 'round', i.round, 'chosen_slot', i.chosen_slot,
                                    'proposed_slots', i.proposed_slots, 'created_at', i.created_at)
            from client_interviews i
           where i.share_candidate_id = l.id and i.status <> 'cancelled'
           order by i.created_at desc limit 1)
    from latest l
$function$;
