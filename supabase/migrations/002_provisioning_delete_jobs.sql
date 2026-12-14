-- 002_provisioning_delete_jobs.sql
-- DELETE jobs tear down an existing contact centre and are not tied to a chat session.

alter table public.provisioning_jobs
  alter column chat_session_id drop not null;

-- At most one in-flight job per AWS connection. Backs the /start conflict check at the database level.
create unique index if not exists provisioning_jobs_one_active_per_connection
  on public.provisioning_jobs (aws_connection_id)
  where status in ('QUEUED', 'RUNNING');
