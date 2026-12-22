-- 003_security_rls_and_approval.sql
-- 1. Row-level security on every table. The Express backend uses the service role key,
--    which bypasses RLS. The web app never queries Supabase directly, so no anon or
--    authenticated policies are created: those roles are denied by default.
-- 2. Encrypted temporary passwords, kept out of provisioning_jobs.provisioned_artifacts
--    because artifacts are copied forward between jobs and rewritten on every progress save.
-- 3. Persisted approval readiness so the backend can enforce isReadyToCompile.

alter table public.chat_sessions
  add column if not exists is_ready_to_compile boolean not null default false;

create table if not exists public.provisioning_secrets (
  id uuid primary key default uuid_generate_v4(),
  job_id uuid not null references public.provisioning_jobs(id) on delete cascade,
  username text not null,
  encrypted_password text not null,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  unique(job_id, username)
);

alter table public.users enable row level security;
alter table public.aws_connections enable row level security;
alter table public.contact_centers enable row level security;
alter table public.chat_sessions enable row level security;
alter table public.provisioning_jobs enable row level security;
alter table public.provisioning_secrets enable row level security;

-- Returns each unconsumed secret for a job exactly once. The UPDATE row locks make
-- concurrent callers wait, then see consumed_at set and receive nothing.
create or replace function public.consume_provisioning_secrets(p_job_id uuid)
returns table (username text, encrypted_password text)
language sql
set search_path = public
as $$
  update public.provisioning_secrets
  set consumed_at = now()
  where job_id = p_job_id and consumed_at is null
  returning username, encrypted_password;
$$;

revoke execute on function public.consume_provisioning_secrets(uuid) from public, anon, authenticated;
grant execute on function public.consume_provisioning_secrets(uuid) to service_role;
