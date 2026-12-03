-- Client Review Portal (plan: client portal, 3 Dec 2026)
-- One personal link per client contact, a curated candidate card per share,
-- interview rounds, an activity log, and archived call recordings.
-- All tables are reached only through server routes with the service role.

-- 1. Personal links ---------------------------------------------------------
create table if not exists public.client_portal_links (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid not null references public.clients(id) on delete cascade,
  contact_email text not null,
  contact_name  text,
  token_hash    text not null unique,          -- sha256(hex) of the raw token; raw token is never stored
  expires_at    timestamptz not null default (now() + interval '90 days'),
  revoked_at    timestamptz,
  last_used_at  timestamptz,
  created_by    uuid,
  created_at    timestamptz not null default now()
);
create index if not exists idx_cpl_client on public.client_portal_links(client_id);
create unique index if not exists uq_cpl_client_contact_active
  on public.client_portal_links(client_id, lower(contact_email)) where revoked_at is null;

-- 2. Share candidates: curated card + client decision detail ----------------
alter table public.shortlist_share_candidates
  add column if not exists client_card      jsonb,
  add column if not exists card_built_at    timestamptz,
  add column if not exists hr_note          text,
  add column if not exists viewed_at        timestamptz,
  add column if not exists decided_by       text,
  add column if not exists pass_reason_code text,
  add column if not exists withdrawn_at     timestamptz,
  add column if not exists withdrawn_reason text;

alter table public.shortlist_share_candidates
  drop constraint if exists shortlist_share_candidates_status_check;
alter table public.shortlist_share_candidates
  add constraint shortlist_share_candidates_status_check
  check (status in ('pending', 'approved', 'rejected', 'on_hold', 'withdrawn'));

alter table public.shortlist_share_candidates
  drop constraint if exists shortlist_share_candidates_pass_reason_check;
alter table public.shortlist_share_candidates
  add constraint shortlist_share_candidates_pass_reason_check
  check (pass_reason_code is null or pass_reason_code in
    ('experience', 'skills', 'salary', 'notice', 'communication', 'location', 'other'));

-- Email delivery status per share (so a failed send is visible and retryable).
alter table public.shortlist_shares
  add column if not exists email_status     text,      -- sent | failed | skipped
  add column if not exists email_error      text,
  add column if not exists email_sent_at    timestamptz;

-- 3. Interviews ---------------------------------------------------------------
create table if not exists public.client_interviews (
  id                  uuid primary key default gen_random_uuid(),
  share_candidate_id  uuid not null references public.shortlist_share_candidates(id) on delete cascade,
  client_id           uuid references public.clients(id) on delete set null,
  round               int  not null default 1,
  mode                text not null default 'video' check (mode in ('phone', 'video', 'in_person')),
  proposed_slots      jsonb not null default '[]'::jsonb,   -- [{start, end}] in UTC ISO
  location_or_link    text,
  interviewer_name    text,
  note                text,
  chosen_slot         jsonb,
  status              text not null default 'proposed'
                        check (status in ('proposed', 'confirmed', 'reschedule_requested', 'cancelled', 'completed', 'needs_scheduling')),
  candidate_message   text,                                 -- free-text reply ("Saturday possible?")
  outcome             text check (outcome is null or outcome in ('selected', 'rejected', 'no_show', 'next_round')),
  outcome_note        text,
  created_by          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  confirmed_at        timestamptz,
  outcome_at          timestamptz
);
create index if not exists idx_ci_share_candidate on public.client_interviews(share_candidate_id);
create index if not exists idx_ci_status on public.client_interviews(status);

-- 4. Activity log ----------------------------------------------------------------
create table if not exists public.client_events (
  id                  bigserial primary key,
  client_id           uuid references public.clients(id) on delete cascade,
  share_id            uuid references public.shortlist_shares(id) on delete set null,
  share_candidate_id  uuid references public.shortlist_share_candidates(id) on delete set null,
  link_id             uuid references public.client_portal_links(id) on delete set null,
  actor_email         text,
  type                text not null,
  meta                jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now()
);
create index if not exists idx_ce_client_time on public.client_events(client_id, created_at desc);
create index if not exists idx_ce_share_candidate on public.client_events(share_candidate_id);

-- 5. Archived recordings ----------------------------------------------------------
create table if not exists public.call_recordings (
  participant_id  uuid primary key references public.phone_screening_participants(id) on delete cascade,
  storage_path    text not null,
  bytes           bigint,
  duration_sec    int,
  source_url      text,
  archived_at     timestamptz not null default now()
);

-- Access: service role only (no client-side policies).
alter table public.client_portal_links enable row level security;
alter table public.client_interviews   enable row level security;
alter table public.client_events       enable row level security;
alter table public.call_recordings     enable row level security;

-- Private bucket for recordings.
insert into storage.buckets (id, name, public)
values ('call-recordings', 'call-recordings', false)
on conflict (id) do update set public = false;
