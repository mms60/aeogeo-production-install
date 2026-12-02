-- Competitor Intelligence schema, additive only.
-- Run after 30-search-performance.sql. Migration 30 is applied; this is 31.
--
-- RENUMBERED 2026-12-02 — this file was 30-competitor-intelligence.sql.
-- Two migrations shared the 30 prefix: 30-search-performance.sql is the applied
-- one, so the competitor intelligence migration moves to 31. Its
-- objects, decisions and ordering are unchanged; only the prefix moved.
--
-- STATUS — verified 2026-12-02: PRESENT IN PRODUCTION; APPLIED IN TEST.
--   Production `ftwohoenimegsmtliqgz`: the four tables
--   (geo_competitor_checkouts, geo_competitor_entitlements,
--   geo_competitor_reports, geo_competitor_webhook_events) were verified
--   read-only through PostgREST; the functions there were not independently
--   verified and are not claimed as present. Recorded in BUILD-STATUS.md §1.1
--   and §4.
--   Test `wmdlsetqrxygleletygl`: applied 2026-12-02. All four tables (RLS on,
--   service-role-only grants) and all four functions (security definer,
--   service-role-only execute) were verified by catalog query. The test project
--   now has migrations 22, 23, 25, 26, 27 and 31; 28, 29 and 30 remain
--   unapplied.
--   The file stays tracked because netlify/functions/ calls every
--   object below and a rebuild from this branch would otherwise be missing a
--   tracked feature's schema. No deploy or build step runs a .sql file, so the
--   tree documents the deployed schema rather than applying it.
--   All three product decisions in the provenance block below were settled on
--   2026-12-01: R5 spends the soonest-expiring allowance first, R6's refund is
--   guarded so a retry cannot refund twice, and R10 keeps the account-wide hold
--   ahead of the running-job check. Nothing in this file is still marked open;
--   it defines the running production schema, which this branch has not run.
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
-- BILLING-RULE PROVENANCE — audited 2026-12-01 against the call sites above.
-- Every allowance rule these four functions enforce is listed here with where it
-- comes from. A rule the code does not state is the product's to settle, and
-- nothing else in this file may invent one; three were open after the audit and
-- all three are marked SETTLED with their reason below (R5, R6, R10). No
-- decision in this file is open.
--
--   R1 allowance amounts ...... single 1 run / 5 competitors, monthly 3 runs /
--                              8 competitors. CITED: CATALOG at
--                              competitor-intelligence.js:14-36 (runs and
--                              maxCompetitors at :22-23 and :31-32), repeated
--                              to the buyer in the checkout copy at :433-434.
--   R2 monthly renewal ........ one row per PAID invoice, 3 runs, period taken
--                              from that invoice's line. CITED: the first-invoice
--                              path (:322) and every renewal via invoice.paid
--                              (:668) both record one row keyed on the invoice
--                              id; invoiceProof refuses prorated or multi-line
--                              invoices, so a renewal can only be a full month;
--                              the copy says "per paid month" (:433).
--   R3 no rollover ............ a monthly row is spendable only while period_end
--                              is in the future. CITED: workspaceState
--                              validPeriod (:493-494).
--   R4 consumption at reserve . one run leaves the allowance when the report is
--                              reserved, not when it completes. CITED:
--                              reserve_report is the only RPC called before the
--                              job (:564) and the failure message promises that
--                              run back (run-competitor-report-background.js:63).
--   R5 consumption order ...... SETTLED 2026-12-01: spend the soonest-expiring
--                              allowance first — monthly rows by period_end,
--                              then single rows, which never expire. RATIONALE:
--                              a monthly run is forfeited at period_end while a
--                              single run is not, so spending the expiring row
--                              first maximises what the buyer gets for money
--                              already spent. No call site states an order, so
--                              this is a product default and not a citation;
--                              the buyer-visible total sums remaining runs
--                              across rows (:495), so the order is invisible to
--                              the UI and cannot drift from it.
--   R6 failure refund ......... a failed job returns the run it consumed. CITED:
--                              the message the buyer sees, "Your report run
--                              allowance was restored"
--                              (run-competitor-report-background.js:63), which
--                              the p_error branch below satisfies.
--                              SETTLED 2026-12-01: the refund is idempotent. It
--                              follows only the status write that moves a report
--                              out of queued/running, so a repeated p_error call
--                              matches no row and refunds nothing. Asserted by
--                              tests/competitor-intelligence-database.test.cjs.
--                              SETTLED 2026-12-01 (success path): the same
--                              terminal filter guards completion, so a p_data
--                              call that lands after a failure cannot reopen a
--                              refunded report, and a repeated success keeps
--                              the first stored outcome instead of overwriting
--                              it. Asserted by the same test file.
--   R7 hold pauses new runs ... any hold row with runs left pauses new reports
--                              for the whole account. CITED: workspaceState
--                              hasHold (:492) and the 402 the handler raises for
--                              it (:579).
--   R8 one report at a time ... a queued or running job blocks a second one.
--                              CITED: the handler's 409 "already running" (:576).
--   R9 competitor cap ......... the chosen entitlement's max_competitors (5
--                              single / 8 monthly) caps a single report. CITED:
--                              the handler's 400 "up to N competitors" (:582)
--                              and the hard pre-check of 8 (:560-562).
--   R10 hold precedence ....... SETTLED 2026-12-01: the account-wide hold is
--                              tested before the running-job check, so a
--                              request that hits both returns billing_hold.
--                              RATIONALE: a hold is the durable blocker — the
--                              caller cannot clear it by waiting — while
--                              report_running is transient and would only tell
--                              them to retry into the same 402. Surfacing the
--                              blocker they can act on is the predictable
--                              mapping for the handler's 402 (:579).
--
-- Nothing here re-checks a price: amount and livemode are already verified by
-- chargeProof / invoiceProof (competitor-intelligence.js:190-250) before any RPC
-- is called, so the figures recorded are evidence, not policy.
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
-- One row per purchase (single) or per paid monthly invoice (R2), so an account
-- accumulates rows and the workspace sums the remaining runs across them
-- (competitor-intelligence.js:482-496).
-- ---------------------------------------------------------------------------
create table if not exists public.geo_competitor_entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null check (plan in ('single','monthly')),
  price_id text not null,
  amount integer not null check (amount > 0),
  livemode boolean not null default false,
  state text not null default 'active' check (state in ('active','hold','expired')),
  -- R1. single: 1 run / 5 competitors. monthly: 3 runs / 8 competitors.
  -- These are the only allowance figures in this schema and both are cited;
  -- do not add a third without a citation (see the header).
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
-- Called after a verified single charge (:343) and on every paid monthly invoice
-- (:322 for the first invoice, :668 for each renewal). Returns the entitlement
-- row; the caller reads .id from it.
-- Grants nothing of its own: R1 fixes the allowance, and the only way to obtain
-- more runs is another purchase or another paid invoice (R2).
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
  -- R1 — cited to the catalogue, not chosen here.
  v_runs constant integer := case when p_plan = 'monthly' then 3 else 1 end;
  v_max constant integer := case when p_plan = 'monthly' then 8 else 5 end;
