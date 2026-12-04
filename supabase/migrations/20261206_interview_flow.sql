-- Interview flow (employer portal ↔ admin "Client updates").
-- client_interviews is the source of truth for client-facing interviews.
-- Additive only; client_interviews had 0 rows when written.

alter table public.client_interviews
  add column if not exists requested_by_contact_id uuid references public.client_contacts(id) on delete set null,
  add column if not exists duration_min int not null default 45,
  add column if not exists offered_slots jsonb not null default '[]'::jsonb,   -- times GatiHire offers when the client asked us to suggest
  add column if not exists candidate_confirmed_at timestamptz,
  add column if not exists confirmed_by text,                                -- HR email
  add column if not exists reschedule_by text,
  add column if not exists reschedule_reason text,
  add column if not exists feedback_due_at timestamptz,
  add column if not exists job_interview_id uuid references public.job_interviews(id) on delete set null,
  add column if not exists handled_at timestamptz,                           -- HR closed the action item
  add column if not exists handled_by text;

alter table public.client_interviews drop constraint if exists client_interviews_outcome_check;
alter table public.client_interviews add constraint client_interviews_outcome_check
  check (outcome is null or outcome in ('advance','offer','not_selected','candidate_no_show','client_no_show','needs_reschedule'));
alter table public.client_interviews drop constraint if exists client_interviews_reschedule_by_check;
alter table public.client_interviews add constraint client_interviews_reschedule_by_check
  check (reschedule_by is null or reschedule_by in ('client','candidate','gatihire'));

create index if not exists idx_ci_client_status on public.client_interviews (client_id, status, created_at desc);
create index if not exists idx_ci_open on public.client_interviews (created_at desc)
  where status in ('proposed','needs_scheduling','reschedule_requested');

-- Offer outcome, told by the client.
alter table public.shortlist_share_candidates
  add column if not exists offer_response text,
  add column if not exists offer_response_at timestamptz,
  add column if not exists joining_date date,
  add column if not exists offer_response_note text;
alter table public.shortlist_share_candidates drop constraint if exists ssc_offer_response_check;
alter table public.shortlist_share_candidates add constraint ssc_offer_response_check
  check (offer_response is null or offer_response in ('accepted','declined'));

-- Team-wide "seen" for the admin Client updates feed.
alter table public.client_events
  add column if not exists seen_at timestamptz,
  add column if not exists seen_by text;
create index if not exists idx_ce_unseen on public.client_events (created_at desc) where seen_at is null;
