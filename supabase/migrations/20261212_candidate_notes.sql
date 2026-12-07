-- Employer portal (7 Dec): the client team's notes on a shared candidate and
-- per-interview scorecards. Visible to the client's team and GatiHire.
create table if not exists public.candidate_notes (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients(id) on delete cascade,
  share_candidate_id uuid not null references public.shortlist_share_candidates(id) on delete cascade,
  contact_id uuid references public.client_contacts(id) on delete set null,
  author_name text not null,
  kind text not null default 'note' check (kind in ('note', 'scorecard')),
  body text check (body is null or char_length(body) <= 2000),
  rating int check (rating is null or rating between 1 and 5),
  interview_id uuid references public.client_interviews(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists candidate_notes_candidate_idx on public.candidate_notes (share_candidate_id, created_at desc);
alter table public.candidate_notes enable row level security;
