-- Partners Portal (employer.gatihire.com) — Phase 1 data.
-- Spec: ~/Desktop/PARTNERS_PORTAL_SOLUTION.md. All tables are service-role only.

-- 1. Client contacts: the people who may log in to the portal and get notified.
create table if not exists public.client_contacts (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null references public.clients(id) on delete cascade,
  name             text not null,
  email            text not null,
  whatsapp         text,                       -- E.164, e.g. +919876543210
  designation      text,
  is_primary       boolean not null default false,
  portal_access    boolean not null default true,
  session_version  int not null default 1,     -- bump to sign this contact out everywhere
  last_login_at    timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  revoked_at       timestamptz,
  constraint client_contacts_email_format check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  constraint client_contacts_whatsapp_format check (whatsapp is null or whatsapp ~ '^\+[1-9][0-9]{7,14}$')
);
create unique index if not exists uq_client_contacts_email_active
  on public.client_contacts (client_id, lower(email)) where revoked_at is null;
create index if not exists idx_client_contacts_email on public.client_contacts (lower(email)) where revoked_at is null;
create index if not exists idx_client_contacts_client on public.client_contacts (client_id);
alter table public.client_contacts enable row level security;

-- Backfill from the primary contact on each client (51 clients, 13 with email).
insert into public.client_contacts (client_id, name, email, whatsapp, is_primary)
select c.id,
       coalesce(nullif(trim(c.primary_contact_name), ''), split_part(trim(c.primary_contact_email), '@', 1)),
       lower(trim(c.primary_contact_email)),
       case
         when regexp_replace(coalesce(c.primary_contact_phone, ''), '\D', '', 'g') ~ '^[6-9][0-9]{9}$'
           then '+91' || regexp_replace(c.primary_contact_phone, '\D', '', 'g')
         when regexp_replace(coalesce(c.primary_contact_phone, ''), '\D', '', 'g') ~ '^91[6-9][0-9]{9}$'
           then '+' || regexp_replace(c.primary_contact_phone, '\D', '', 'g')
         when trim(coalesce(c.primary_contact_phone, '')) ~ '^\+[1-9][0-9 -]{7,18}$'
           then '+' || regexp_replace(c.primary_contact_phone, '\D', '', 'g')
         else null
       end,
       true
from public.clients c
where nullif(trim(c.primary_contact_email), '') is not null
  and trim(c.primary_contact_email) ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'
  and not exists (
    select 1 from public.client_contacts cc
    where cc.client_id = c.id and lower(cc.email) = lower(trim(c.primary_contact_email)) and cc.revoked_at is null
  );

-- 2. One-time login codes (email + 6 digits). Only the hash is stored.
create table if not exists public.client_login_codes (
  id           uuid primary key default gen_random_uuid(),
  contact_id   uuid not null references public.client_contacts(id) on delete cascade,
  code_hash    text not null,
  expires_at   timestamptz not null,
  attempts     int not null default 0,
  consumed_at  timestamptz,
  ip           text,
  created_at   timestamptz not null default now()
);
create index if not exists idx_client_login_codes_contact on public.client_login_codes (contact_id, created_at desc);
alter table public.client_login_codes enable row level security;

-- 3. Shared candidates follow the client's board:
--    pending (Shortlisted) → interview_r1 → interview_r2 → offer, or rejected.
alter table public.shortlist_share_candidates
  add column if not exists previous_status       text,
  add column if not exists undo_until            timestamptz,
  add column if not exists client_updated_at     timestamptz,  -- "Updated since shared"
  add column if not exists decided_by_contact_id uuid references public.client_contacts(id) on delete set null;

update public.shortlist_share_candidates set status = 'interview_r1' where status = 'approved';

alter table public.shortlist_share_candidates drop constraint if exists shortlist_share_candidates_status_check;
alter table public.shortlist_share_candidates add constraint shortlist_share_candidates_status_check
  check (status in ('pending', 'interview_r1', 'interview_r2', 'offer', 'rejected', 'on_hold', 'withdrawn'));

-- Reject reasons from the spec.
update public.shortlist_share_candidates set pass_reason_code = case pass_reason_code
    when 'skills' then 'skill_gap' when 'experience' then 'experience_gap' when 'notice' then 'notice_period'
    when 'salary' then 'salary_expectation' when 'communication' then 'other' else pass_reason_code end
  where pass_reason_code is not null;
alter table public.shortlist_share_candidates drop constraint if exists shortlist_share_candidates_pass_reason_check;
alter table public.shortlist_share_candidates add constraint shortlist_share_candidates_pass_reason_check
  check (pass_reason_code is null or pass_reason_code in
    ('salary_expectation', 'experience_gap', 'skill_gap', 'location', 'notice_period', 'culture_fit', 'position_filled', 'other'));

-- 4. Activity log points at contacts; personal-link tokens are retired.
alter table public.client_events add column if not exists contact_id uuid references public.client_contacts(id) on delete set null;
alter table public.client_events drop column if exists link_id;
drop table if exists public.client_portal_links;

-- 5. Client contact details were readable by anyone with the public key.
--    Every reader (admin, client-app, board-app) uses the service role.
drop policy if exists "clients_public_read" on public.clients;
