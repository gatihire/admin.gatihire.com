drop table if exists public.calendar_watch;
alter table public.shortlist_share_candidates drop column if exists hold_reason_code;
drop index if exists public.client_interviews_waiting_candidate_idx;
drop index if exists public.client_interviews_candidate_token_idx;
alter table public.client_interviews drop constraint if exists client_interviews_offered_by_check;
alter table public.client_interviews drop constraint if exists client_interviews_candidate_response_check;
alter table public.client_interviews
  drop column if exists rounds_of_times,
  drop column if exists escalated_at,
  drop column if exists automation_paused,
  drop column if exists offered_by,
  drop column if exists rsvp_checked_at,
  drop column if exists rsvp_note,
  drop column if exists client_rsvp,
  drop column if exists candidate_rsvp,
  drop column if exists candidate_note,
  drop column if exists candidate_response,
  drop column if exists candidate_responded_at,
  drop column if exists candidate_reminders,
  drop column if exists candidate_notified_at,
  drop column if exists candidate_token_expires_at,
  drop column if exists candidate_token_hash;
