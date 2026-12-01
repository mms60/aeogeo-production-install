-- Competitor Intelligence schema, additive only.
-- Run after 29-import-source.sql.
--
-- This migration did not exist in the repository: the feature shipped with the
-- schema applied out-of-band, while the code has always called it. The objects
-- and columns below are taken from the actual call sites, not from intent:
--
--   netlify/functions/lib/competitor-intelligence.js
--     geo_competitor_checkouts?user_id=…&attempt_id=…
--     geo_competitor_entitlements?user_id=…&livemode=…&plan=…&subscription_id=…&charge_id=…
--     geo_competitor_reports?user_id=…&select=id,plan,target_url,target_domain,
--       competitor_urls,status,progress,error_message,page_count,created_at,completed_at
--     geo_competitor_webhook_events?id=…  (insert with resolution=ignore-duplicates)
--     rpc/geo_competitor_record_entitlement, geo_competitor_reserve_report,
--         geo_competitor_set_hold
--   netlify/functions/run-competitor-report-background.js
--     geo_competitor_reports?…&status=eq.queued / status=eq.running
--     rpc/geo_competitor_finish_report { p_report, p_data, p_pages, p_error }
--
-- REVIEW BEFORE APPLYING. The four functions encode billing and allowance rules
-- that the code only consumes, never states. The values used here come from the
-- catalogue in competitor-intelligence.js (single: 1 run / 5 competitors /
-- $26; monthly: 3 runs / 8 competitors / $46) and from the status and reason
-- strings the code branches on. Anything the product intends differently must be
-- changed here first; the application will not correct it.
--
-- Test project only until a production approval exists. Nothing here drops or
-- rewrites an existing object, so it is safe to re-run.
begin;

-- ---------------------------------------------------------------------------
-- Checkouts: one row per Stripe Checkout attempt, keyed for idempotency.
-- ---------------------------------------------------------------------------
create table if not exists public.geo_competitor_checkouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  attempt_id uuid not null,
  plan text not null check (plan in ('single','monthly')),
  price_id text not null,
  amount integer not null check (amount > 0),
  target_url text,
  livemode boolean not null default false,
  state text not null default 'open' check (state in ('open','complete','expired')),
  session_id text unique,
  checkout_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The handler looks a checkout up by (user_id, attempt_id) before creating a
  -- session, so this pair is the idempotency key for the redirect.
  unique (user_id, attempt_id)
);

create index if not exists geo_competitor_checkouts_user_created
  on public.geo_competitor_checkouts(user_id, created_at desc);
create index if not exists geo_competitor_checkouts_state
  on public.geo_competitor_checkouts(state);

-- ---------------------------------------------------------------------------
-- Entitlements: what was bought, how many runs it allows, and how many are used.
-- One row per purchase (single) or per paid monthly invoice, so an account
-- accumulates rows and the workspace sums the remaining runs across them.
-- ---------------------------------------------------------------------------
create table if not exists public.geo_competitor_entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null check (plan in ('single','monthly')),
  price_id text not null,
  amount integer not null check (amount > 0),
  livemode boolean not null default false,
  state text not null default 'active' check (state in ('active','hold','expired')),
  -- single: 1 run / 5 competitors. monthly: 3 runs / 8 competitors.
  allowance_runs integer not null check (allowance_runs > 0),
  used_runs integer not null default 0 check (used_runs >= 0),
  max_competitors integer not null default 5 check (max_competitors between 1 and 8),
  session_id text,
  customer_id text,
  subscription_id text,
  charge_id text,
  intent_id text,
  -- Stripe session id for a single purchase, invoice id for a monthly period.
  reference text,
  cancel_at_period_end boolean not null default false,
  period_start timestamptz,
  period_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A replayed webhook resolves to the same purchase rather than a second allowance.
  unique (reference)
);

create index if not exists geo_competitor_entitlements_user_created
  on public.geo_competitor_entitlements(user_id, created_at desc);
create index if not exists geo_competitor_entitlements_subscription
  on public.geo_competitor_entitlements(subscription_id);
create index if not exists geo_competitor_entitlements_charge
  on public.geo_competitor_entitlements(charge_id);
create index if not exists geo_competitor_entitlements_state
  on public.geo_competitor_entitlements(state);

-- ---------------------------------------------------------------------------
-- Reports: the queued job and, once finished, the stored report payload.
-- ---------------------------------------------------------------------------
create table if not exists public.geo_competitor_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  entitlement_id uuid references public.geo_competitor_entitlements(id) on delete set null,
  request_id uuid not null,
  plan text not null check (plan in ('single','monthly')),
  target_url text not null,
  target_domain text not null,
  competitor_urls jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued','running','completed','failed')),
  progress jsonb,
  error_message text,
  page_count integer check (page_count is null or page_count > 0),
  report jsonb,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  -- The workspace sends a request id, so a double click cannot buy two runs.
  unique (user_id, request_id)
);

create index if not exists geo_competitor_reports_user_created
  on public.geo_competitor_reports(user_id, created_at desc);
