-- Workspace completion, additive only.
-- Run after 27-technical-health-monitoring.sql.
--
-- This migration finishes the repository-side pieces of the workspace plan that
-- can be represented without external credentials:
--   * a customer-selected monitoring cadence (never denser than the plan allows),
--   * saved revision comparisons so a customer can prove what changed,
--   * schema-property and business-identity facts from the same fetched HTML,
--   * robots/structure fingerprints on each scan,
--   * compatibility names used by the build document (processed_events,
--     entitlements, usage_counters) without renaming existing tables.
--
-- It does not create Google Search Console, GA4 or AI-provider integrations:
-- those need OAuth/API credentials and are intentionally absent.
begin;

-- ---------------------------------------------------------------------------
-- 1. Monitoring cadence
-- ---------------------------------------------------------------------------
-- `auto` keeps the plan's allowance-derived cadence. `weekly` and `monthly`
-- are customer ceilings: the scheduler uses the LONGER of the plan interval and
-- the chosen interval, so a preference can never spend more than the plan allows.
alter table public.notification_prefs
  add column if not exists monitoring_cadence text not null default 'auto';

do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'notification_prefs_monitoring_cadence'
      and conrelid = 'public.notification_prefs'::regclass
  ) then
    alter table public.notification_prefs
      add constraint notification_prefs_monitoring_cadence
      check (monitoring_cadence in ('auto', 'weekly', 'monthly'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Saved revision comparisons
-- ---------------------------------------------------------------------------
-- A customer can paste the page they changed (or its URL) and compare it with
-- the page baseline that produced the issue. Stored server-side so the evidence
-- survives a reload and cannot be edited in the browser.
create table if not exists public.website_revisions (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  issue_id uuid references public.issues(id) on delete set null,
  submitted_by uuid references auth.users(id) on delete set null,
  page_url text not null,
  source_url text,
  baseline_url text,
  submitted_text text not null default '',
  baseline_text text not null default '',
  similarity numeric check (similarity is null or (similarity >= 0 and similarity <= 1)),
  changed_words integer check (changed_words is null or changed_words >= 0),
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists website_revisions_website_created
  on public.website_revisions(website_id, created_at desc);
create index if not exists website_revisions_issue_created
  on public.website_revisions(issue_id, created_at desc);

alter table public.website_revisions enable row level security;
revoke all on public.website_revisions from public, anon, authenticated;
grant all on public.website_revisions to service_role;

-- ---------------------------------------------------------------------------
-- 3. Richer technical-health facts
-- ---------------------------------------------------------------------------
-- schema_properties maps each JSON-LD @type to the property names present.
-- schema_required_missing lists required properties that are absent.
-- identity holds the business-identity fields found on the page, so the next
-- scan can flag an inconsistent name, phone, email or address.
alter table public.scan_health
  add column if not exists schema_properties jsonb not null default '{}'::jsonb,
  add column if not exists schema_required_missing text[] not null default '{}',
  add column if not exists identity jsonb not null default '{}'::jsonb;

-- ---------------------------------------------------------------------------
-- 4. Site-level signal fingerprints
-- ---------------------------------------------------------------------------
-- Hashes are one-way facts, not page copy. They let a later scan prove that
-- robots.txt or the site structure changed without storing the whole file.
alter table public.scans
  add column if not exists robots_hash text,
  add column if not exists robots_status integer,
  add column if not exists structure_hash text,
  add column if not exists sitemap_urls integer,
  add column if not exists structure_pages integer;

-- ---------------------------------------------------------------------------
-- 5. Compatibility names from the build document
-- ---------------------------------------------------------------------------
-- The existing Stripe idempotency table stays the source of truth; these names
-- let code written against the build document read the same facts.
create table if not exists public.processed_events (
  id text primary key,
  provider text not null default 'stripe',
  event_type text,
  processed_at timestamptz not null default now()
);

insert into public.processed_events(id, provider, event_type, processed_at)
select id, 'stripe', null, processed_at
from public.geo_stripe_events
on conflict(id) do nothing;

-- Keep the compatibility name current for events recorded after this migration.
create or replace function public.processed_events_mirror()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- The compatibility table is optional during a rollback. A missing table
  -- must not make the billing event insert fail; the next 28 re-run backfills it.
  if to_regclass('public.processed_events') is null then return new; end if;
  insert into public.processed_events(id, provider, processed_at)
  values (new.id, 'stripe', new.processed_at)
  on conflict(id) do nothing;
  return new;
end $$;

revoke all on function public.processed_events_mirror() from public, anon, authenticated;
grant execute on function public.processed_events_mirror() to service_role;

drop trigger if exists geo_stripe_events_mirror on public.geo_stripe_events;
create trigger geo_stripe_events_mirror after insert on public.geo_stripe_events
for each row execute function public.processed_events_mirror();

alter table public.processed_events enable row level security;
revoke all on public.processed_events from public, anon, authenticated;
grant all on public.processed_events to service_role;

create or replace view public.entitlements as
select
  s.user_id,
  s.plan,
  s.status,
  s.paid_through as current_period_end,
  c.domains,
  c.per_audit as pages_per_audit,
  c.monthly_pages,
  c.scans_per_month
from public.geo_subscriptions s
left join public.geo_plan_catalog c on c.id = s.plan;

create or replace view public.usage_counters as
select
  u.user_id,
  u.period_start,
  u.period_end,
  u.used_pages,
  u.reserved_pages,
  u.scans_used,
  u.scans_reserved
from public.geo_usage_periods u;

revoke all on public.entitlements from public, anon, authenticated;
revoke all on public.usage_counters from public, anon, authenticated;
grant select on public.entitlements to service_role;
grant select on public.usage_counters to service_role;

commit;
