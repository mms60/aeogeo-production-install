-- Google Search Console and Google Analytics 4 connections, additive only.
-- Run after 29-import-source.sql.
--
-- Migration 28 deliberately left these integrations out because they need OAuth
-- credentials. This migration adds the storage only; the endpoints stay dormant
-- until GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, SEARCH_TOKEN_SECRET
-- and GOOGLE_OAUTH_STATE_SECRET are set on the site.
--
-- Security shape matches the rest of the workspace: the browser has no table
-- privileges, every row is reached through a Netlify function that authenticates
-- the account first, and the service role is the only writer. Refresh tokens are
-- stored AES-256-GCM sealed (search-performance.js); the plaintext token never
-- reaches Postgres, a log or a response body.
--
-- Rollback: drop table public.search_performance_snapshots; drop table public.search_connections;
begin;

-- ---------------------------------------------------------------------------
-- 1. Connections
-- ---------------------------------------------------------------------------
-- One connection per website and provider. `property` is the exact Search Console
-- siteUrl (sc-domain: or https://…) or GA4 property (properties/123…). The token
-- columns hold sealed values, never plaintext.
create table if not exists public.search_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  provider text not null check (provider in ('gsc', 'ga4')),
  property text not null default '',
  property_name text,
  property_options jsonb,
  scopes text[] not null default '{}',
  refresh_token_cipher text,
  access_token_cipher text,
  access_token_expires_at timestamptz,
  token_scope text,
  status text not null default 'pending_property'
    check (status in ('pending_property', 'connected', 'needs_reauth', 'revoked')),
  last_error text,
  last_synced_at timestamptz,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (website_id, provider)
);

create index if not exists search_connections_website
  on public.search_connections(website_id);

-- ---------------------------------------------------------------------------
-- 2. Snapshots
-- ---------------------------------------------------------------------------
-- One row per website, provider and completed window. The comparison windows and
-- the computed page rows are stored so the workspace can render a saved report
-- without calling Google again. `rows` keeps the disclaimer with the numbers, so
-- a later surface cannot quote the figures without it.
create table if not exists public.search_performance_snapshots (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  connection_id uuid references public.search_connections(id) on delete set null,
  provider text not null check (provider in ('gsc', 'ga4')),
  property text not null,
  window_start date not null,
  window_end date not null,
  compared_start date not null,
  compared_end date not null,
  rows jsonb not null default '{}'::jsonb,
  totals jsonb not null default '{}'::jsonb,
  fetched_at timestamptz not null default now(),
  unique (website_id, provider, window_end)
);

create index if not exists search_performance_snapshots_website
  on public.search_performance_snapshots(website_id, provider, fetched_at desc);

-- ---------------------------------------------------------------------------
-- 3. Access
-- ---------------------------------------------------------------------------
-- No RLS policy is granted to anon or authenticated on purpose: the same pattern
-- as issues and scans. Reads and writes go through the authenticated function,
-- which scopes every query by the website owner.
alter table public.search_connections enable row level security;
alter table public.search_performance_snapshots enable row level security;

revoke all on public.search_connections from public, anon, authenticated;
revoke all on public.search_performance_snapshots from public, anon, authenticated;

grant all on public.search_connections to service_role;
grant all on public.search_performance_snapshots to service_role;

commit;