create index if not exists geo_competitor_reports_status
  on public.geo_competitor_reports(status);
-- The background runner re-reads the previous completed report for the same domain.
create index if not exists geo_competitor_reports_domain_completed
  on public.geo_competitor_reports(target_domain, completed_at desc)
  where status = 'completed';

-- ---------------------------------------------------------------------------
-- Webhook ledger: Stripe's event id is the primary key, so a replay is a no-op.
-- ---------------------------------------------------------------------------
create table if not exists public.geo_competitor_webhook_events (
  id text primary key,
  event_type text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- RPC: record_entitlement
-- Called after a verified single charge, and on every paid monthly invoice.
-- Returns the entitlement row; the caller reads .id from it.
-- ---------------------------------------------------------------------------
create or replace function public.geo_competitor_record_entitlement(
  p_user uuid,
  p_plan text,
  p_price_id text,
  p_livemode boolean,
  p_amount integer,
  p_session_id text,
  p_customer_id text,
  p_subscription_id text,
  p_reference text,
  p_intent text,
  p_charge text,
  p_cancel_end boolean,
  p_start timestamptz,
  p_end timestamptz
) returns public.geo_competitor_entitlements
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.geo_competitor_entitlements;
  v_runs constant integer := case when p_plan = 'monthly' then 3 else 1 end;
  v_max constant integer := case when p_plan = 'monthly' then 8 else 5 end;
begin
  if p_plan not in ('single','monthly') then
    raise exception 'unknown competitor plan %', p_plan;
  end if;

  -- Replay of the same purchase: return what is already recorded.
  if p_reference is not null then
    select * into v_row
    from public.geo_competitor_entitlements
    where reference = p_reference;
    if found then
      update public.geo_competitor_entitlements
        set cancel_at_period_end = coalesce(p_cancel_end, cancel_at_period_end),
            updated_at = now()
        where id = v_row.id
        returning * into v_row;
      return v_row;
    end if;
  end if;

  insert into public.geo_competitor_entitlements (
    user_id, plan, price_id, amount, livemode, state,
    allowance_runs, used_runs, max_competitors,
    session_id, customer_id, subscription_id, charge_id, intent_id, reference,
    cancel_at_period_end, period_start, period_end
  ) values (
    p_user, p_plan, p_price_id, p_amount, coalesce(p_livemode, false), 'active',
    v_runs, 0, v_max,
    p_session_id, p_customer_id, p_subscription_id, p_charge, p_intent, p_reference,
    coalesce(p_cancel_end, false), p_start, p_end
  )
  returning * into v_row;

  return v_row;
end $$;

-- ---------------------------------------------------------------------------
-- RPC: reserve_report
-- Returns {allowed, status, id, maxCompetitors} on success, or
-- {allowed:false, reason} where reason is one of the strings the handler maps to
-- a 402/409: report_running, billing_hold, competitor_limit_exceeded.
-- ---------------------------------------------------------------------------
create or replace function public.geo_competitor_reserve_report(
  p_user uuid,
  p_request uuid,
  p_url text,
  p_domain text,
  p_competitors text[],
  p_livemode boolean
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.geo_competitor_reports;
  v_hold boolean;
  v_running boolean;
  v_ent public.geo_competitor_entitlements;
  v_count integer := coalesce(array_length(p_competitors, 1), 0);
  v_report public.geo_competitor_reports;
begin
  -- Same request id: return the job that already exists.
  select * into v_existing
  from public.geo_competitor_reports
  where user_id = p_user and request_id = p_request;
  if found then
    return jsonb_build_object(
      'allowed', true, 'id', v_existing.id, 'status', v_existing.status,
      'maxCompetitors', (select max_competitors from public.geo_competitor_entitlements
                         where id = v_existing.entitlement_id)
    );
  end if;

  if exists (
    select 1 from public.geo_competitor_entitlements
    where user_id = p_user and livemode = coalesce(p_livemode, false)
      and state = 'hold' and used_runs < allowance_runs
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'billing_hold');
  end if;

  if exists (
    select 1 from public.geo_competitor_reports
    where user_id = p_user and status in ('queued','running')
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'report_running');
  end if;

  -- Prefer a monthly allowance over a single report, then the oldest, so
  -- included runs are consumed before one-off purchases.
  select * into v_ent
  from public.geo_competitor_entitlements
  where user_id = p_user
    and livemode = coalesce(p_livemode, false)
    and state = 'active'
    and used_runs < allowance_runs
    and (plan = 'single' or period_end is null or period_end > now())
  order by (plan = 'monthly') desc, created_at asc
  limit 1
  for update;

  if not found then
    return jsonb_build_object('allowed', false, 'reason', 'no_active_entitlement');
  end if;

  if v_count > v_ent.max_competitors then
    return jsonb_build_object(
      'allowed', false, 'reason', 'competitor_limit_exceeded',
      'maxCompetitors', v_ent.max_competitors
    );
  end if;

  update public.geo_competitor_entitlements
    set used_runs = used_runs + 1, updated_at = now()
    where id = v_ent.id;

  insert into public.geo_competitor_reports (
    user_id, entitlement_id, request_id, plan,
    target_url, target_domain, competitor_urls, status
  ) values (
    p_user, v_ent.id, p_request, v_ent.plan,
    p_url, p_domain, to_jsonb(coalesce(p_competitors, '{}'::text[])), 'queued'
  )
  returning * into v_report;

  return jsonb_build_object(
    'allowed', true, 'id', v_report.id, 'status', v_report.status,
    'maxCompetitors', v_ent.max_competitors
  );
end $$;

-- ---------------------------------------------------------------------------
-- RPC: finish_report
-- Completes or fails a job. A failure returns the consumed run, which is what
-- the caller's message ("Your report run allowance was restored") promises.
-- ---------------------------------------------------------------------------
create or replace function public.geo_competitor_finish_report(
  p_report uuid,
  p_data jsonb,
  p_pages integer,
  p_error text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_entitlement uuid;
begin
  select entitlement_id into v_entitlement
  from public.geo_competitor_reports
  where id = p_report;

  if p_error is not null then
    update public.geo_competitor_reports
      set status = 'failed',
          report = null,
          page_count = null,
          error_message = p_error,
          completed_at = now()
      where id = p_report;

    if v_entitlement is not null then
      update public.geo_competitor_entitlements
        set used_runs = greatest(used_runs - 1, 0), updated_at = now()
        where id = v_entitlement;
    end if;
    return;
  end if;

  update public.geo_competitor_reports
    set status = 'completed',
        report = p_data,
        page_count = p_pages,
        error_message = null,
        completed_at = now()
    where id = p_report;
end $$;

-- ---------------------------------------------------------------------------
-- RPC: set_hold
-- Refund or dispute puts the allowance on hold; a won dispute lifts it.
-- Matched by charge or by subscription, whichever the event carries.
-- ---------------------------------------------------------------------------
create or replace function public.geo_competitor_set_hold(
  p_charge text,
  p_subscription text,
  p_hold boolean
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.geo_competitor_entitlements
    set state = case
          when p_hold then 'hold'
          when state = 'hold' then 'active'
          else state
        end,
        updated_at = now()
    where (p_charge is not null and charge_id = p_charge)
       or (p_subscription is not null and subscription_id = p_subscription);
end $$;

-- ---------------------------------------------------------------------------
-- Access: service-role server code only. No browser role reads these rows.
-- ---------------------------------------------------------------------------
alter table public.geo_competitor_checkouts enable row level security;
alter table public.geo_competitor_entitlements enable row level security;
alter table public.geo_competitor_reports enable row level security;
alter table public.geo_competitor_webhook_events enable row level security;

revoke all on public.geo_competitor_checkouts from public, anon, authenticated;
revoke all on public.geo_competitor_entitlements from public, anon, authenticated;
revoke all on public.geo_competitor_reports from public, anon, authenticated;
revoke all on public.geo_competitor_webhook_events from public, anon, authenticated;

grant all on public.geo_competitor_checkouts to service_role;
grant all on public.geo_competitor_entitlements to service_role;
grant all on public.geo_competitor_reports to service_role;
grant all on public.geo_competitor_webhook_events to service_role;

revoke all on function public.geo_competitor_record_entitlement(
  uuid, text, text, boolean, integer, text, text, text, text, text, text, boolean, timestamptz, timestamptz
) from public, anon, authenticated;
revoke all on function public.geo_competitor_reserve_report(
  uuid, uuid, text, text, text[], boolean
) from public, anon, authenticated;
revoke all on function public.geo_competitor_finish_report(uuid, jsonb, integer, text)
  from public, anon, authenticated;
revoke all on function public.geo_competitor_set_hold(text, text, boolean)
  from public, anon, authenticated;

grant execute on function public.geo_competitor_record_entitlement(
  uuid, text, text, boolean, integer, text, text, text, text, text, text, boolean, timestamptz, timestamptz
) to service_role;
grant execute on function public.geo_competitor_reserve_report(
  uuid, uuid, text, text, text[], boolean
) to service_role;
grant execute on function public.geo_competitor_finish_report(uuid, jsonb, integer, text)
  to service_role;
grant execute on function public.geo_competitor_set_hold(text, text, boolean)
  to service_role;

commit;

-- Verification, run after applying (read-only):
--
--   select to_regclass('public.geo_competitor_checkouts'),
--          to_regclass('public.geo_competitor_entitlements'),
--          to_regclass('public.geo_competitor_reports'),
--          to_regclass('public.geo_competitor_webhook_events');
--
--   select proname, pronargs
--     from pg_proc
--    where proname like 'geo_competitor%'
--    order by proname;
--
--   -- No allowance may ever go negative, and no completed report may lack data.
--   select count(*) from public.geo_competitor_entitlements where used_runs < 0;
--   select count(*) from public.geo_competitor_reports
--    where status = 'completed' and report is null;
