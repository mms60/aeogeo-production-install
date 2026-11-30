'use strict';
// Pure monthly summary builder. It reads the scan comparisons the runner already
// writes and answers the five monthly questions in the build document. Keeping
// the wording and aggregation here makes the report testable without a database
// or an email channel.

const MONTHLY_QUESTIONS = Object.freeze([
  {key: 'what_changed', question: 'What changed this month?'},
  {key: 'what_improved', question: 'What improved?'},
  {key: 'still_open', question: 'What is still open?'},
  {key: 'needs_attention', question: 'What needs attention now?'},
  {key: 'next_steps', question: 'What should we do next?'}
]);

const {summary: decaySummary} = require('./decay-monitor');
const {technicalHealth} = require('./technical-health');

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

// The report covers the previous UTC calendar month. period_end is inclusive so
// the stored row reads as a normal month range; endExclusive bounds the query.
function monthRange(now = new Date()) {
  const endExclusive = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const start = new Date(Date.UTC(endExclusive.getUTCFullYear(), endExclusive.getUTCMonth() - 1, 1));
  const lastDay = new Date(endExclusive.getTime() - DAY_MS);
  return {
    start: isoDate(start),
    end: isoDate(lastDay),
    startIso: start.toISOString(),
    endExclusiveIso: endExclusive.toISOString()
  };
}

function uniqueList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(item => String(item || '')).filter(Boolean))];
}

function plural(count, singular, pluralWord) {
  return count + ' ' + (count === 1 ? singular : (pluralWord || singular + 's'));
}

// A fingerprint's latest state wins. A finding resolved in the first scan and
// recurring in the second is open at the end of the month, which is what the
// customer needs to see.
function summarizeComparisons(comparisons = []) {
  const state = new Map();
  for (const comparison of Array.isArray(comparisons) ? comparisons : []) {
    for (const fingerprint of uniqueList(comparison?.newly_detected)) state.set(fingerprint, 'new');
    for (const fingerprint of uniqueList(comparison?.recurring)) state.set(fingerprint, 'recurring');
    for (const fingerprint of uniqueList(comparison?.resolved)) state.set(fingerprint, 'resolved');
  }
  const entries = [...state.entries()].map(([fingerprint, status]) => ({fingerprint, status}));
  const newlyDetected = entries.filter(entry => entry.status === 'new');
  const resolved = entries.filter(entry => entry.status === 'resolved');
  const recurring = entries.filter(entry => entry.status === 'recurring');
  const open = entries.filter(entry => entry.status === 'new' || entry.status === 'recurring');
  return {
    changed: entries.length,
    newlyDetected,
    resolved,
    recurring,
    open
  };
}

function payloadMap(results = [], scanOrder = new Map()) {
  const map = new Map();
  for (const row of Array.isArray(results) ? results : []) {
    const fingerprint = String(row?.fingerprint || '');
    if (!fingerprint) continue;
    const rank = scanOrder.has(String(row.scan_id)) ? scanOrder.get(String(row.scan_id)) : -1;
    const previous = map.get(fingerprint);
    if (previous && previous.rank > rank) continue;
    map.set(fingerprint, {rank, payload: row.payload && typeof row.payload === 'object' ? row.payload : {}});
  }
  return new Map([...map.entries()].map(([fingerprint, entry]) => [fingerprint, entry.payload]));
}

function labelFor(fingerprint, payloads) {
  const payload = payloads.get(fingerprint) || {};
  const title = String(payload.title || '').replace(/[\r\n]+/g, ' ').trim();
  return title.length > 90 ? title.slice(0, 87) + '...' : (title || fingerprint.slice(0, 8));
}

function namesFor(entries, payloads, limit = 3) {
  const shown = entries.slice(0, limit).map(entry => '"' + labelFor(entry.fingerprint, payloads) + '"');
  const remaining = entries.length - shown.length;
  if (!shown.length) return '';
  if (remaining > 0) return shown.join(', ') + ' and ' + remaining + ' more';
  if (shown.length === 1) return shown[0];
  return shown.slice(0, -1).join(', ') + ' and ' + shown[shown.length - 1];
}

function bySeverity(entries, payloads) {
  const rank = {critical: 0, high: 1, medium: 2, low: 3};
  return [...entries].sort((left, right) => {
    const a = rank[String(payloads.get(left.fingerprint)?.severity || '').toLowerCase()] ?? 4;
    const b = rank[String(payloads.get(right.fingerprint)?.severity || '').toLowerCase()] ?? 4;
    return a - b;
  });
}

