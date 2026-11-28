-- Finding verification runs, additive only.
-- Run after 19-platform-workspace.sql.
--
-- A run is created only by workspace-api after it has checked that the issue
-- belongs to the signed-in owner. The background worker claims the queued row,
-- re-crawls the site, and records the result. Browser roles never read this
-- table directly.
begin;

create table if not exists public.verification_runs (
  id uuid primary key default gen_random_uuid(),
  issue_id uuid not null references public.issues(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued','running','completed','failed')),
  result text check (result in ('verified','still_present','inconclusive')),
  detail jsonb not null default '{}'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint verification_runs_completed_result check (status <> 'completed' or result is not null)
);

create index if not exists verification_runs_issue_created
  on public.verification_runs(issue_id, created_at desc);
create index if not exists verification_runs_website_created
  on public.verification_runs(website_id, created_at desc);

-- One queued or running run per issue. A stale run is marked failed by the API
-- before a new run is created, so a crashed worker cannot block retries forever.
create unique index if not exists verification_runs_one_active
  on public.verification_runs(issue_id)
  where status in ('queued','running');

alter table public.verification_runs enable row level security;
revoke all on public.verification_runs from public, anon, authenticated;
grant all on public.verification_runs to service_role;

commit;
