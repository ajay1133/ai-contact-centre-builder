-- 004_provisioning_diagnostics.sql
-- 1. New job states for diagnosis, automatic retry, and user-fixable failures.
-- 2. A persisted diagnostic report so the UI can show root cause and next steps after a failure.
-- 3. Temporary passwords are overwritten with a redaction marker when revealed, so they cannot be read twice.

alter table public.provisioning_jobs
  drop constraint if exists provisioning_jobs_status_check;

alter table public.provisioning_jobs
  add constraint provisioning_jobs_status_check
  check (status in (
    'QUEUED',
    'RUNNING',
    'DIAGNOSING',
    'AUTO_FIXING',
    'NEEDS_USER_ACTION',
    'COMPLETED',
    'FAILED'
  ));

alter table public.provisioning_jobs
  add column if not exists diagnostic_report jsonb;

-- A connection with a job still in progress (including diagnosis and auto-retry) cannot start another.
drop index if exists public.provisioning_jobs_one_active_per_connection;

create unique index provisioning_jobs_one_active_per_connection
  on public.provisioning_jobs (aws_connection_id)
  where status in ('QUEUED', 'RUNNING', 'DIAGNOSING', 'AUTO_FIXING');

-- Returns each unconsumed secret for a job exactly once and overwrites the stored ciphertext.
-- FOR UPDATE makes concurrent callers wait; they then find consumed_at set and receive nothing.
create or replace function public.consume_provisioning_secrets(p_job_id uuid)
returns table (username text, encrypted_password text)
language sql
set search_path = public
as $$
  with locked as (
    select id, provisioning_secrets.username, provisioning_secrets.encrypted_password
    from public.provisioning_secrets
    where job_id = p_job_id and consumed_at is null
    for update
  ),
  redacted as (
    update public.provisioning_secrets s
    set consumed_at = now(), encrypted_password = 'REDACTED'
    from locked
    where s.id = locked.id
    returning s.id
  )
  select locked.username, locked.encrypted_password
  from locked;
$$;

revoke execute on function public.consume_provisioning_secrets(uuid) from public, anon, authenticated;
grant execute on function public.consume_provisioning_secrets(uuid) to service_role;
