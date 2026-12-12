'use strict';
// Recurring content-decay monitoring (Section 5 of the build document).
//
// The rules are not reimplemented here: ./content-decay-analysis owns them and
// already guarantees that age alone never counts as decay. This module only
// turns those findings into what the monitoring scan persists, and into the
// workspace issue changes that follow from comparing two scans.
//
// Why this shape:
//   - One row per (scan, page, rule) keeps the evidence a later scan needs to
//     prove the problem was fixed, without storing page copy.
//   - A fingerprint of code + URL, not wording, keeps a finding's identity when
//     an error message is reworded between releases.
//   - Low-severity review notes are recorded but never opened as issues, so a
//     monitoring pass cannot bury real work under incidental notes.

const crypto = require('node:crypto');
const {analyseScan} = require('./content-decay-analysis');

const DAY_MS = 24 * 60 * 60 * 1000;
// A single scan must never write an unbounded number of rows.
const MAX_DECAY_ROWS = 400;
const ISSUE_SEVERITIES = new Set(['critical', 'high', 'medium']);
// Degraded-but-open: a decay that appeared and came back is reopened, and a
// decay that is gone means the customer fixed it.
const REOPENABLE = new Set(['completed', 'resolved']);
const COMPLETABLE = new Set(['new', 'in_progress', 'needs_rechecking', 'reopened']);

