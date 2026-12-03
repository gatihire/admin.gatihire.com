-- Lock down row-level security (3 Dec 2026).
--
-- Found: the public anon key (shipped in every web app's JavaScript) could
-- read, edit and delete all candidates (9,197), work_experience, education and
-- file_storage rows; and ANY signed-in user (e.g. a candidate on the job
-- board) could read and write applications, screening calls, transcripts,
-- shortlist shares, outreach messages and more.
--
-- Audit of all three apps: every server route reads these tables with the
-- service role (which bypasses RLS). The only non-service uses are:
--   - job board sign-in reads the candidate's OWN row (auth_user_id = user)
--   - public job pages read jobs / job_sections
-- Both are kept below. Everything else becomes service-role only.
--
-- Rollback: 20261203_lock_down_rls_ROLLBACK.sql recreates every dropped policy.

-- 1. Wide-open to everyone (anon + authenticated): ALL with qual true.
drop policy if exists "Allow all operations on candidates"      on public.candidates;
drop policy if exists "Allow all operations on work_experience" on public.work_experience;
drop policy if exists "Allow all operations on education"       on public.education;
drop policy if exists "Allow all operations on file_storage"    on public.file_storage;
drop policy if exists "Allow all operations on parsing_jobs"    on public.parsing_jobs;

-- A candidate who signs in to the job board can read their own profile.
drop policy if exists "candidates_read_own" on public.candidates;
create policy "candidates_read_own" on public.candidates
  for select to authenticated using (auth_user_id = auth.uid());

-- 2. Any signed-in user could read and write internal data.
do $$
declare r record;
begin
  for r in
    select tablename, policyname from pg_policies
    where schemaname = 'public'
      and tablename in (
        'applications', 'phone_screening_participants', 'phone_screening_campaigns',
        'call_transcripts', 'screening_answers', 'call_quality_metrics',
        'shortlist_shares', 'shortlist_share_candidates',
        'outreach_messages', 'juicebox_contacts', 'juicebox_education',
        'juicebox_experience', 'juicebox_profiles',
        'ai_fine_tune_rows', 'ai_learning_events', 'ai_playbook_versions'
      )
      and policyname like 'Authenticated users can %'
  loop
    execute format('drop policy if exists %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- client.gatihire.com subscribes to live changes on applications for its own
-- jobs (components/jobs/JobDashboardClient.tsx) as the signed-in client user.
-- Keep exactly that: a client user reads applications of their client's jobs.
--
-- client_users has RLS on and had NO policies, so the membership lookup below
-- would see zero rows for a signed-in client and the dashboard would go quiet.
-- A user may read their own membership row (and nothing else).
drop policy if exists "client_users_read_own" on public.client_users;
create policy "client_users_read_own" on public.client_users
  for select to authenticated using (auth_user_id = auth.uid());

drop policy if exists "applications_client_read_own_jobs" on public.applications;
create policy "applications_client_read_own_jobs" on public.applications
  for select to authenticated using (
    exists (
      select 1 from public.client_users cu
      join public.jobs j on j.client_id = cu.client_id
      where cu.auth_user_id = auth.uid() and j.id = applications.job_id
    )
  );

-- 3. Jobs stay publicly readable (job board); nobody but the service role writes.
drop policy if exists "Authenticated users can manage jobs" on public.jobs;

-- 4. Clients: any signed-in user could edit any client.
drop policy if exists "clients_authenticated_write" on public.clients;

-- 5. Matching tables: writable by any signed-in user.
drop policy if exists "Allow insert access to authenticated users"   on public.job_match_runs;
drop policy if exists "Allow update access to authenticated users"   on public.job_match_runs;
drop policy if exists "Allow authenticated insert/update access"     on public.job_matches;
drop policy if exists "Allow insert/update access to authenticated users" on public.job_matches;
drop policy if exists "Allow update access to authenticated users"   on public.job_matches;
