-- Page-level content change detection for recurring monitoring, additive only.
-- Run after 22-monitoring-scans.sql (scans) and 19-platform-workspace.sql (websites).
--
-- A monitoring scan already fetches and parses the HTML of every page it
-- analyses. Storing one hash of the page's own visible text beside that fetch
-- lets the next scan say what was added, rewritten or removed, without a second
-- crawl and without storing customer copy.
--
-- Absence is only evidence when the crawl was complete. `scans.crawl_complete`
-- records whether the crawl stopped early — the page limit, the seen-URL limit or
-- the deadline left discovered pages unread. It deliberately ignores robots,
-- oversized, non-HTML and out-of-scope redirect skips: those are known URLs the
-- crawler chose not to read, and most real sites have a few, so treating a skip
-- as an incomplete crawl would turn the whole feature off.
--
-- Those skipped URLs are recorded in `scans.skipped_urls` instead, and the diff
-- excludes them from both sides: a page skipped now is not removed, and a page
-- skipped in the previous crawl is not newly added.
begin;

alter table public.scans add column if not exists crawl_complete boolean;
alter table public.scans add column if not exists skipped_urls text[];

create table if not exists public.scan_pages (
  id uuid primary key default gen_random_uuid(),
  scan_id uuid not null references public.scans(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  -- Normalised (no fragment, no trailing slash), matching
  -- netlify/functions/lib/page-changes.js.
  url text not null,
  -- md5(title + '\n' + visible body text) of the fetched HTML.
  content_hash text not null,
  title text,
  word_count integer check (word_count >= 0),
  created_at timestamptz not null default now(),
  unique (scan_id, url)
);

create index if not exists scan_pages_scan
  on public.scan_pages(scan_id);
create index if not exists scan_pages_website_created
  on public.scan_pages(website_id, created_at desc);

alter table public.scan_pages enable row level security;

revoke all on public.scan_pages from public, anon, authenticated;
grant all on public.scan_pages to service_role;

commit;
