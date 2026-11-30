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

// Page changes are review work, not defects: an added or updated page is worth a
// look, and a removed page is worth confirming. One stable issue per page and
// change type lets the existing Action Center lifecycle own the follow-up. The
// issue is verified by the next scan: a page that is stable again closes its
// added/updated item, a removed page closes its item when it comes back, and a
// page the crawl never reached stays open rather than claiming a fix.
const MAX_PAGE_CHANGE_ISSUES = 25;
const PAGE_CHANGE_PREFIX = 'page_change:';
const PAGE_CHANGE_KINDS = ['removed', 'updated', 'added'];
const PAGE_CHANGE_REOPENABLE = new Set(['completed', 'resolved']);
const PAGE_CHANGE_COMPLETABLE = new Set(['new', 'in_progress', 'needs_rechecking', 'reopened']);

function fingerprintForPageChange({change, url} = {}) {
  return PAGE_CHANGE_PREFIX + String(change || '') + ':' + crypto
    .createHash('md5')
    .update(normalizeUrl(url))
    .digest('hex');
}

function pageChangeKind(issue) {
  const key = String(issue?.issue_key || '');
  if (key.startsWith(PAGE_CHANGE_PREFIX)) {
    const kind = key.slice(PAGE_CHANGE_PREFIX.length).split(':')[0];
    if (PAGE_CHANGE_KINDS.includes(kind)) return kind;
  }
  // Evidence is the fallback for a row whose key predates the prefix. Require
  // the explicit kind so an audit issue with an unrelated `change` field is not
  // mistaken for page-change work.
  if (issue?.evidence?.kind === 'page_change') {
    const fromEvidence = String(issue.evidence.change || '');
    if (PAGE_CHANGE_KINDS.includes(fromEvidence)) return fromEvidence;
  }
  return '';
}

function isPageChangeIssue(issue) {
  return Boolean(pageChangeKind(issue));
}

function pagePath(value) {
  try {
    const url = new URL(String(value));
    const path = (url.pathname || '/') + (url.search || '');
    return [...wellFormed(path)].slice(0, 120).join('');
  } catch {
    return [...wellFormed(String(value || '/'))].slice(0, 120).join('');
  }
}

function pageChangeCopy(change, url, previousTitle, title) {
  const path = pagePath(url);
  const titles = [
    previousTitle ? 'Previous title: “' + wellFormed(previousTitle) + '”.' : '',
    title ? 'Current title: “' + wellFormed(title) + '”.' : ''
  ].filter(Boolean).join(' ');
  if (change === 'added') {
    return {
      title: 'New page: ' + path,
      explanation: 'This page was not in the previous complete crawl and appeared in the latest scan. ' + titles,
      correction: 'Review the new page’s title, headings and internal links. Add it to navigation or the sitemap if it should be discoverable.'
    };
  }
  if (change === 'removed') {
    return {
      title: 'Page removed: ' + path,
      explanation: 'This page was present in the previous complete crawl and is missing from the latest scan. ' + titles,
      correction: 'Confirm the page was retired intentionally. Restore it or add a redirect if it still has traffic or inbound links.'
    };
  }
  return {
    title: 'Page changed: ' + path,
    explanation: 'The page’s visible title or body text differs from the previous scan. ' + titles,
    correction: 'Review the changed copy and confirm the page still answers the query it targets and its internal links are intact.'
  };
}

function pageChangeIssueRow({websiteId, change, url, title, previousTitle, scanId, previousScanId, nowIso}) {
  const copy = pageChangeCopy(change, url, previousTitle, title);
  return {
    website_id: websiteId,
    issue_key: fingerprintForPageChange({change, url}),
    title: copy.title.slice(0, 300),
    page_url: url,
    severity: 'medium',
    explanation: copy.explanation.trim().slice(0, 2000),
    recommended_correction: copy.correction.slice(0, 2000),
    recommended_tool: 'content_checker',
    evidence: {
      kind: 'page_change',
      change,
      url,
      scanId: scanId || null,
      previousScanId: previousScanId || null,
      previousTitle: previousTitle || null,
      title: title || null,
      affectedPages: [url]
    },
    status: 'new',
    verification: 'unverified',
    date_discovered: nowIso
  };
}

