-- Partners Portal v1.1 — database for scale.
-- One round-trip per portal page, slim board rows (no transcripts), indexes on
-- the columns the portal filters by. Functions are callable by the service
-- role only: they take a client id as input and must never be reachable with
-- the public key.

-- 1. Indexes
create index if not exists idx_jobs_client on public.jobs (client_id);
create index if not exists idx_ss_client_created on public.shortlist_shares (client_id, created_at desc);
create index if not exists idx_ssc_share_created on public.shortlist_share_candidates (share_id, created_at desc);
create index if not exists idx_ssc_candidate on public.shortlist_share_candidates (candidate_id);
create index if not exists idx_ci_share_candidate_created on public.client_interviews (share_candidate_id, created_at desc);

-- 2. Every share carries its client (admin sets it on new shares since 3 Dec).
update public.shortlist_shares s
   set client_id = j.client_id
  from public.jobs j
 where s.job_id = j.id and s.client_id is null and j.client_id is not null;

-- 3. "New since your last visit"
create table if not exists public.client_role_views (
  contact_id   uuid not null references public.client_contacts(id) on delete cascade,
  job_id       uuid not null references public.jobs(id) on delete cascade,
  last_seen_at timestamptz not null default now(),
  primary key (contact_id, job_id)
);
alter table public.client_role_views enable row level security;

-- 4. Home: one row per role with stage counts and what's new for this contact.
create or replace function public.portal_roles(p_client uuid, p_contact uuid)
returns table (
  job_id uuid, title text, location text,
  pending int, on_hold int, interview_r1 int, interview_r2 int, offer int, rejected int, withdrawn int,
  total int, last_shared_at timestamptz, oldest_pending_at timestamptz, new_since_visit int, last_seen_at timestamptz
)
language sql stable
set search_path = public
as $$
  with latest as (
    select distinct on (s.job_id, c.candidate_id)
           s.job_id, c.candidate_id, c.status, c.created_at
      from shortlist_shares s
      join shortlist_share_candidates c on c.share_id = s.id
     where s.client_id = p_client
     order by s.job_id, c.candidate_id, c.created_at desc
  )
  select l.job_id,
         trim(j.title),
         coalesce(j.city, j.location),
         count(*) filter (where l.status = 'pending')::int,
         count(*) filter (where l.status = 'on_hold')::int,
         count(*) filter (where l.status = 'interview_r1')::int,
         count(*) filter (where l.status = 'interview_r2')::int,
         count(*) filter (where l.status = 'offer')::int,
         count(*) filter (where l.status = 'rejected')::int,
         count(*) filter (where l.status = 'withdrawn')::int,
         count(*)::int,
         max(l.created_at),
         min(l.created_at) filter (where l.status = 'pending'),
         count(*) filter (where l.created_at > coalesce(v.last_seen_at, '-infinity'::timestamptz))::int,
         v.last_seen_at
    from latest l
    join jobs j on j.id = l.job_id
    left join client_role_views v on v.job_id = l.job_id and v.contact_id = p_contact
   group by l.job_id, j.title, j.city, j.location, v.last_seen_at
$$;

-- 5. Board: latest row per candidate with a slim summary of the frozen card.
create or replace function public.portal_board(p_client uuid, p_job uuid)
returns table (
  id uuid, candidate_id uuid, status text, shared_at timestamptz, viewed_at timestamptz,
  updated_at timestamptz, decided_at timestamptz, decided_by text, note text, reason text,
  undo_until timestamptz, card_built_at timestamptz, hr_note text, summary jsonb, interview jsonb
)
language sql stable
set search_path = public
as $$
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
           ), '[]'::jsonb)
         ) end,
         (select jsonb_build_object('status', i.status, 'round', i.round, 'chosen_slot', i.chosen_slot,
                                    'proposed_slots', i.proposed_slots, 'created_at', i.created_at)
            from client_interviews i
           where i.share_candidate_id = l.id and i.status <> 'cancelled'
           order by i.created_at desc limit 1)
    from latest l
$$;

revoke all on function public.portal_roles(uuid, uuid) from public, anon, authenticated;
revoke all on function public.portal_board(uuid, uuid) from public, anon, authenticated;
grant execute on function public.portal_roles(uuid, uuid) to service_role;
grant execute on function public.portal_board(uuid, uuid) to service_role;
