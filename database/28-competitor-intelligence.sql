-- Competitor Intelligence storage (test branch).
--
-- The Competitor Intelligence code (netlify/functions/lib/competitor-intelligence.js
-- and netlify/functions/run-competitor-report-background.js) reads and writes
-- four tables and calls four functions whose DDL was never committed. This
-- migration supplies them so a deployment that has the code but not the schema
-- stops failing every competitor query.
--
-- ADDITIVE ONLY. Existing geo_*, scans, content_decay_* and Stripe records are
-- untouched. Review before applying; this file is not run by the build.
--
-- SECURITY MODEL
-- Every table is deny-all for the browser roles (anon, authenticated): RLS is
-- enabled and no policies are created. All access goes through the Netlify
-- functions with the service role. The functions are SECURITY DEFINER with an
-- empty search_path and execute is revoked from every role except service_role.

create extension if not exists pgcrypto;

begin;

-- ---------------------------------------------------------------------------
-- 1. Checkout attempts
-- ---------------------------------------------------------------------------
-- One row per checkout attempt. createCheckout inserts it before calling
-- Stripe, stores the session on it, and reuses the open session for the same
-- (user, attempt_id), which is the "Refresh the page and try again" guard.
create table if not exists public.geo_competitor_checkouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  attempt_id uuid not null,
  plan text not null check (plan in ('single', 'monthly')),
  price_id text not null,
  amount integer not null check (amount > 0),
  target_url text,
  livemode boolean not null default false,
  state text not null default 'open' check (state in ('open', 'expired', 'complete')),
  session_id text unique,
  checkout_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, attempt_id)
);

create index if not exists geo_competitor_checkouts_user_created
  on public.geo_competitor_checkouts(user_id, created_at desc);
create index if not exists geo_competitor_checkouts_session
  on public.geo_competitor_checkouts(session_id);

-- ---------------------------------------------------------------------------
-- 2. Entitlements
-- ---------------------------------------------------------------------------
-- One row per paid purchase. Monthly rows are created by invoice.paid for the
-- period the invoice covers (3 runs, 8 competitors); single rows by a verified
-- one-time checkout (1 run, 5 competitors). state='hold' pauses new runs while
-- a refund or dispute is reviewed; the webhook also writes state='expired' and
-- cancel_at_period_end for customer.subscription.updated/deleted.
create table if not exists public.geo_competitor_entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null check (plan in ('single', 'monthly')),
  price_id text not null,
  livemode boolean not null default false,
  amount integer not null check (amount > 0),
  state text not null default 'active' check (state in ('active', 'hold', 'expired')),
  allowance_runs integer not null check (allowance_runs > 0),
  used_runs integer not null default 0 check (used_runs >= 0),
  max_competitors integer not null check (max_competitors between 1 and 8),
  period_start timestamptz,
  period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  customer_id text,
  subscription_id text,
  session_id text,
  reference text,
  payment_intent text,
  charge_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (allowance_runs >= used_runs),
  check (period_end is null or period_start is null or period_end > period_start)
);

create index if not exists geo_competitor_entitlements_user_created
  on public.geo_competitor_entitlements(user_id, created_at desc);
create index if not exists geo_competitor_entitlements_user_livemode
  on public.geo_competitor_entitlements(user_id, livemode);
-- One row per paid period, not one per subscription. A monthly renewal is a new
-- invoice and must add its own 3 runs, so `reference` (the invoice id) and
-- `session_id` are the idempotency keys. Making `subscription_id` unique would
-- reject the renewal insert (webhook 500, Stripe retries forever) or, worse under
-- an OR-based lookup, dedupe month two to month one and never grant its allowance.
drop index if exists public.geo_competitor_entitlements_subscription;
create index if not exists geo_competitor_entitlements_subscription_period
  on public.geo_competitor_entitlements(subscription_id, period_start desc)
  where subscription_id is not null;
create unique index if not exists geo_competitor_entitlements_session
  on public.geo_competitor_entitlements(session_id)
  where session_id is not null;
create unique index if not exists geo_competitor_entitlements_reference
  on public.geo_competitor_entitlements(reference)
  where reference is not null;
