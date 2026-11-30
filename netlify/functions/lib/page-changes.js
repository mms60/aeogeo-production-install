'use strict';
// Page-level content change detection (Priority 2 of the build document).
//
// The monitoring scan already fetches and parses each page through the audit
// crawler. This module turns the HTML it already has into one comparable row per
// page and compares two scans, so "new, updated and removed pages" needs no
// second crawl and stores no customer copy — only a hash of the page's own
// visible text.
//
// Absence is only evidence when the crawl was complete. A page can be missing
// from a run because of the page limit, a deadline, a robots or non-HTML skip,
// or a sitemap that changed: none of those mean the page was removed, so
// additions and removals are only reported when the crawl that lacked the page
// finished with full coverage.

const crypto = require('node:crypto');
const cheerio = require('cheerio');

// One scan must never write an unbounded number of rows (the crawl ceiling is 25).
const MAX_PAGE_ROWS = 400;
const STRIP = 'script,style,noscript,template,svg,iframe,canvas';
// `(scan_id, url)` is a btree unique index, and a btree entry cannot exceed
// about 2704 bytes. A single pathological URL (thousands of query characters)
// would reject the whole scan_pages batch, so such pages are not stored at all.
const MAX_URL_BYTES = 2000;
const MAX_TITLE_CHARS = 300;

function normalizeUrl(value) {
  try {
    const url = new URL(String(value));
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch {
    return String(value || '').replace(/\/$/, '');
  }
}

// Remove unpaired UTF-16 surrogates: HTML parsing can leave them, and JSON and
// PostgreSQL text reject them, which would fail the whole insert.
function wellFormed(value) {
  const chars = [...String(value)];
  return chars.filter(ch => {
    const code = ch.codePointAt(0);
    return code < 0xD800 || code > 0xDFFF;
  }).join('');
}

// One parse per page: title and visible text both come from the same document.
function snapshotFor({html, url} = {}) {
  if (!html || !url) return null;
  const pageUrl = wellFormed(normalizeUrl(url));
  if (!pageUrl || Buffer.byteLength(pageUrl, 'utf8') > MAX_URL_BYTES) return null;
  const $ = cheerio.load(String(html));
  $(STRIP).remove();
  const body = $('body').length ? $('body') : $('html');
  const text = body.text().replace(/\s+/g, ' ').trim();
  // Cap by code points, never by UTF-16 units: slicing an emoji in half leaves a
  // lone surrogate that cannot be stored.
  const title = [...wellFormed(($('title').first().text() || '').replace(/\s+/g, ' ').trim())]
    .slice(0, MAX_TITLE_CHARS).join('');
  const hash = crypto.createHash('md5').update(title + '\n' + text).digest('hex');
  return {
    url: pageUrl,
    content_hash: hash,
    title: title || null,
    word_count: text ? text.split(' ').filter(Boolean).length : 0
  };
}

// One page per URL. A redirect can fire onPageHtml twice for the same final URL,
// and `scan_pages` is unique on (scan_id, url): inserting both would fail the
// whole batch and lose every page change for the scan. The last snapshot wins,
// which is the final document for that URL.
function dedupeSnapshots(list = []) {
  const byUrl = new Map();
  for (const page of Array.isArray(list) ? list : []) {
    if (!page?.url) continue;
    byUrl.set(normalizeUrl(page.url), page);
  }
  return [...byUrl.values()];
}

// `complete` describes the scan that produced `current`; `previousComplete`
// describes the scan that produced `previous`. A missing flag means "unknown
// coverage", which is treated as incomplete for additions and removals.
//
// `skipped` and `previousSkipped` are the URLs the crawler deliberately did not
// read (robots, oversized, non-HTML, redirect out of scope). Those are known
// pages, not missing ones, so a skip never becomes a removal, and a page that
// was skipped last time is not "new" merely because it is readable now.
function changePlan({current = [], previous = [], complete = false, previousComplete = false, skipped = [], previousSkipped = []} = {}) {
  const skippedNow = new Set((Array.isArray(skipped) ? skipped : []).map(normalizeUrl).filter(Boolean));
  const skippedBefore = new Set((Array.isArray(previousSkipped) ? previousSkipped : []).map(normalizeUrl).filter(Boolean));
  const now = new Map();
  for (const page of Array.isArray(current) ? current : []) {
    if (page?.url) now.set(normalizeUrl(page.url), page);
  }
  const before = new Map();
  for (const page of Array.isArray(previous) ? previous : []) {
    if (page?.url) before.set(normalizeUrl(page.url), page);
  }

  const added = [];
  const updated = [];
  let unchanged = 0;
  for (const [url, page] of now) {
    const old = before.get(url);
    if (!old) {
      // Without a complete previous crawl the page may simply not have been
      // reached last time, and a page that was skipped is known to have existed.
      if (previousComplete && !skippedBefore.has(url)) added.push(url);
      continue;
    }
    if (old.content_hash !== page.content_hash) updated.push(url);
    else unchanged += 1;
  }

  const removed = [];
  if (complete) {
    for (const url of before.keys()) {
      if (!now.has(url) && !skippedNow.has(url)) removed.push(url);
    }
  }

  return {
    added: added.sort(),
    updated: updated.sort(),
    removed: removed.sort(),
    unchanged,
    complete: Boolean(complete),
    previousComplete: Boolean(previousComplete)
  };
}

// The dashboard and monthly summary read the counts the runner already logged
// as a `scan_page_changes` activity row, not a new table or a second diff. Only
// the latest completed scan's own event is shown: an older comparison must not
// be presented as the current state, and a latest scan that never ran the pass
// reads as "not compared" rather than as zero changes.
function changeSummary({ scan = null, event = null } = {}) {
  const payload = event && event.payload && typeof event.payload === 'object' ? event.payload : null;
  if (!scan || !payload || String(payload.scanId || '') !== String(scan.id || '')) {
    return {
      status: 'unknown',
      label: 'No page comparison in the latest scan',
      scannedAt: null,
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: 0,
      complete: false
    };
  }
  const count = value => Math.max(0, Math.floor(Number(value) || 0));
  const added = count(payload.added);
  const updated = count(payload.updated);
  const removed = count(payload.removed);
  const unchanged = count(payload.unchanged);
  const changed = added + updated + removed;
  return {
    status: changed > 0 ? 'changed' : 'unchanged',
    label: changed > 0
      ? added + ' added, ' + updated + ' updated, ' + removed + ' removed'
      : 'No page changes in the latest scan',
    scannedAt: scan.finished_at || event.created_at || null,
    added,
    updated,
    removed,
    unchanged,
    complete: payload.complete !== false
  };
}

module.exports = {
  MAX_PAGE_ROWS,
  MAX_URL_BYTES,
  normalizeUrl,
  dedupeSnapshots,
  snapshotFor,
  changePlan,
  changeSummary
};
