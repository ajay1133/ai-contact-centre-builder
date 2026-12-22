-- 006_provisioning_retry_count.sql
-- Counts automatic self-healing retries per job. The worker stops auto-fixing once the count reaches 2,
-- and a founder-initiated resume resets it to 0.

alter table public.provisioning_jobs
  add column if not exists retry_count int not null default 0;

alter table public.provisioning_jobs
  drop constraint if exists provisioning_jobs_retry_count_check;

alter table public.provisioning_jobs
  add constraint provisioning_jobs_retry_count_check check (retry_count >= 0);