begin
  if p_plan not in ('single','monthly') then
    raise exception 'unknown competitor plan %', p_plan;
  end if;

  -- Replay of the same purchase: return what is already recorded. Both callers
  -- key their recording on a Stripe object id — the session id for a single
  -- (:352), the invoice id for a monthly period (:331, :677) — so unique
  -- (reference) is the only thing stopping a replayed webhook from granting a
  -- second allowance. Refreshing cancel_at_period_end here agrees with the PATCH
  -- the subscription webhook applies directly (:686-691); it is not a separate
  -- entitlement rule.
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
-- {allowed:false, reason}. Three reasons have their own message in the handler —
-- report_running (:576), billing_hold (:579), competitor_limit_exceeded (:582);
-- every other reason, including no_active_entitlement, falls through to the
-- generic 402 (:584), which is why it needs no separate message.
-- Takes one run at reservation time (R4); the job is dispatched only after this
-- returns allowed (:587-589).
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

  -- R7 — the predicate is the workspace's own hasHold test
  -- (competitor-intelligence.js:492), and the handler raises 402 for it (:579).
  -- Account-wide on purpose: the message says "New report runs are paused", not
  -- "this package is paused".
  -- R10, settled 2026-12-01: the hold is tested before the running-job check, so
  -- a request matching both reasons returns billing_hold. The hold is the part
  -- the caller cannot resolve by waiting; report_running is transient and would
  -- send them back into the same 402 on retry.
  if exists (
    select 1 from public.geo_competitor_entitlements
    where user_id = p_user and livemode = coalesce(p_livemode, false)
      and state = 'hold' and used_runs < allowance_runs
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'billing_hold');
  end if;

  -- R8 — one report at a time per account (:576).
  if exists (
    select 1 from public.geo_competitor_reports
    where user_id = p_user and status in ('queued','running')
  ) then
    return jsonb_build_object('allowed', false, 'reason', 'report_running');
  end if;

  -- R3 + R4 — spendable rows are active, have runs left and (for a monthly row)
  -- are still inside their paid period. Identical to the workspace's validPeriod
  -- test (competitor-intelligence.js:493-494), so what the buyer sees and what
  -- this function may spend cannot drift.
  --
  -- R5, settled 2026-12-01 — spend the soonest-expiring allowance first. A
  -- monthly run is forfeited at period_end; a single run never expires, so the
  -- expiring row goes first and the durable one is kept for later. Ties break on
  -- created_at then id so `limit 1` is deterministic under concurrency. The
  -- buyer-visible total sums remaining runs across rows (:495), so this order is
  -- invisible to the UI and cannot drift from what the workspace reports.
  select * into v_ent
  from public.geo_competitor_entitlements
  where user_id = p_user
    and livemode = coalesce(p_livemode, false)
    and state = 'active'
    and used_runs < allowance_runs
    and (plan = 'single' or period_end is null or period_end > now())
  order by (case when period_end is null then 1 else 0 end),
           period_end asc,
           created_at asc,
           id asc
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
-- Completes or fails a job. A failure returns the consumed run (R6), which is
-- exactly what the caller's message promises
-- (run-competitor-report-background.js:57-65, the string at :63).
-- The refund is idempotent: the status write below is the guard, and used_runs
-- moves down only when that write actually transitioned a queued/running report.
-- A retried p_error call (Netlify timeout, manual re-dispatch) therefore matches
-- no row, keeps the first error_message and completed_at, and refunds nothing —
-- one failure can never refund two runs. The same terminal guard covers the
-- success path: a p_data call that lands after the report failed matches no row,
-- so late data can never reopen a refunded failure and hand out a report whose
-- run was already handed back. Settled 2026-12-01; asserted by
-- tests/competitor-intelligence-database.test.cjs.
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
    -- R6, idempotent: the terminal-status filter makes this write the guard as
    -- well as the state change. A report already completed or failed matches no
    -- row, so a repeat call can neither overwrite the stored outcome nor refund
    -- a second run; a queued or running one transitions, and only then is the
    -- consumed run handed back below.
    update public.geo_competitor_reports
      set status = 'failed',
          report = null,
          page_count = null,
          error_message = p_error,
          completed_at = now()
      where id = p_report
        and status not in ('completed', 'failed');

    if not found then
      return;
    end if;

    -- R6: hand the reserved run back, once.
    if v_entitlement is not null then
      update public.geo_competitor_entitlements
        set used_runs = greatest(used_runs - 1, 0), updated_at = now()
        where id = v_entitlement;
    end if;
    return;
  end if;

  -- R6, success path (settled 2026-12-01): the same terminal-status filter is
  -- the guard. Only a queued or running report can complete, so a p_data call
  -- arriving after a failure — the timeout case, where the failure refunded the
  -- run and the result shows up later — matches no row. The report stays failed,
  -- the refund stands, and the row is not completed without a fresh reservation.
  -- The filter also makes a repeated success idempotent: the first stored outcome
  -- and the first page_count are kept.
  update public.geo_competitor_reports
    set status = 'completed',
        report = p_data,
        page_count = p_pages,
        error_message = null,
        completed_at = now()
    where id = p_report
      and status not in ('completed', 'failed');
