-- AI Content Humanizer subscriptions.
--
-- Additive only: this migration does not alter any audit table. Apply it to the
-- aeogeosearch-test project first and keep production untouched until the test
-- results are approved.
--
-- Confirmed decisions (6 December 2026):
--   * Starter is $18.99/month and $205.09/year.
--   * Monthly allowances reset on the Stripe subscription anniversary.
--   * Access requires a verified current_period_end (paid-through) in the future.
--   * Premium is not offered at launch and stays unapproved.
--   * "Priority processing" is removed.
--
-- Rollback (test only):
--   drop function if exists public.humanizer_apply_stripe_event(text,text,uuid,text,text,text,text,text,text,timestamptz,timestamptz,timestamptz,boolean,text,text,boolean);
--   drop function if exists public.humanizer_release(uuid,text);
--   drop function if exists public.humanizer_commit(uuid,integer);
--   drop function if exists public.humanizer_reserve(uuid,uuid,text,integer,text);
--   drop table if exists public.humanizer_checkout_sessions;
--   drop table if exists public.humanizer_stripe_events;
--   drop table if exists public.humanizer_free_claims;
--   drop table if exists public.humanizer_requests;
--   drop table if exists public.humanizer_usage_periods;
--   drop table if exists public.humanizer_subscriptions;
--   drop table if exists public.humanizer_plan_catalog;
begin;

-- ---------------------------------------------------------------------------
-- Plan catalog. Server-controlled; no browser writes.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_plan_catalog (
  id text primary key,
  display_name text not null,
  max_words integer not null check (max_words > 0),
  requests_per_month integer not null check (requests_per_month > 0),
  monthly_words integer not null check (monthly_words > 0),
  approved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.humanizer_plan_catalog
  (id, display_name, max_words, requests_per_month, monthly_words, approved)
values
  ('humanizer_starter', 'Starter', 1000, 20, 20000, true),
  ('humanizer_professional', 'Professional', 1500, 40, 60000, true),
  -- Premium is deliberately unapproved. Do not offer it at launch.
  ('humanizer_premium', 'Premium', 2000, 60, 120000, false)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- One Stripe subscription per user.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  customer_id text unique not null,
  subscription_id text unique not null,
  price_id text not null,
  plan text not null references public.humanizer_plan_catalog(id),
  billing_interval text not null check (billing_interval in ('month', 'year')),
  status text not null,
  -- The original Stripe subscription anchor. Monthly usage windows are
  -- calculated from this value, not from the calendar month.
  billing_anchor timestamptz not null,
  current_period_start timestamptz not null,
  -- Verified paid-through date. Access ends when this is not in the future.
  current_period_end timestamptz not null,
  cancel_at_period_end boolean not null default false,
  billing_mode text not null check (billing_mode in ('test', 'live')),
  last_paid_invoice_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (current_period_end > current_period_start)
);

comment on column public.humanizer_subscriptions.current_period_end is
  'Verified paid-through date. Access is allowed only while this is greater than now().';

-- ---------------------------------------------------------------------------
-- Monthly usage windows, anchored to the subscription anniversary.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_usage_periods (
  user_id uuid not null references auth.users(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  requests_used integer not null default 0 check (requests_used >= 0),
  requests_reserved integer not null default 0 check (requests_reserved >= 0),
  words_used integer not null default 0 check (words_used >= 0),
  words_reserved integer not null default 0 check (words_reserved >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, period_start),
  check (period_end > period_start)
);

create index if not exists humanizer_usage_periods_end
  on public.humanizer_usage_periods (period_end);

-- ---------------------------------------------------------------------------
-- Request metadata only. Never store submitted text.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  request_id uuid not null unique,
  plan text not null,
  credit_source text not null check (credit_source in ('free', 'subscription')),
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'failed')),
  words integer not null check (words >= 0),
  billing_period_start timestamptz,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  error_code text
);

create index if not exists humanizer_requests_user_created
  on public.humanizer_requests (user_id, created_at desc);
create index if not exists humanizer_requests_status
  on public.humanizer_requests (status, created_at);