-- A charge can back at most one entitlement; the dispute/refund path looks it up.
create unique index if not exists geo_competitor_entitlements_charge
  on public.geo_competitor_entitlements(charge_id)
  where charge_id is not null;

-- ---------------------------------------------------------------------------
-- 3. Reports
-- ---------------------------------------------------------------------------
-- Created queued by geo_competitor_reserve_report, claimed and progressed by
-- the background worker, and finished through geo_competitor_finish_report.
-- (user_id, request_id) makes startReport idempotent for a retried request.
create table if not exists public.geo_competitor_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  entitlement_id uuid references public.geo_competitor_entitlements(id) on delete set null,
  plan text not null check (plan in ('single', 'monthly')),
  request_id uuid not null,
  target_url text not null,
  target_domain text not null,
  competitor_urls jsonb not null default '[]'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed')),
  progress jsonb,
  error_message text,
  page_count integer check (page_count is null or page_count > 0),
  report jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  unique (user_id, request_id)
);

create index if not exists geo_competitor_reports_user_created
  on public.geo_competitor_reports(user_id, created_at desc);
create index if not exists geo_competitor_reports_user_status
  on public.geo_competitor_reports(user_id, status);
create index if not exists geo_competitor_reports_previous
  on public.geo_competitor_reports(user_id, target_domain, completed_at desc);

-- ---------------------------------------------------------------------------
-- 4. Webhook ledger
-- ---------------------------------------------------------------------------
-- Idempotency record for competitor events. The handler inserts with
-- on_conflict=id and ignore-duplicates after the work is done, and returns true
-- immediately for an event id it finds here.
create table if not exists public.geo_competitor_webhook_events (
  id text primary key check (id like 'evt_%'),
  event_type text not null,
  created_at timestamptz not null default now()
);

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

