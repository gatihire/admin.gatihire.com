-- Employer portal (7 Dec): each client contact chooses which optional emails
-- they get. Keys: new_candidates, reminders (false = off; missing = on).
-- Interview emails and calendar invites are always sent.
alter table public.client_contacts add column if not exists notify_prefs jsonb not null default '{}'::jsonb;
