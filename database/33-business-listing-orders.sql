-- Business Listing Builder orders.
-- Additive only. Run after 32-humanizer-subscriptions.sql.
--
-- The browser never reads this table. Netlify functions use the service-role
-- key to create and verify an order, and Stripe remains the payment source of
-- truth. No anon/authenticated policy is intentionally present.

begin;

create table if not exists public.business_listing_orders (
  id uuid primary key default gen_random_uuid(),
  buyer_email text not null,
  tier text not null check (tier in ('beginner', 'mid', 'pro')),
  amount integer not null check (amount > 0),
  currency text not null default 'usd' check (currency = 'usd'),
  locations jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'paid', 'refunded', 'cancelled')),
  checkout_session_id text unique,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint business_listing_orders_locations_array check (jsonb_typeof(locations) = 'array'),
  constraint business_listing_orders_locations_count check (jsonb_array_length(locations) between 1 and 25)
);

create index if not exists business_listing_orders_status_created
  on public.business_listing_orders (status, created_at desc);
create index if not exists business_listing_orders_session
  on public.business_listing_orders (checkout_session_id);

alter table public.business_listing_orders enable row level security;
revoke all on public.business_listing_orders from public, anon, authenticated;
grant all on public.business_listing_orders to service_role;

comment on table public.business_listing_orders is
  'Private orders for the Business Listing Builder. Service-role access only; payment is verified against Stripe before the packet is released.';

commit;
