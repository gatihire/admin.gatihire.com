-- ROLLBACK for 20261213_contact_notify_prefs
alter table public.client_contacts drop column if exists notify_prefs;