function buildMonthlySummary({
  website = null,
  scans = [],
  comparisons = [],
  results = [],
  decay = [],
  health = [],
  changes = null,
  periodStart = null,
  periodEnd = null
} = {}) {
  const usableScans = Array.isArray(scans) ? scans.filter(scan => scan && scan.id) : [];
  const scanOrder = new Map(usableScans.map((scan, index) => [String(scan.id), index]));
  const usableComparisons = (Array.isArray(comparisons) ? comparisons : [])
    .filter(comparison => comparison && comparison.scan_id)
    .filter(comparison => !scanOrder.size || scanOrder.has(String(comparison.scan_id)))
    .sort((left, right) => (scanOrder.get(String(left.scan_id)) ?? 0) - (scanOrder.get(String(right.scan_id)) ?? 0));

  const payloads = payloadMap(results, scanOrder);
  const totals = summarizeComparisons(usableComparisons);
  const highPriority = bySeverity(totals.open.filter(entry => {
    const severity = String(payloads.get(entry.fingerprint)?.severity || '').toLowerCase();
    return severity === 'critical' || severity === 'high';
  }), payloads);
  const nextTargets = bySeverity(highPriority.length ? highPriority : totals.open, payloads);
  // Decay counts come from the period's latest scan, not a sum over scans: the
  // same page flagged twice in a month is one current finding, not two.
  const latestScanId = usableScans.length ? String(usableScans[usableScans.length - 1].id) : null;
  const decayCounts = decaySummary((Array.isArray(decay) ? decay : [])
    .filter(row => row && String(row.scan_id || '') === latestScanId));
  // Technical health is also the latest scan's state, not a sum over the month.
  const healthState = technicalHealth({
    scan: usableScans[usableScans.length - 1] || null,
    rows: (Array.isArray(health) ? health : [])
      .filter(row => row && String(row.scan_id || '') === latestScanId)
  });
  const healthCounts = {
    issues: healthState.issues,
    pages: healthState.pages,
    pagesAffected: healthState.pagesAffected,
    high: healthState.high,
    review: healthState.review,
    byCode: healthState.byCode
  };

  const changedAnswer = usableScans.length === 0
    ? 'No completed monitoring scan covered this period, so there is no comparison to report.'
    : usableComparisons.length === 0
      ? 'No comparison row was recorded for the ' + plural(usableScans.length, 'completed scan') + '.'
      : totals.changed === 0
        ? plural(usableScans.length, 'completed scan') + ' found no difference from the previous scan.'
        : plural(usableScans.length, 'completed scan') + ' compared ' + plural(totals.changed, 'finding') + ': '
          + totals.newlyDetected.length + ' new, ' + totals.resolved.length + ' resolved and ' + totals.open.length + ' still open.';

  const decayClause = decayCounts.findings === 0
    ? ' The latest scan in this period recorded no content decay findings.'
    : ' Content decay screening flagged ' + plural(decayCounts.findings, 'finding') + ' on '
      + plural(decayCounts.pagesAffected, 'page') + ' (' + plural(decayCounts.stale, 'stale finding')
      + ', ' + plural(decayCounts.decayed, 'decaying finding') + ' and '
      + plural(decayCounts.watch, 'review note') + ').';
  const changeCounts = changes && changes.status && changes.status !== 'unknown'
    ? {
        status: changes.status,
        added: changes.added || 0,
        updated: changes.updated || 0,
        removed: changes.removed || 0,
        unchanged: changes.unchanged || 0
      }
    : {status: 'unknown', added: 0, updated: 0, removed: 0, unchanged: 0};
  const changedPages = changeCounts.added + changeCounts.updated + changeCounts.removed;
  const changeClause = usableScans.length === 0 || changeCounts.status === 'unknown'
    ? ''
    : changedPages === 0
      ? ' The latest page comparison found no added, updated or removed pages.'
      : ' The latest page comparison found ' + plural(changeCounts.added, 'added page')
        + ', ' + plural(changeCounts.updated, 'updated page') + ' and '
        + plural(changeCounts.removed, 'removed page') + '.';

  const healthClause = usableScans.length === 0
    ? ''
    : healthCounts.issues === 0
      ? ' The latest scan found no technical health issues.'
      : ' Technical health checks flagged ' + plural(healthCounts.issues, 'issue') + ' on '
        + plural(healthCounts.pagesAffected, 'page') + '.';
  const changedWithDecay = usableScans.length === 0 ? changedAnswer : changedAnswer + decayClause + healthClause + changeClause;

  const improvedAnswer = totals.resolved.length === 0
    ? 'No findings were resolved in this period.'
    : 'Resolved ' + plural(totals.resolved.length, 'finding') + ': ' + namesFor(totals.resolved, payloads) + '.';

  const openAnswer = totals.open.length === 0
    ? 'No compared finding remains open.'
    : plural(totals.open.length, 'finding') + ' remain open: ' + namesFor(totals.open, payloads) + '.';

  const attentionAnswer = highPriority.length > 0
    ? plural(highPriority.length, 'high-priority finding') + ' need attention first: ' + namesFor(highPriority, payloads) + '.'
    : totals.open.length > 0
      ? plural(totals.open.length, 'open finding') + ' need review; none is marked high priority.'
      : 'No open finding needs attention from this period.';

  const nextAnswer = usableScans.length === 0
    ? 'Run the next scheduled monitoring scan so the following summary has a comparison.'
    : nextTargets.length > 0
      ? 'Fix ' + namesFor(nextTargets, payloads) + ' first, then run the next scan to confirm the change.'
      : 'Keep the current changes in place and review the next scheduled scan.';

  const answers = MONTHLY_QUESTIONS.map(({key, question}) => {
    const text = {
      what_changed: changedWithDecay,
      what_improved: improvedAnswer,
      still_open: openAnswer,
      needs_attention: attentionAnswer,
      next_steps: nextAnswer
    }[key];
    const count = {
      what_changed: totals.changed,
      what_improved: totals.resolved.length,
      still_open: totals.open.length,
      needs_attention: highPriority.length,
      next_steps: nextTargets.length
    }[key];
    return {key, question, answer: text, count};
  });

  return {
    websiteId: website?.id || null,
    periodStart,
    periodEnd,
    scanCount: usableScans.length,
    counts: {
      changed: totals.changed,
      new: totals.newlyDetected.length,
      resolved: totals.resolved.length,
      recurring: totals.recurring.length,
      open: totals.open.length,
      highPriority: highPriority.length,
      decay: decayCounts,
      health: healthCounts,
      changes: changeCounts
    },
    answers
  };
}

module.exports = {
  MONTHLY_QUESTIONS,
  monthRange,
  summarizeComparisons,
  buildMonthlySummary
};
