-- Self-serve interview scheduling: client times go straight to the candidate
-- (email + one-tap confirm page on talent.gatihire.com); Google Calendar RSVPs
-- drive what happens after. HR is informed and can override.
alter table public.client_interviews
  add column if not exists candidate_token_hash text,
  add column if not exists candidate_token_expires_at timestamptz,
  add column if not exists candidate_notified_at timestamptz,
  add column if not exists candidate_reminders int not null default 0,
  add column if not exists candidate_responded_at timestamptz,
  add column if not exists candidate_response text,
  add column if not exists candidate_note text,
  add column if not exists candidate_rsvp text,
  add column if not exists client_rsvp text,
  add column if not exists rsvp_note text,
  add column if not exists rsvp_checked_at timestamptz,
  add column if not exists offered_by text,
  add column if not exists automation_paused boolean not null default false,
  add column if not exists escalated_at timestamptz,
  add column if not exists rounds_of_times int not null default 0;

alter table public.client_interviews drop constraint if exists client_interviews_candidate_response_check;
alter table public.client_interviews add constraint client_interviews_candidate_response_check
  check (candidate_response is null or candidate_response in ('picked', 'suggested', 'cant_make_it', 'not_interested'));
alter table public.client_interviews drop constraint if exists client_interviews_offered_by_check;
alter table public.client_interviews add constraint client_interviews_offered_by_check
  check (offered_by is null or offered_by in ('gatihire', 'candidate'));

create unique index if not exists client_interviews_candidate_token_idx
  on public.client_interviews (candidate_token_hash) where candidate_token_hash is not null;
-- The nudge job scans only interviews waiting on the candidate.
create index if not exists client_interviews_waiting_candidate_idx
  on public.client_interviews (candidate_notified_at)
  where status = 'proposed' and candidate_responded_at is null;

alter table public.shortlist_share_candidates
  add column if not exists hold_reason_code text;

-- Google Calendar push channel(s) on the organiser calendar, renewed before expiry.
create table if not exists public.calendar_watch (
  id text primary key,                 -- channel id we chose
  resource_id text not null,
  calendar text not null,
  token_hash text not null,            -- channel token (hashed) to authenticate pushes
  expires_at timestamptz not null,
  sync_token text,
  created_at timestamptz not null default now()
);
alter table public.calendar_watch enable row level security;
