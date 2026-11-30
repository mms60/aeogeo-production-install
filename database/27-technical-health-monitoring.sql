-- Recurring technical-health monitoring, additive only.
-- Run after 22-monitoring-scans.sql (scans), 19-platform-workspace.sql (issues)
-- and 26-page-content-hashes.sql (scan_pages conventions).
--
-- The monitoring scan already fetches and parses each page through the audit
-- crawler. This table records the technical facts that crawl can see from the
-- HTML it already has -- title, description, H1, canonical, robots noindex,
-- viewport, language, JSON-LD blocks and types, image alt coverage -- so the
-- next scan can prove a problem was fixed, and a schema type that disappears can
-- be reported as a regression.
--
-- Only facts are stored, never page copy: booleans, counts and JSON-LD @type
-- names. A checker that needs response headers, redirect chains or rendered
-- JavaScript is not represented here and is not claimed.
--
-- `issues.issue_key` carries the technical-health fingerprint
-- (md5('technical_health|'||code||'|'||schema type||'|'||url)) so a problem is
-- opened once, reopened when it returns, and completed only when a later scan
-- fetched the page and no longer finds it.
--
-- Browser roles never read these rows: all access is service-role server code.
begin;

create table if not exists public.scan_health (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references public.scans(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  -- Normalised (no fragment, no trailing slash), matching page-changes.js.
  url text not null,
  title_present boolean not null,
  description_present boolean not null,
  h1_present boolean not null,
  canonical_present boolean not null,
  noindex boolean not null,
  viewport_present boolean not null,
  lang_present boolean not null,
  -- Parseable and unparseable application/ld+json blocks on the page.
  jsonld_blocks integer not null default 0 check (jsonld_blocks >= 0),
  jsonld_invalid integer not null default 0 check (jsonld_invalid >= 0),
  -- JSON-LD @type names found on the page, capped by the writer.
  schema_types text[] not null default '{}',
  images integer not null default 0 check (images >= 0),
  images_missing_alt integer not null default 0 check (images_missing_alt >= 0),
  created_at timestamptz not null default now(),
  unique (scan_id, url)
);

create index if not exists scan_health_scan
  on public.scan_health(scan_id);
create index if not exists scan_health_website_created
  on public.scan_health(website_id, created_at desc);

alter table public.scan_health enable row level security;

revoke all on public.scan_health from public, anon, authenticated;
grant all on public.scan_health to service_role;

commit;
