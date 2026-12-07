-- Employer portal: the client's own view of a role (7 Dec). Paused/filled/
-- headcount are the client's word; admin is told and decides what to do with
-- the job itself (nothing is unpublished automatically).
create table if not exists public.client_role_state (
  client_id uuid not null references public.clients(id) on delete cascade,
  job_id uuid not null references public.jobs(id) on delete cascade,
  state text not null default 'active' check (state in ('active', 'paused', 'filled')),
  reason text,
  headcount int check (headcount is null or (headcount between 1 and 500)),
  hired int check (hired is null or (hired between 0 and 500)),
  updated_by uuid references public.client_contacts(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (client_id, job_id)
);
alter table public.client_role_state enable row level security;
