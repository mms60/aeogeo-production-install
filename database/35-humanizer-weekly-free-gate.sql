-- AI Content Humanizer: one free rewrite per week per email and per IP.
--
-- Additive only. Nothing in migration 32 is altered or dropped; the subscription
-- tables built there stay untouched and keep their own grants.
--
-- Rule (confirmed 9 December 2026):
--   * One free rewrite per rolling week for each email address.
--   * One free rewrite per rolling week for each IP address.
--   * A week starts on Monday 00:00 UTC and resets seven days later.
--   * An active paid plan lifts the weekly limit; the plan limits then apply.
--
-- Only hashes reach the database. The Edge Function hashes the email and the IP
-- with SHA-256 before it calls these functions, so no address is ever stored.
--
-- Rollback:
--   drop function if exists public.humanizer_revoke_plan(text);
--   drop function if exists public.humanizer_grant_plan(text,text,text,text,text,text,timestamptz);
--   drop function if exists public.humanizer_claim_free_week(text,text);
--   drop table if exists public.humanizer_entitlements;
--   drop table if exists public.humanizer_free_week_claims;
begin;

-- ---------------------------------------------------------------------------
-- Weekly free claims. One row per email per week and one row per IP per week.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_free_week_claims (
  email_hash text not null check (length(email_hash) between 32 and 128),
  ip_hash text not null check (length(ip_hash) between 32 and 128),
  -- Monday 00:00 UTC of the week the free rewrite was spent in.
  week_start date not null,
  created_at timestamptz not null default now(),
  primary key (email_hash, week_start)
);

create unique index if not exists humanizer_free_week_claims_ip
  on public.humanizer_free_week_claims (ip_hash, week_start);

create index if not exists humanizer_free_week_claims_week
  on public.humanizer_free_week_claims (week_start);

comment on column public.humanizer_free_week_claims.week_start is
  'Monday 00:00 UTC of the week the free rewrite was spent in. The next free rewrite opens seven days later.';

-- ---------------------------------------------------------------------------
-- Paid plans claimed by email. Written only by the verified Stripe webhook.
-- ---------------------------------------------------------------------------
create table if not exists public.humanizer_entitlements (
  email_hash text primary key check (length(email_hash) between 32 and 128),
  plan text not null check (plan in ('beginner', 'professional')),
  billing_interval text check (billing_interval in ('month', 'year')),
  status text not null default 'active',
  stripe_customer_id text,
  stripe_subscription_id text unique,
  -- Access ends when this is not in the future.
  current_period_end timestamptz not null,
  updated_at timestamptz not null default now()
);

create index if not exists humanizer_entitlements_period_end
  on public.humanizer_entitlements (current_period_end);

comment on column public.humanizer_entitlements.current_period_end is
  'Verified paid-through date. A plan is active only while this is greater than now().';

-- ---------------------------------------------------------------------------
-- Access control: browser roles cannot read or write either table.
-- ---------------------------------------------------------------------------
alter table public.humanizer_free_week_claims enable row level security;
alter table public.humanizer_entitlements enable row level security;

revoke all on public.humanizer_free_week_claims from public, anon, authenticated;
revoke all on public.humanizer_entitlements from public, anon, authenticated;

grant all on public.humanizer_free_week_claims to service_role;
grant all on public.humanizer_entitlements to service_role;

