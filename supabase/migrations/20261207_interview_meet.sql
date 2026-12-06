-- GatiHire-hosted Google Meet for client interviews.
-- Calendar event + Meet link live on the organiser mailbox (INTERVIEW_ORGANIZER);
-- these columns record what was sent so retries, reschedules and cancels stay in step.
alter table public.client_interviews
  add column if not exists host text not null default 'gatihire',
  add column if not exists meet_link text,
  add column if not exists calendar_event_id text,
  add column if not exists calendar_html_link text,
  add column if not exists invite_status text not null default 'none',
  add column if not exists invite_error text,
  add column if not exists invite_sent_at timestamptz,
  add column if not exists candidate_email text;

alter table public.client_interviews drop constraint if exists client_interviews_host_check;
alter table public.client_interviews add constraint client_interviews_host_check check (host in ('gatihire', 'own'));
alter table public.client_interviews drop constraint if exists client_interviews_invite_status_check;
alter table public.client_interviews add constraint client_interviews_invite_status_check
  check (invite_status in ('none', 'sent', 'failed', 'cancelled', 'cancel_pending', 'restore_pending'));

-- Sweeps look only at rows that still need a Google call.
create index if not exists client_interviews_invite_pending_idx
  on public.client_interviews (invite_status)
  where invite_status in ('failed', 'cancel_pending', 'restore_pending');
