-- Phase 3 monthly layer: one stored summary per website per month and the
-- customer's delivery preferences. Additive only. Run after
-- 22-monitoring-scans.sql (scans, scan_comparisons, websites).
--
-- monthly_summaries keeps the five generated answers even when delivery is
-- skipped or fails, so the report can be retried without recrawling. Browser
-- roles never read these tables: all access is service-role server code.
begin;

create table if not exists public.monthly_summaries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  latest_scan_id uuid references public.scans(id) on delete set null,
  previous_scan_id uuid references public.scans(id) on delete set null,
  scan_count integer not null default 0 check (scan_count >= 0),
  -- Array of {key, question, answer, count}, one entry per monthly question.
  answers jsonb not null default '[]'::jsonb,
  counts jsonb not null default '{}'::jsonb,
  state text not null default 'ready' check (state in ('ready','sent','failed','skipped')),
  notice_error text,
  generated_at timestamptz not null default now(),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (website_id, period_start),
  constraint monthly_summaries_period check (period_end > period_start)
);

create index if not exists monthly_summaries_user_period
  on public.monthly_summaries(user_id, period_start desc);
create index if not exists monthly_summaries_website_period
  on public.monthly_summaries(website_id, period_start desc);

create table if not exists public.notification_prefs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  monthly_summary boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.monthly_summaries enable row level security;
alter table public.notification_prefs enable row level security;

revoke all on public.monthly_summaries from public, anon, authenticated;
revoke all on public.notification_prefs from public, anon, authenticated;

grant all on public.monthly_summaries to service_role;
grant all on public.notification_prefs to service_role;

drop trigger if exists monthly_summaries_updated_at on public.monthly_summaries;
create trigger monthly_summaries_updated_at before update on public.monthly_summaries
for each row execute function public.workspace_touch_updated_at();

drop trigger if exists notification_prefs_updated_at on public.notification_prefs;
create trigger notification_prefs_updated_at before update on public.notification_prefs
for each row execute function public.workspace_touch_updated_at();

commit;
