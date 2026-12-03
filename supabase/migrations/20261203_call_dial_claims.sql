-- One row per outbound dial, keyed by phone number (lib/call-gate.ts).
--
-- The primary key (phone_e164, window_start) is the atomic part: two placements
-- racing for the same number inside the same 3-minute window cannot both
-- insert, so the second one is refused instead of ringing the person twice.
-- The rows also give the gate an exact dial history with the actor
-- (system / hr / candidate), independent of how many screening rows exist.
--
-- The app works before this is applied (the gate falls back to
-- phone_screening_participants + candidate_activity); applying it adds the
-- race protection and the actor.

create table if not exists public.call_dial_claims (
  phone_e164      text        not null,
  window_start    timestamptz not null,
  actor           text        not null check (actor in ('system', 'hr', 'candidate')),
  participant_id  uuid        null references public.phone_screening_participants(id) on delete set null,
  created_at      timestamptz not null default now(),
  primary key (phone_e164, window_start)
);

create index if not exists call_dial_claims_phone_created_idx
  on public.call_dial_claims (phone_e164, created_at desc);

-- Server-only table: service role bypasses RLS; no client policies.
alter table public.call_dial_claims enable row level security;

comment on table public.call_dial_claims is
  'Outbound dial ledger per phone number. Written only by lib/call-gate.ts (service role).';