function normalizeUrl(value) {
  try {
    const url = new URL(String(value));
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch {
    return String(value || '').replace(/\/$/, '');
  }
}

// Must match the expression documented in database/25-content-decay-monitoring.sql.
function fingerprintForDecay({code, url} = {}) {
  return crypto
    .createHash('md5')
    .update('content_decay|' + String(code || '') + '|' + normalizeUrl(url))
    .digest('hex');
}

function bandFor(severity) {
  if (severity === 'critical' || severity === 'high') return 'stale';
  if (severity === 'medium') return 'decayed';
  return 'watch';
}

function ageDays(declaredModifiedAt, today) {
  if (!declaredModifiedAt) return null;
  const when = Date.parse(declaredModifiedAt);
  const now = today instanceof Date ? today.getTime() : Date.parse(today);
  if (!Number.isFinite(when) || !Number.isFinite(now)) return null;
  return Math.max(0, Math.floor((now - when) / DAY_MS));
}

// analyseScan() -> rows for public.scan_decay. `pages` are the decay page objects
// produced by content-decay-crawler's analysePage, so the engine sees exactly the
// signals it expects.
function decayPayload({scanId, websiteId, pages = [], today = new Date()} = {}) {
  const pageList = (Array.isArray(pages) ? pages : []).filter(Boolean);
  const analysis = analyseScan({pages: pageList, today});
  const scores = new Map(analysis.pages.map(page => [normalizeUrl(page.url), page]));
  const declared = new Map(pageList.map(page => [normalizeUrl(page.url), page.declaredModifiedAt || null]));

  const rows = [];
  const seen = new Set();
  for (const finding of analysis.findings) {
    // Engine findings name the page `pageUrl`; the fingerprint must use it, not
    // an undefined `url`, or every page would collapse onto one identity.
    const fingerprint = fingerprintForDecay({code: finding.code, url: finding.pageUrl});
    if (seen.has(fingerprint)) continue; // same page and rule twice cannot happen, but never write it twice
    seen.add(fingerprint);
    if (!finding.pageUrl) continue;
    const page = scores.get(normalizeUrl(finding.pageUrl));
    rows.push({
      scan_id: scanId,
      website_id: websiteId,
      url: finding.pageUrl,
      fingerprint,
      code: finding.code,
      severity: finding.severity,
      band: bandFor(finding.severity),
      title: String(finding.title || 'Content decay finding').slice(0, 300),
      detail: String(finding.detail || '').slice(0, 2000),
      evidence: finding.evidence ? String(finding.evidence).slice(0, 1000) : null,
      recommendation: String(finding.recommendation || '').slice(0, 2000),
      page_score: page ? page.pageScore : null,
      age_days: ageDays(declared.get(normalizeUrl(finding.pageUrl)), today)
    });
    if (rows.length >= MAX_DECAY_ROWS) break;
  }
  return {analysis, rows};
}

function issueRow({websiteId, row, nowIso}) {
  return {
    website_id: websiteId,
    issue_key: row.fingerprint,
    title: row.title,
    page_url: row.url,
    severity: row.severity,
    explanation: row.detail || '',
    recommended_correction: row.recommendation || '',
    recommended_tool: 'content_decay',
    evidence: {
      code: row.code,
      url: row.url,
      detail: row.detail || null,
      evidence: row.evidence || null,
      pageScore: row.page_score,
      scanId: row.scan_id
    },
    status: 'new',
    verification: 'unverified',
    date_discovered: nowIso
  };
}

// Decide what a scan should do to the workspace, given the decay rows it just
// recorded and the pages this scan actually fetched.
//
// Completion is driven by the open decay issues themselves, not by the previous
// scan's rows: a previous scan may never have crawled an issue's page, so its
// absence there proves nothing. An issue only completes when this crawl fetched
// its page and the rule no longer fires; a page missing for reasons that say
// nothing about its content (the page-limit cutoff, a crawl deadline, a robots or
// non-HTML skip, the URL dropping out of the sitemap) leaves the issue untouched
// and counted unverified. Truncation therefore costs coverage, not correctness.
function issuePlan({websiteId, rows = [], issues = [], scannedUrls = [], nowIso} = {}) {
  // Only actionable findings keep an issue open. A rule downgraded to a review
  // note is still recorded in scan_decay, but its issue was opened when it was
  // work: leaving it open forever is worse than completing it with no new issue.
  const current = new Set((rows || [])
    .filter(row => ISSUE_SEVERITIES.has(row.severity))
    .map(row => row.fingerprint).filter(Boolean));
  const scanned = new Set((scannedUrls || []).map(normalizeUrl).filter(Boolean));
  const openDecay = (Array.isArray(issues) ? issues : [])
    .filter(issue => issue?.issue_key && issue.recommended_tool === 'content_decay');
  const byKey = new Map();
  for (const issue of openDecay) if (!byKey.has(issue.issue_key)) byKey.set(issue.issue_key, issue);

  const create = [];
  const created = new Set();
  for (const row of rows) {
    if (!ISSUE_SEVERITIES.has(row.severity)) continue; // review note, not work
    if (byKey.has(row.fingerprint) || created.has(row.fingerprint)) continue;
    created.add(row.fingerprint);
    create.push(issueRow({websiteId, row, nowIso}));
  }

  const reopenIds = [];
  for (const fingerprint of current) {
    const issue = byKey.get(fingerprint);
    if (issue && REOPENABLE.has(issue.status)) reopenIds.push(issue.id);
  }

  const resolved = [];
  const unverified = [];
  const completeIds = [];
  for (const [key, issue] of byKey) {
    if (current.has(key)) continue;
    // Not fetched this scan: the page may be fine, broken, or gone. None of those
    // is proof, so the issue keeps its current state.
    if (!issue.page_url || !scanned.has(normalizeUrl(issue.page_url))) {
      unverified.push(key);
      continue;
    }
    resolved.push(key);
    if (COMPLETABLE.has(issue.status)) completeIds.push(issue.id);
  }

  return {
    create,
    reopenIds: [...new Set(reopenIds)],
    completeIds: [...new Set(completeIds)],
    resolved: resolved.sort(),
    unverified: unverified.sort(),
    recurring: [...current].filter(fingerprint => byKey.has(fingerprint)).sort()
  };
}

// The scan itself is the verification: the page was fetched again and the rule
// no longer fires, so the correction is confirmed, not merely claimed.
function completedPatch(nowIso) {
  return {
    status: 'completed',
    verification: 'verified',
    date_completed: nowIso,
    last_verification_at: nowIso
  };
}

// Counts for the activity log and the scan response.
function summary(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const bands = {stale: 0, decayed: 0, watch: 0};
  for (const row of list) bands[row.band || bandFor(row.severity)] += 1;
  return {
    findings: list.length,
    pagesAffected: new Set(list.map(row => normalizeUrl(row.url))).size,
    stale: bands.stale,
    decayed: bands.decayed,
    watch: bands.watch
  };
}

// What the dashboard shows for one website: the state recorded by its latest
// completed monitoring scan. An empty row set is a real answer (the scan ran and
// found nothing), so it must not read the same as "never scanned".
function contentFreshness({scan = null, rows = []} = {}) {
  if (!scan) {
    return {
      status: 'unknown',
      label: 'No monitoring scan yet',
      scannedAt: null,
      findings: 0,
      pagesAffected: 0,
      stale: 0,
      decayed: 0,
      watch: 0
    };
  }
  const counts = summary(rows);
  const attention = counts.stale + counts.decayed;
  return {
    status: attention > 0 ? 'attention' : 'fresh',
    label: attention > 0
      ? attention + ' content decay ' + (attention === 1 ? 'finding needs' : 'findings need') + ' attention'
      : 'No content decay in the latest scan',
    scannedAt: scan.finished_at || scan.created_at || null,
    ...counts
  };
}


module.exports = {
  DAY_MS,
  MAX_DECAY_ROWS,
  ISSUE_SEVERITIES,
  normalizeUrl,
  fingerprintForDecay,
  bandFor,
  ageDays,
  decayPayload,
  contentFreshness,
  issueRow,
  issuePlan,
  completedPatch,
  summary
};
