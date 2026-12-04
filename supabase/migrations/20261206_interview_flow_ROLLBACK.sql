-- Rollback for 20261206_interview_flow.sql (drops only what it added).
drop index if exists public.idx_ce_unseen;
alter table public.client_events drop column if exists seen_at, drop column if exists seen_by;
alter table public.shortlist_share_candidates drop constraint if exists ssc_offer_response_check;
alter table public.shortlist_share_candidates drop column if exists offer_response, drop column if exists offer_response_at, drop column if exists joining_date, drop column if exists offer_response_note;
drop index if exists public.idx_ci_open;
drop index if exists public.idx_ci_client_status;
alter table public.client_interviews drop constraint if exists client_interviews_reschedule_by_check;
alter table public.client_interviews drop constraint if exists client_interviews_outcome_check;
alter table public.client_interviews add constraint client_interviews_outcome_check
  check (outcome is null or outcome in ('selected','rejected','no_show','next_round'));
alter table public.client_interviews
  drop column if exists requested_by_contact_id, drop column if exists duration_min, drop column if exists offered_slots,
  drop column if exists candidate_confirmed_at, drop column if exists confirmed_by, drop column if exists reschedule_by,
  drop column if exists reschedule_reason, drop column if exists feedback_due_at, drop column if exists job_interview_id,
  drop column if exists handled_at, drop column if exists handled_by;
