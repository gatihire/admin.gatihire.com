drop index if exists public.client_interviews_invite_pending_idx;
alter table public.client_interviews drop constraint if exists client_interviews_invite_status_check;
alter table public.client_interviews drop constraint if exists client_interviews_host_check;
alter table public.client_interviews
  drop column if exists candidate_email,
  drop column if exists invite_sent_at,
  drop column if exists invite_error,
  drop column if exists invite_status,
  drop column if exists calendar_html_link,
  drop column if exists calendar_event_id,
  drop column if exists meet_link,
  drop column if exists host;