-- ---------------------------------------------------------------------------
-- Durable one-free-submission-per-IP claim.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_free_claims (
  ip_hash text primary key,
  request_id uuid not null unique,
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'failed')),
  claimed_at timestamptz not null default now(),
  completed_at timestamptz,
  expires_at timestamptz not null default now() + interval '30 minutes'
);

create index if not exists humanizer_free_claims_status
  on public.humanizer_free_claims (status, expires_at);

-- ---------------------------------------------------------------------------
-- Separate webhook idempotency from geo_stripe_events.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_stripe_events (
  id text primary key,
  type text not null,
  status text not null default 'processing' check (status in ('processing', 'processed', 'failed')),
  processed_at timestamptz,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists humanizer_stripe_events_status
  on public.humanizer_stripe_events (status, created_at);

-- ---------------------------------------------------------------------------
-- Checkout locking, separate from the audit checkout table.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_checkout_sessions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  customer_id text unique,
  attempt_id uuid not null default gen_random_uuid(),
  plan text not null references public.humanizer_plan_catalog(id),
  billing_interval text not null check (billing_interval in ('month', 'year')),
  stripe_id text unique,
  checkout_url text,
  expires_at timestamptz,
  lock_id uuid,
  lock_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Access control: RLS everywhere; browser reads are limited to the user's own
-- subscription, usage and request metadata. All writes stay service-role-only.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'humanizer_plan_catalog',
    'humanizer_subscriptions',
    'humanizer_usage_periods',
    'humanizer_requests',
    'humanizer_free_claims',
    'humanizer_stripe_events',
    'humanizer_checkout_sessions'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

grant select on public.humanizer_plan_catalog to anon, authenticated;
grant select on public.humanizer_subscriptions to authenticated;
grant select on public.humanizer_usage_periods to authenticated;
grant select on public.humanizer_requests to authenticated;

drop policy if exists humanizer_plan_catalog_read on public.humanizer_plan_catalog;
create policy humanizer_plan_catalog_read
  on public.humanizer_plan_catalog for select
  to anon, authenticated
  using (true);

drop policy if exists humanizer_subscriptions_read_own on public.humanizer_subscriptions;
create policy humanizer_subscriptions_read_own
  on public.humanizer_subscriptions for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists humanizer_usage_periods_read_own on public.humanizer_usage_periods;
create policy humanizer_usage_periods_read_own
  on public.humanizer_usage_periods for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists humanizer_requests_read_own on public.humanizer_requests;
create policy humanizer_requests_read_own
  on public.humanizer_requests for select
  to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Reserve one request atomically. The Edge Function calls this before Groq.
-- p_kind is 'free' or 'subscription'. p_ip_hash is required for free requests.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_reserve(
  p_user uuid,
  p_request uuid,
  p_kind text,
  p_words integer,
  p_ip_hash text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.humanizer_subscriptions%rowtype;
  c public.humanizer_plan_catalog%rowtype;
  u public.humanizer_usage_periods%rowtype;
  r public.humanizer_requests%rowtype;
  claim public.humanizer_free_claims%rowtype;
  v_start timestamptz;
  v_end timestamptz;
  v_months integer := 0;
  v_remaining_requests integer;
  v_remaining_words integer;
begin
  if p_request is null then
    raise exception 'request_id is required';
  end if;
  if p_kind is null or p_kind not in ('free', 'subscription') then
    raise exception 'invalid credit kind';
  end if;
  if p_words is null or p_words < 1 then
    return jsonb_build_object('allowed', false, 'reason', 'invalid_words');
  end if;

  -- Replayed client request IDs never call Groq twice.
  select * into r from public.humanizer_requests where request_id = p_request;
  if found then
    return jsonb_build_object('allowed', false, 'reason', 'duplicate_request', 'status', r.status);
  end if;

  if p_kind = 'free' then
    if p_ip_hash is null or length(p_ip_hash) < 32 then
      return jsonb_build_object('allowed', false, 'reason', 'invalid_ip_hash');
    end if;

    insert into public.humanizer_free_claims (ip_hash, request_id, status, expires_at)
    values (p_ip_hash, p_request, 'reserved', now() + interval '30 minutes')
    on conflict (ip_hash) do nothing;

    if not found then
      select * into claim
        from public.humanizer_free_claims
       where ip_hash = p_ip_hash
       for update;

      if claim.status = 'succeeded' then
        return jsonb_build_object('allowed', false, 'reason', 'free_used');
      end if;
      if claim.status = 'reserved' and claim.expires_at > now() then
        return jsonb_build_object('allowed', false, 'reason', 'free_in_progress');
      end if;

      update public.humanizer_free_claims
         set request_id = p_request,
             status = 'reserved',
             claimed_at = now(),
             completed_at = null,
             expires_at = now() + interval '30 minutes'
       where ip_hash = p_ip_hash;
    end if;

    insert into public.humanizer_requests
      (user_id, request_id, plan, credit_source, status, words)
    values
      (p_user, p_request, 'free', 'free', 'reserved', p_words);

    return jsonb_build_object(
      'allowed', true,
      'request_id', p_request,
      'plan', 'free',
      'credit_source', 'free'
    );
  end if;

  if p_user is null then
    return jsonb_build_object('allowed', false, 'reason', 'auth_required');
  end if;

  select * into s
    from public.humanizer_subscriptions
   where user_id = p_user
   for update;

  if not found or s.current_period_end <= now() then
    return jsonb_build_object('allowed', false, 'reason', 'subscription_inactive');
  end if;

  select * into c from public.humanizer_plan_catalog where id = s.plan;
  if not found or not c.approved then
    return jsonb_build_object('allowed', false, 'reason', 'plan_not_ready');
  end if;
  if p_words > c.max_words then
    return jsonb_build_object('allowed', false, 'reason', 'max_words_exceeded');
  end if;

  -- The subscription anchor is fixed. Find the current anniversary month
  -- without chaining month-end dates, then stop at the paid-through date.
  while s.billing_anchor + make_interval(months => v_months + 1) <= now() loop
    v_months := v_months + 1;
  end loop;
  v_start := s.billing_anchor + make_interval(months => v_months);
  v_end := least(
    s.billing_anchor + make_interval(months => v_months + 1),
    s.current_period_end
  );

  if v_start > now() or v_end <= v_start then
    return jsonb_build_object('allowed', false, 'reason', 'subscription_inactive');
  end if;

  insert into public.humanizer_usage_periods
    (user_id, period_start, period_end)
  values
    (p_user, v_start, v_end)
  on conflict (user_id, period_start) do update
    set period_end = greatest(public.humanizer_usage_periods.period_end, excluded.period_end),
        updated_at = now();

  select * into u
    from public.humanizer_usage_periods
   where user_id = p_user and period_start = v_start
   for update;

  if u.requests_used + u.requests_reserved >= c.requests_per_month then
    return jsonb_build_object('allowed', false, 'reason', 'request_limit_reached');
  end if;
  if u.words_used + u.words_reserved + p_words > c.monthly_words then
    return jsonb_build_object('allowed', false, 'reason', 'word_limit_reached');
  end if;

  insert into public.humanizer_requests
    (user_id, request_id, plan, credit_source, status, words, billing_period_start)
  values
    (p_user, p_request, s.plan, 'subscription', 'reserved', p_words, v_start);

  update public.humanizer_usage_periods
     set requests_reserved = requests_reserved + 1,
         words_reserved = words_reserved + p_words,
         updated_at = now()
   where user_id = p_user and period_start = v_start;

  v_remaining_requests := greatest(0, c.requests_per_month - u.requests_used - u.requests_reserved - 1);
  v_remaining_words := greatest(0, c.monthly_words - u.words_used - u.words_reserved - p_words);

  return jsonb_build_object(
    'allowed', true,
    'request_id', p_request,
    'plan', s.plan,
    'credit_source', 'subscription',
    'period_start', v_start,
    'period_end', v_end,
    'remaining_requests', v_remaining_requests,
    'remaining_words', v_remaining_words
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Commit a successful request: reserved -> used.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_commit(
  p_request uuid,
  p_actual_words integer default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.humanizer_requests%rowtype;
  u public.humanizer_usage_periods%rowtype;
  v_actual integer;
begin
  select * into r
    from public.humanizer_requests
   where request_id = p_request
   for update;

  if not found or r.status <> 'reserved' then
    return;
  end if;

  v_actual := least(greatest(coalesce(p_actual_words, r.words), 0), r.words);

  if r.credit_source = 'subscription' then
    select * into u
      from public.humanizer_usage_periods
     where user_id = r.user_id and period_start = r.billing_period_start
     for update;

    if not found then
      raise exception 'humanizer usage period missing for request %', p_request;
    end if;

    update public.humanizer_usage_periods
       set requests_reserved = greatest(0, requests_reserved - 1),
           requests_used = requests_used + 1,
           words_reserved = greatest(0, words_reserved - r.words),
           words_used = words_used + v_actual,
           updated_at = now()
     where user_id = r.user_id and period_start = r.billing_period_start;
  elsif r.credit_source = 'free' then
    update public.humanizer_free_claims
       set status = 'succeeded',
           completed_at = now()
     where request_id = p_request and status = 'reserved';
  end if;

  update public.humanizer_requests
     set status = 'succeeded',
         words = v_actual,
         completed_at = now(),
         error_code = null
   where id = r.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Release a failed or aborted request without consuming the allowance.
-- A failed free claim becomes retryable immediately.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_release(
  p_request uuid,
  p_error_code text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.humanizer_requests%rowtype;
begin
  select * into r
    from public.humanizer_requests
   where request_id = p_request
   for update;

  if not found or r.status <> 'reserved' then
    return;
  end if;

  if r.credit_source = 'subscription' then
    update public.humanizer_usage_periods
       set requests_reserved = greatest(0, requests_reserved - 1),
           words_reserved = greatest(0, words_reserved - r.words),
           updated_at = now()
     where user_id = r.user_id and period_start = r.billing_period_start;
  elsif r.credit_source = 'free' then
    update public.humanizer_free_claims
       set status = 'failed',
           completed_at = now(),
           expires_at = now()
     where request_id = p_request and status = 'reserved';
  end if;

  update public.humanizer_requests
     set status = 'failed',
         completed_at = now(),
         error_code = left(p_error_code, 100)
   where id = r.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Apply a verified Stripe subscription event. The caller must verify the
-- signature and map the price before calling this function.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_apply_stripe_event(
  p_event text,
  p_event_type text,
  p_user uuid,
  p_customer text,
  p_subscription text,
  p_price text,
  p_plan text,
  p_interval text,
  p_status text,
  p_anchor timestamptz,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_cancel_at_period_end boolean,
  p_billing_mode text,
  p_last_paid_invoice_id text default null,
  p_revoked boolean default false
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_customer text;
  v_old_subscription text;
  v_old_start timestamptz;
  v_old_end timestamptz;
  v_old_anchor timestamptz;
  v_old_invoice text;
begin
  if p_event is null or p_event_type is null or p_user is null
     or p_customer is null or p_subscription is null or p_price is null
     or p_plan is null or p_status is null or p_anchor is null
     or p_period_start is null or p_period_end is null
     or p_billing_mode is null then
    raise exception 'humanizer stripe event is missing required fields';
  end if;
  if p_interval is null or p_interval not in ('month', 'year') then
    raise exception 'invalid billing interval';
  end if;
  if p_billing_mode not in ('test', 'live') then
    raise exception 'invalid billing mode';
  end if;

  insert into public.humanizer_stripe_events (id, type, status)
  values (p_event, p_event_type, 'processing')
  on conflict (id) do nothing;

  if not found then
    return;
  end if;

  select customer_id, subscription_id, current_period_start, current_period_end,
         billing_anchor, last_paid_invoice_id
    into v_old_customer, v_old_subscription, v_old_start, v_old_end,
         v_old_anchor, v_old_invoice
    from public.humanizer_subscriptions
   where user_id = p_user
   for update;

  if v_old_customer is not null and v_old_customer is distinct from p_customer then
    raise exception 'humanizer customer ownership mismatch';
  end if;
  -- Ignore an older event for a different subscription after access has begun.
  if v_old_subscription is distinct from p_subscription
     and (coalesce(v_old_end, '-infinity'::timestamptz) > now()
          or coalesce(v_old_anchor, '-infinity'::timestamptz) >= p_anchor) then
    update public.humanizer_stripe_events
       set status = 'processed', processed_at = now()
     where id = p_event;
    return;
  end if;

  insert into public.humanizer_subscriptions
    (user_id, customer_id, subscription_id, price_id, plan, billing_interval,
     status, billing_anchor, current_period_start, current_period_end,
     cancel_at_period_end, billing_mode, last_paid_invoice_id)
  values
    (p_user, p_customer, p_subscription, p_price, p_plan, p_interval,
     p_status, p_anchor, p_period_start,
     case when p_revoked then least(p_period_end, now()) else p_period_end end,
     coalesce(p_cancel_at_period_end, false), p_billing_mode, p_last_paid_invoice_id)
  on conflict (user_id) do update
    set customer_id = excluded.customer_id,
        subscription_id = excluded.subscription_id,
        price_id = excluded.price_id,
        plan = excluded.plan,
        billing_interval = excluded.billing_interval,
        status = excluded.status,
        billing_anchor = case
          when v_old_subscription is distinct from excluded.subscription_id then excluded.billing_anchor
          else coalesce(v_old_anchor, excluded.billing_anchor)
        end,
        current_period_start = case
          when v_old_subscription is distinct from excluded.subscription_id then excluded.current_period_start
          else greatest(coalesce(v_old_start, excluded.current_period_start), excluded.current_period_start)
        end,
        current_period_end = case
          when p_revoked then least(coalesce(v_old_end, now()), now())
          when v_old_subscription is distinct from excluded.subscription_id then excluded.current_period_end
          else greatest(coalesce(v_old_end, excluded.current_period_end), excluded.current_period_end)
        end,
        cancel_at_period_end = excluded.cancel_at_period_end,
        billing_mode = excluded.billing_mode,
        last_paid_invoice_id = coalesce(excluded.last_paid_invoice_id, v_old_invoice),
        updated_at = now();

  update public.humanizer_stripe_events
     set status = 'processed', processed_at = now()
   where id = p_event;
end;
$$;

-- ---------------------------------------------------------------------------
-- Service-role-only RPC grants.
-- ---------------------------------------------------------------------------
revoke all on function public.humanizer_reserve(uuid, uuid, text, integer, text)
  from public, anon, authenticated;
revoke all on function public.humanizer_commit(uuid, integer)
  from public, anon, authenticated;
revoke all on function public.humanizer_release(uuid, text)
  from public, anon, authenticated;
revoke all on function public.humanizer_apply_stripe_event(
  text, text, uuid, text, text, text, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, text, text, boolean
) from public, anon, authenticated;

grant execute on function public.humanizer_reserve(uuid, uuid, text, integer, text)
  to service_role;
grant execute on function public.humanizer_commit(uuid, integer)
  to service_role;
grant execute on function public.humanizer_release(uuid, text)
  to service_role;
grant execute on function public.humanizer_apply_stripe_event(
  text, text, uuid, text, text, text, text, text, text,
  timestamptz, timestamptz, timestamptz, boolean, text, text, boolean
) to service_role;

commit;

-- Verification, run after applying (read-only):
--
--   select id, approved from public.humanizer_plan_catalog order by id;
--   -- humanizer_premium must be approved = false.
--
--   select count(*) from public.humanizer_subscriptions where current_period_end <= now();
--   select count(*) from public.humanizer_usage_periods
--    where requests_used < 0 or requests_reserved < 0 or words_used < 0 or words_reserved < 0;
--
--   select proname, prosecdef
--     from pg_proc
--    where proname like 'humanizer_%'
--    order by proname;
