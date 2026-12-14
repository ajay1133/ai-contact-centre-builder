-- 001_initial_schema.sql
-- Core multi-tenant schema, pgmq provisioning queue, and RPC wrappers for the Express backend.

-- Enable required extensions
create extension if not exists "uuid-ossp";
create extension if not exists "pgmq";

-- Queue used by the in-process provisioning worker
select pgmq.create('connect_provisioning');

-- 1. Users table (synced from Firebase Auth)
create table public.users (
  id uuid primary key default uuid_generate_v4(),
  firebase_uid text unique not null,
  email text unique not null,
  phone_number text unique not null,
  is_verified boolean not null default false,
  created_at timestamptz not null default now()
);

-- 2. Customer AWS Connections (1 active connection per user in MVP)
create table public.aws_connections (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  external_id uuid unique not null default uuid_generate_v4(),
  aws_account_id text,
  iam_role_arn text,
  aws_region text not null default 'us-east-1',
  status text not null check (status in ('PENDING_SYNC', 'VERIFIED', 'INVALID_PERMISSIONS', 'DISCONNECTED')),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  unique(user_id)
);

-- 3. Contact Centers (Enforces strictly 1 active contact center per AWS account)
create table public.contact_centers (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  aws_connection_id uuid not null references public.aws_connections(id) on delete cascade,
  connect_instance_id text,
  connect_instance_arn text,
  instance_alias text not null,
  access_url text,
  claimed_phone_number text,
  status text not null check (status in ('PROVISIONING', 'ACTIVE', 'DELETING', 'FAILED')),
  blueprint_ir jsonb not null,
  compiled_connect_flow jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(aws_connection_id)
);

-- 4. AI Chat Sessions & Draft Flows
create table public.chat_sessions (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  messages jsonb not null default '[]'::jsonb,
  latest_ir jsonb,
  compiled_flow_json jsonb,
  react_flow_graph jsonb,
  is_approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 5. Provisioning Jobs (Tracks async worker state for React Query polling)
create table public.provisioning_jobs (
  id uuid primary key default uuid_generate_v4(),
  user_id uuid not null references public.users(id) on delete cascade,
  aws_connection_id uuid not null references public.aws_connections(id) on delete cascade,
  chat_session_id uuid not null references public.chat_sessions(id),
  job_type text not null check (job_type in ('CREATE', 'RECREATE', 'DELETE')),
  status text not null check (status in ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
  current_step text not null default 'QUEUED',
  progress_percent int not null default 0,
  provisioned_artifacts jsonb not null default '{}'::jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- RPC wrappers around pgmq so the Express backend can call them via supabase.rpc().
-- Only the service role (used by the backend) may execute them.

create or replace function public.enqueue_provisioning_job(p_payload jsonb)
returns bigint
language sql
security definer
set search_path = public, pgmq
as $$
  select pgmq.send('connect_provisioning', p_payload);
$$;

create or replace function public.read_provisioning_job(p_vt int)
returns setof pgmq.message_record
language sql
security definer
set search_path = public, pgmq
as $$
  select * from pgmq.read('connect_provisioning', p_vt, 1);
$$;

create or replace function public.archive_provisioning_job(p_msg_id bigint)
returns boolean
language sql
security definer
set search_path = public, pgmq
as $$
  select pgmq.archive('connect_provisioning', p_msg_id);
$$;

revoke execute on function public.enqueue_provisioning_job(jsonb) from public, anon, authenticated;
revoke execute on function public.read_provisioning_job(int) from public, anon, authenticated;
revoke execute on function public.archive_provisioning_job(bigint) from public, anon, authenticated;

grant execute on function public.enqueue_provisioning_job(jsonb) to service_role;
grant execute on function public.read_provisioning_job(int) to service_role;
grant execute on function public.archive_provisioning_job(bigint) to service_role;