// `plan` is changePlan()'s result for this scan; `current` and `previous` are the
// snapshot rows that produced it. Existing page-change issues are matched by
// their stable key, never by title or row order.
function pageChangePlan({websiteId, plan = {}, current = [], previous = [], issues = [], complete = false, scanId = null, previousScanId = null, nowIso = new Date().toISOString()} = {}) {
  const currentByUrl = new Map();
  for (const page of Array.isArray(current) ? current : []) {
    if (page?.url) currentByUrl.set(normalizeUrl(page.url), page);
  }
  const previousByUrl = new Map();
  for (const page of Array.isArray(previous) ? previous : []) {
    if (page?.url) previousByUrl.set(normalizeUrl(page.url), page);
  }

  const entries = [];
  const seen = new Set();
  for (const change of PAGE_CHANGE_KINDS) {
    for (const value of Array.isArray(plan?.[change]) ? plan[change] : []) {
      const url = normalizeUrl(value);
      const key = fingerprintForPageChange({change, url});
      if (!url || seen.has(key)) continue;
      seen.add(key);
      const currentPage = currentByUrl.get(url);
      const previousPage = previousByUrl.get(url);
      entries.push({
        key,
        change,
        url,
        // A removed page has no current title; a new page has no previous one.
        title: change === 'removed' ? null : (currentPage?.title || null),
        previousTitle: change === 'added' ? null : (previousPage?.title || null)
      });
    }
  }

  const pageIssues = (Array.isArray(issues) ? issues : []).filter(isPageChangeIssue);
  const byKey = new Map();
  for (const issue of pageIssues) if (!byKey.has(issue.issue_key)) byKey.set(issue.issue_key, issue);

  const create = [];
  const created = new Set();
  let truncated = 0;
  for (const entry of entries) {
    if (byKey.has(entry.key) || created.has(entry.key)) continue;
    if (create.length >= MAX_PAGE_CHANGE_ISSUES) {
      truncated += 1;
      continue;
    }
    created.add(entry.key);
    create.push(pageChangeIssueRow({
      websiteId,
      change: entry.change,
      url: entry.url,
      title: entry.title,
      previousTitle: entry.previousTitle,
      scanId,
      previousScanId,
      nowIso
    }));
  }

  const currentKeys = new Set(entries.map(entry => entry.key));
  const reopenIds = [];
  for (const entry of entries) {
    const issue = byKey.get(entry.key);
    if (issue && PAGE_CHANGE_REOPENABLE.has(issue.status)) reopenIds.push(issue.id);
  }

  const scanned = new Set(currentByUrl.keys());
  const removed = new Set((Array.isArray(plan?.removed) ? plan.removed : []).map(normalizeUrl));
  const resolved = [];
  const unverified = [];
  const completeIds = [];
  for (const issue of pageIssues) {
    if (currentKeys.has(issue.issue_key)) continue;
    // Only open work can be completed or counted as awaiting verification.
    if (!PAGE_CHANGE_COMPLETABLE.has(issue.status)) continue;
    const change = pageChangeKind(issue);
    const url = normalizeUrl(issue.evidence?.url || issue.page_url || '');
    if (!url) {
      unverified.push(issue.issue_key);
      continue;
    }
    if (change === 'removed') {
      // A removed page is only proven back when this crawl fetched it.
      if (!scanned.has(url)) {
        unverified.push(issue.issue_key);
        continue;
      }
    } else if (!scanned.has(url) && !(complete && removed.has(url))) {
      // Not fetched, and not a complete-crawl removal: the page may be fine or
      // unreachable for reasons this scan cannot see, so it stays open.
      unverified.push(issue.issue_key);
      continue;
    }
    resolved.push(issue.issue_key);
    completeIds.push(issue.id);
  }

  return {
    create,
    reopenIds: [...new Set(reopenIds)],
    completeIds: [...new Set(completeIds)],
    resolved: resolved.sort(),
    unverified: unverified.sort(),
    changes: entries.length,
    truncated
  };
}

// A completed page-change item reopens as unverified, not failed: the page
// changed again, which is a new event, not proof that a fix was wrong.
function pageChangeReopenPatch(nowIso) {
  return {
    status: 'reopened',
    verification: 'unverified',
    date_completed: null,
    last_verification_at: nowIso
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
  MAX_PAGE_CHANGE_ISSUES,
  PAGE_CHANGE_PREFIX,
  normalizeUrl,
  dedupeSnapshots,
  snapshotFor,
  changePlan,
  changeSummary,
  fingerprintForPageChange,
  pageChangePlan,
  pageChangeReopenPatch
};
