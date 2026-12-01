-- Automatic WhatsApp nudge on job open.
--
-- `auto_nudge_sent_at` is the last time a batch actually delivered at least one
-- message. `auto_nudge_summary` carries the last run's counters and the
-- short-lived run claim used to stop two workers messaging the same job at once.
alter table if exists public.jobs
  add column if not exists auto_nudge_sent_at timestamptz,
  add column if not exists auto_nudge_summary jsonb;

comment on column public.jobs.auto_nudge_sent_at is
  'Last time the automatic 80%+ match WhatsApp nudge delivered at least one message for this job.';
comment on column public.jobs.auto_nudge_summary is
  'Last auto-nudge run counters (sent/eligible/remaining/errors) and the in-progress run claim.';
