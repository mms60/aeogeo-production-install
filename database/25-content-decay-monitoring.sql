-- Recurring content-decay monitoring, additive only.
-- Run after 22-monitoring-scans.sql (scans) and 19-platform-workspace.sql (issues).
--
-- A monitoring scan already fetches every page through the audit crawler. The
-- same HTML is passed through the Content Decay rule engine, so these rows cost
-- no extra request and do not consume extra page allowance. They record what the
-- rules found on each page so a later scan can prove a problem was fixed.
--
-- `issues.issue_key` gives scan-discovered issues a stable identity
-- (the decay fingerprint) so the same problem is not opened twice and can be
-- completed when a later scan no longer finds it. Audit-imported issues leave it
-- null, which the partial unique index allows any number of times.
--
-- Browser roles never read these rows: all access is service-role server code.
begin;

alter table public.issues add column if not exists issue_key text;

create unique index if not exists issues_website_issue_key
  on public.issues(website_id, issue_key)
  where issue_key is not null;

create table if not exists public.scan_decay (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references public.scans(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  url text not null,
  -- md5('content_decay|'||code||'|'||url without trailing slash), computed in
  -- netlify/functions/lib/decay-monitor.js. Wording changes do not move it.
  fingerprint text not null,
  code text not null,
  severity text not null check (severity in ('critical','high','medium','low')),
  -- stale: critical/high, decayed: medium, watch: low review notes.
  band text not null check (band in ('stale','decayed','watch')),
  title text not null,
  detail text not null default '',
  evidence text,
  recommendation text not null default '',
  page_score integer check (page_score between 0 and 100),
  -- Days since the page's own declared update date. Null when it declares none.
  age_days integer check (age_days >= 0),
  created_at timestamptz not null default now(),
  unique (scan_id, fingerprint)
);

create index if not exists scan_decay_scan
  on public.scan_decay(scan_id);
create index if not exists scan_decay_website_created
  on public.scan_decay(website_id, created_at desc);
create index if not exists scan_decay_website_band
  on public.scan_decay(website_id, band);

alter table public.scan_decay enable row level security;

revoke all on public.scan_decay from public, anon, authenticated;
grant all on public.scan_decay to service_role;

commit;
