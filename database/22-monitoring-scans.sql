-- Phase 3 monitoring: scan scheduling, per-scan finding snapshots and diffs.
-- Additive only. Run after 19-platform-workspace.sql (websites, findings, activity).
--
-- A scan is a scheduled monitoring pass for one website in one paid period. The
-- schedule-monitor function creates queued rows; a scan runner claims them, writes
-- scan_results, and records a scan_comparisons diff against the previous scan.
-- Browser roles never read these tables: all access is service-role server code.
begin;

create table if not exists public.scans (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  kind text not null default 'monitor' check (kind in ('monitor','full_audit')),
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  -- Paid usage window this scan is charged to, so the allowance can be counted.
  period_start date not null,
  -- Scheduler idempotency: one scan per website per scheduling day.
  job_lock_key text not null unique,
  source_job_id uuid references public.geo_jobs(id) on delete set null,
  pages_scanned integer not null default 0 check (pages_scanned >= 0),
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint scans_done_requires_finish check (status <> 'done' or finished_at is not null)
);

create index if not exists scans_website_created
  on public.scans(website_id, created_at desc);
create index if not exists scans_status_created
  on public.scans(status, created_at);

-- One queued or running scan per website. A stale scan is marked failed before a
-- new one is scheduled, so a crashed runner cannot block monitoring forever.
create unique index if not exists scans_one_active
  on public.scans(website_id)
  where status in ('queued','running');

create table if not exists public.scan_results (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references public.scans(id) on delete cascade,
  -- Same fingerprint expression as findings/verification, so scans can be diffed
  -- against the findings raised by a full audit.
  fingerprint text not null,
  payload jsonb not null default '{}'::jsonb,
  present boolean not null default true,
  created_at timestamptz not null default now(),
  unique (scan_id, fingerprint)
);

create index if not exists scan_results_scan
  on public.scan_results(scan_id, created_at desc);

create table if not exists public.scan_comparisons (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null unique references public.scans(id) on delete cascade,
  previous_scan_id uuid references public.scans(id) on delete set null,
  newly_detected text[] not null default '{}',
  resolved text[] not null default '{}',
  recurring text[] not null default '{}',
  created_at timestamptz not null default now()
);

alter table public.scans enable row level security;
alter table public.scan_results enable row level security;
alter table public.scan_comparisons enable row level security;

revoke all on public.scans from public, anon, authenticated;
revoke all on public.scan_results from public, anon, authenticated;
revoke all on public.scan_comparisons from public, anon, authenticated;

grant all on public.scans to service_role;
grant all on public.scan_results to service_role;
grant all on public.scan_comparisons to service_role;

commit;