-- ---------------------------------------------------------------------------
-- 5. geo_competitor_reserve_report
-- ---------------------------------------------------------------------------
-- Reserves one report run for a user and queues the report. Returns the same
-- id for a repeated request id, refuses while another report is queued or
-- running (report_running), while the only entitlement is on hold
-- (billing_hold), and when no entitlement has runs left
-- (competitor_limit_exceeded with maxCompetitors for the message).
--
-- Two safeguards the code depends on: an advisory lock makes the one-active
-- check race-free, and a queued/running report abandoned by its worker is failed
-- here (with its run returned) so a dispatch or timeout failure cannot lock the
-- account out of every later report.
create or replace function public.geo_competitor_reserve_report(
  p_user uuid,
  p_request uuid,
  p_url text,
  p_domain text,
  p_competitors jsonb,
  p_livemode boolean
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.geo_competitor_reports%rowtype;
  e public.geo_competitor_entitlements%rowtype;
  maxc integer;
begin
  if p_user is null or p_request is null then
    raise exception 'A user and a request id are required';
  end if;

  -- Serialize reservations per user: the queued/running check below is not a
  -- constraint, so two concurrent retries could otherwise both queue a run.
  perform pg_advisory_xact_lock(hashtext('geo_competitor_reports:' || p_user::text));

  -- A report whose worker never claimed it, or that outlived the background
  -- function ceiling, would otherwise block every later report and keep the run
  -- it consumed. Fail it once, return the run, and let the customer retry.
  with stale as (
    update public.geo_competitor_reports
      set status = 'failed',
          progress = null,
          error_message = 'Report could not be completed: its worker did not start or finish. Your report run allowance was restored.',
          completed_at = now()
      where user_id = p_user
        and (
          (status = 'queued' and created_at < now() - interval '15 minutes')
          or (status = 'running' and coalesce(started_at, created_at) < now() - interval '45 minutes')
        )
      returning entitlement_id
  )
  update public.geo_competitor_entitlements ent
    set used_runs = greatest(0, ent.used_runs - 1), updated_at = now()
    from stale
    where stale.entitlement_id is not null and ent.id = stale.entitlement_id;

  select * into r from public.geo_competitor_reports
    where user_id = p_user and request_id = p_request limit 1;
  if found then
    return jsonb_build_object(
      'allowed', true,
      'id', r.id,
      'status', r.status,
      'maxCompetitors', coalesce(
        (select max_competitors from public.geo_competitor_entitlements where id = r.entitlement_id),
        5
      )
    );
  end if;

  if exists (
    select 1 from public.geo_competitor_reports
    where user_id = p_user and status in ('queued', 'running')
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'report_running');
  end if;

  select * into e from public.geo_competitor_entitlements
    where user_id = p_user
      and livemode = p_livemode
      and state = 'active'
      and used_runs < allowance_runs
      and (plan = 'single' or period_end is null or period_end > now())
    order by (plan = 'monthly') desc, created_at desc
    limit 1
    for update;

  if not found then
    if exists (
      select 1 from public.geo_competitor_entitlements
      where user_id = p_user and livemode = p_livemode and state = 'hold'
        and used_runs < allowance_runs
        and (plan = 'single' or period_end is null or period_end > now())
    ) then
      return jsonb_build_object('allowed', false, 'reason', 'billing_hold');
    end if;
    select max(max_competitors) into maxc from public.geo_competitor_entitlements
      where user_id = p_user and livemode = p_livemode;
    return jsonb_build_object(
      'allowed', false,
      'reason', 'competitor_limit_exceeded',
      'maxCompetitors', coalesce(maxc, 5)
    );
  end if;

  insert into public.geo_competitor_reports (
    user_id, entitlement_id, plan, request_id, target_url, target_domain, competitor_urls, status
  ) values (
    p_user, e.id, e.plan, p_request, p_url, p_domain, coalesce(p_competitors, '[]'::jsonb), 'queued'
  ) returning * into r;

  update public.geo_competitor_entitlements
    set used_runs = used_runs + 1, updated_at = now()
    where id = e.id;

  return jsonb_build_object(
    'allowed', true,
    'id', r.id,
    'status', r.status,
    'maxCompetitors', e.max_competitors
  );
end $$;

-- ---------------------------------------------------------------------------
-- 6. geo_competitor_finish_report
-- ---------------------------------------------------------------------------
-- The worker's only completion path. A successful run stores the report; a
-- failed run stores the message and returns the reserved run, which is what the
-- error text promises the customer.
create or replace function public.geo_competitor_finish_report(
  p_report uuid,
  p_data jsonb,
  p_pages integer,
  p_error text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.geo_competitor_reports%rowtype;
begin
  update public.geo_competitor_reports
    set status = case when p_error is null then 'completed' else 'failed' end,
        report = p_data,
        page_count = p_pages,
        error_message = nullif(btrim(coalesce(p_error, '')), ''),
        progress = null,
        completed_at = now()
    where id = p_report and status in ('queued', 'running')
    returning * into r;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_running');
  end if;

  if p_error is not null and r.entitlement_id is not null then
    update public.geo_competitor_entitlements
      set used_runs = greatest(0, used_runs - 1), updated_at = now()
      where id = r.entitlement_id;
  end if;

  return jsonb_build_object('ok', true, 'status', r.status);
end $$;

-- ---------------------------------------------------------------------------
-- 7. geo_competitor_record_entitlement
-- ---------------------------------------------------------------------------
-- Called after a verified checkout session or a verified paid invoice. One row
-- per paid period, idempotent on checkout session, invoice reference, payment
-- intent and charge, so a webhook retry or a page reload cannot mint a second
-- allowance. The subscription is not a key: each renewal invoice adds its row.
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
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  e public.geo_competitor_entitlements%rowtype;
  allowance integer;
  maxc integer;
begin
  if p_user is null then
    raise exception 'A user is required';
  end if;
  if p_plan not in ('single', 'monthly') then
    raise exception 'Unknown competitor plan';
  end if;

  -- A subscription is deliberately not an idempotency key: each paid month is a
  -- separate invoice with its own 3-run allowance. Session, invoice reference,
  -- payment intent and charge are the only keys that cannot recur legitimately.
  select * into e from public.geo_competitor_entitlements
    where (p_session_id is not null and session_id = p_session_id)
       or (p_reference is not null and reference = p_reference)
       or (p_intent is not null and payment_intent = p_intent)
       or (p_charge is not null and charge_id = p_charge)
    limit 1;
  if found then
    return jsonb_build_object('id', e.id, 'plan', e.plan, 'state', e.state);
  end if;

  allowance := case when p_plan = 'monthly' then 3 else 1 end;
  maxc := case when p_plan = 'monthly' then 8 else 5 end;

  insert into public.geo_competitor_entitlements (
    user_id, plan, price_id, livemode, amount, state, allowance_runs, used_runs,
    max_competitors, period_start, period_end, cancel_at_period_end, customer_id,
    subscription_id, session_id, reference, payment_intent, charge_id
  ) values (
    p_user, p_plan, p_price_id, p_livemode, p_amount, 'active', allowance, 0,
    maxc, p_start, p_end, coalesce(p_cancel_end, false), p_customer_id,
    p_subscription_id, p_session_id, p_reference, p_intent, p_charge
  ) returning * into e;

  return jsonb_build_object('id', e.id, 'plan', e.plan, 'state', e.state);
end $$;

-- ---------------------------------------------------------------------------
-- 8. geo_competitor_set_hold
-- ---------------------------------------------------------------------------
-- Refunds and disputes pause new runs. The webhook holds by charge and by
-- subscription, so a release resolves the subscription from the charge and lifts
-- the hold on every period row. Rows that cannot come back (period over or
-- allowance spent) become 'expired' instead of lingering as 'hold'.
create or replace function public.geo_competitor_set_hold(
  p_charge text,
  p_subscription text,
  p_hold boolean
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
  sub text;
begin
  if p_charge is null and p_subscription is null then
    return jsonb_build_object('updated', 0);
  end if;

  -- A refund/dispute puts every period row of the subscription on hold (the
  -- webhook passes both keys), so a win must be able to lift the hold the same
  -- way. Resolve the subscription from the disputed charge for the release.
  if not p_hold then
    select e.subscription_id into sub from public.geo_competitor_entitlements e
      where p_charge is not null and e.charge_id = p_charge and e.subscription_id is not null
      limit 1;
  end if;

  update public.geo_competitor_entitlements
    set state = case when p_hold then 'hold' else 'active' end,
        updated_at = now()
    where (
      (p_charge is not null and charge_id = p_charge)
      or (p_subscription is not null and subscription_id = p_subscription)
      or (not p_hold and sub is not null and subscription_id = sub)
    )
    and (
      (
        p_hold
        and state <> 'expired'
        and (plan = 'single' or period_end is null or period_end > now())
      )
      or (
        not p_hold
        and state <> 'expired'
        and used_runs < allowance_runs
        and (plan = 'single' or period_end is null or period_end > now())
      )
    );
  get diagnostics n = row_count;

  -- A released row that cannot come back (period over or allowance spent) must
  -- not stay 'hold': the workspace reads any hold with runs left as "account on
  -- hold", and the customer would see that badge forever.
  if not p_hold then
    update public.geo_competitor_entitlements
      set state = 'expired', updated_at = now()
      where state = 'hold'
        and (
          (p_charge is not null and charge_id = p_charge)
          or (p_subscription is not null and subscription_id = p_subscription)
          or (sub is not null and subscription_id = sub)
        )
        and (
          used_runs >= allowance_runs
          or (plan = 'monthly' and period_end is not null and period_end <= now())
        );
  end if;

  return jsonb_build_object('updated', n);
end $$;

revoke all on function public.geo_competitor_reserve_report(uuid, uuid, text, text, jsonb, boolean) from public, anon, authenticated;
revoke all on function public.geo_competitor_finish_report(uuid, jsonb, integer, text) from public, anon, authenticated;
revoke all on function public.geo_competitor_record_entitlement(uuid, text, text, boolean, integer, text, text, text, text, text, text, boolean, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.geo_competitor_set_hold(text, text, boolean) from public, anon, authenticated;

grant execute on function public.geo_competitor_reserve_report(uuid, uuid, text, text, jsonb, boolean) to service_role;
grant execute on function public.geo_competitor_finish_report(uuid, jsonb, integer, text) to service_role;
grant execute on function public.geo_competitor_record_entitlement(uuid, text, text, boolean, integer, text, text, text, text, text, text, boolean, timestamptz, timestamptz) to service_role;
grant execute on function public.geo_competitor_set_hold(text, text, boolean) to service_role;

commit;
