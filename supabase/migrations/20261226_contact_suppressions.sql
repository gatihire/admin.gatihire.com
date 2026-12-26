-- Numbers we must not call or message (lib/call-guard.ts).
--
-- opted_out    the person asked us to stop, on a call or on WhatsApp.
-- wrong_person the number belongs to someone else.
--
-- Keyed by phone, not candidate: duplicates of one person share a number, and
-- the promise "we won't call again" is made to the person holding the phone.
-- The app works before this is applied (nothing is suppressed, a warning is
-- logged); applying it is what makes the promise real.

create table if not exists public.contact_suppressions (
  phone_e164      text        primary key,
  reason          text        not null check (reason in ('opted_out', 'wrong_person')),
  source          text        not null check (source in ('call', 'whatsapp', 'hr')),
  participant_id  uuid        null references public.phone_screening_participants(id) on delete set null,
  said            text        null,
  created_at      timestamptz not null default now(),
  -- Set when the person asks to hear from us again. Kept, not deleted.
  lifted_at       timestamptz null
);

-- Server-only table: service role bypasses RLS; no client policies.
alter table public.contact_suppressions enable row level security;

comment on table public.contact_suppressions is
  'Do-not-contact list per phone number. Written only by lib/call-guard.ts (service role).';