-- ---------------------------------------------------------------------------
-- Claim one free rewrite for this week.
-- Returns:
--   { allowed: true,  reason: 'free', week_start, resets_at }        -> run it
--   { allowed: false, reason: 'paid_plan', plan, current_period_end } -> run it
--   { allowed: false, reason: 'free_used', week_start, resets_at }    -> show plans
--   { allowed: false, reason: 'invalid_subject' }                     -> caller fails closed
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_claim_free_week(
  p_email_hash text,
  p_ip_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_week date := date_trunc('week', now() at time zone 'utc')::date;
  v_reset timestamptz := (date_trunc('week', now() at time zone 'utc') + interval '7 days') at time zone 'utc';
  e public.humanizer_entitlements%rowtype;
  v_claim public.humanizer_free_week_claims%rowtype;
begin
  if p_email_hash is null or length(p_email_hash) < 32
     or p_ip_hash is null or length(p_ip_hash) < 32 then
    return jsonb_build_object('allowed', false, 'reason', 'invalid_subject');
  end if;

  select * into e
    from public.humanizer_entitlements
   where email_hash = p_email_hash;

  if found and e.current_period_end > now() and e.status in ('active', 'trialing') then
    return jsonb_build_object(
      'allowed', false,
      'reason', 'paid_plan',
      'plan', e.plan,
      'billing_interval', e.billing_interval,
      'current_period_end', e.current_period_end
    );
  end if;

  insert into public.humanizer_free_week_claims (email_hash, ip_hash, week_start)
  values (p_email_hash, p_ip_hash, v_week)
  on conflict do nothing;

  if not found then
    -- Either this email or this IP already spent the free rewrite this week.
    select * into v_claim
      from public.humanizer_free_week_claims
     where week_start = v_week
       and (email_hash = p_email_hash or ip_hash = p_ip_hash)
     order by created_at
     limit 1;

    return jsonb_build_object(
      'allowed', false,
      'reason', 'free_used',
      'week_start', v_week,
      'resets_at', v_reset
    );
  end if;

  return jsonb_build_object(
    'allowed', true,
    'reason', 'free',
    'week_start', v_week,
    'resets_at', v_reset
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Grant or extend a paid plan after a verified Stripe event.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_grant_plan(
  p_email_hash text,
  p_plan text,
  p_interval text,
  p_customer text,
  p_subscription text,
  p_status text,
  p_period_end timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_email_hash is null or length(p_email_hash) < 32 then
    raise exception 'email hash is required';
  end if;
  if p_plan is null or p_plan not in ('beginner', 'professional') then
    raise exception 'unsupported plan';
  end if;
  if p_interval is not null and p_interval not in ('month', 'year') then
    raise exception 'unsupported billing interval';
  end if;
  if p_period_end is null then
    raise exception 'current period end is required';
  end if;

  insert into public.humanizer_entitlements
    (email_hash, plan, billing_interval, status, stripe_customer_id,
     stripe_subscription_id, current_period_end, updated_at)
  values
    (p_email_hash, p_plan, p_interval, coalesce(p_status, 'active'), p_customer,
     p_subscription, p_period_end, now())
  on conflict (email_hash) do update
    set plan = excluded.plan,
        billing_interval = excluded.billing_interval,
        status = excluded.status,
        stripe_customer_id = coalesce(excluded.stripe_customer_id, public.humanizer_entitlements.stripe_customer_id),
        stripe_subscription_id = coalesce(excluded.stripe_subscription_id, public.humanizer_entitlements.stripe_subscription_id),
        -- An out-of-order event never shortens access that was already paid for.
        current_period_end = greatest(public.humanizer_entitlements.current_period_end, excluded.current_period_end),
        updated_at = now();
end;
$$;

-- ---------------------------------------------------------------------------
-- Remove paid access immediately. Later events can grant it again.
-- ---------------------------------------------------------------------------
create or replace function public.humanizer_revoke_plan(p_email_hash text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_email_hash is null or length(p_email_hash) < 32 then
    raise exception 'email hash is required';
  end if;

  update public.humanizer_entitlements
     set status = 'canceled',
         current_period_end = now(),
         updated_at = now()
   where email_hash = p_email_hash;
end;
$$;

-- ---------------------------------------------------------------------------
-- Service-role-only RPC grants.
-- ---------------------------------------------------------------------------
revoke all on function public.humanizer_claim_free_week(text, text) from public, anon, authenticated;
revoke all on function public.humanizer_grant_plan(text, text, text, text, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.humanizer_revoke_plan(text) from public, anon, authenticated;

grant execute on function public.humanizer_claim_free_week(text, text) to service_role;
grant execute on function public.humanizer_grant_plan(text, text, text, text, text, text, timestamptz) to service_role;
grant execute on function public.humanizer_revoke_plan(text) to service_role;

commit;

-- Verification, run after applying (read-only):
--
--   select relname, relrowsecurity from pg_class
--    where relname in ('humanizer_free_week_claims', 'humanizer_entitlements');
--
--   select public.humanizer_claim_free_week(repeat('a', 64), repeat('b', 64));
--   -- second call in the same week must return reason 'free_used'.