end $$;

-- ---------------------------------------------------------------------------
-- RPC: set_hold
-- Refund or dispute puts the allowance on hold; a won dispute lifts it.
-- Matched by charge or by subscription, whichever the event carries
-- (competitor-intelligence.js:218 before checkout completes, :701 when a dispute
-- closes won, :703 for a refund or open dispute).
-- A hold never deletes runs, it only stops new ones (R7). Cancelling the
-- subscription at period end after a refund is the code's own PATCH (:707), not
-- a rule of this function.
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
--
--   -- R6 repeat call, stated check. Take a report the function already failed,
--   -- record its entitlement's used_runs, call the function again with another
--   -- p_error, and confirm used_runs is unchanged and error_message still holds
--   -- the first text:
--   --   select entitlement_id, status, error_message, completed_at
--   --     from public.geo_competitor_reports where id = '<failed report>';
--   --   select public.geo_competitor_finish_report('<failed report>', null, null, 'retry');
--   --   select used_runs from public.geo_competitor_entitlements
--   --    where id = '<its entitlement>';
--   -- Expected: the same used_runs, status 'failed', the original error_message
--   -- and completed_at. The same guard must hold for a report already completed:
--   -- an error arriving after success leaves status and report untouched.
--   -- tests/competitor-intelligence-database.test.cjs asserts both cases.
