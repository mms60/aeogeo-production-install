'use strict';

// Offline tests for the recurring decay monitoring layer. No crawler and no
// database: the pages are plain signal objects, exactly what the decay crawler
// produces, so the rules themselves stay covered by content-decay-analysis.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_DECAY_ROWS,
  fingerprintForDecay,
  bandFor,
  ageDays,
  decayPayload,
  issuePlan,
  completedPatch,
  summary,
  contentFreshness
} = require('../netlify/functions/lib/decay-monitor');

const TODAY = new Date('2026-11-20T00:00:00Z');
const scanId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const websiteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const issueId = '99999999-9999-4999-8999-999999999999';

const base = {
  url: 'https://example.com/service',
  title: 'Commercial cleaning in McKinney',
  wordCount: 900,
  declaredModifiedAt: '2026-10-01T00:00:00.000Z',
  declaredPublishedAt: '2024-01-01T00:00:00.000Z',
  signals: {
    jsonLdTypes: ['Article'],
    h1Count: 1,
    headingLevels: [1, 2, 3],
    hasAuthor: true,
    hasFaq: true,
    hasStatistics: false,
    hasUpdatedLabel: true,
    noindex: false,
    copyrightYear: 2026,
    outdatedYearMentions: [],
    unsourcedStatistics: 0,
    unsourcedStatisticSamples: [],
    internalLinks: [],
    externalLinks: 2
  }
};

function page(overrides = {}) {
  const {signals = {}, ...rest} = overrides;
  return {...base, ...rest, signals: {...base.signals, ...signals}};
}

function payload(pages) {
  return decayPayload({scanId, websiteId, pages, today: TODAY});
}

test('a current page records nothing', () => {
  const {rows, analysis} = payload([page()]);
  assert.equal(rows.length, 0);
  assert.equal(analysis.overallScore, 100);
});

test('findings become rows with a stable fingerprint and a severity band', () => {
  const {rows} = payload([page({
    signals: {h1Count: 0, copyrightYear: 2023}
  })]);
  const byCode = new Map(rows.map(row => [row.code, row]));

  const heading = byCode.get('structure_missing_h1');
  assert.equal(heading.severity, 'high');
  assert.equal(heading.band, 'stale');
  assert.equal(heading.page_score, 81, 'high (12) and medium (7) both cost points');
  assert.equal(heading.age_days, 50, '50 days since the declared update');
  assert.equal(heading.url, base.url);
  assert.equal(heading.scan_id, scanId);
  assert.equal(heading.website_id, websiteId);
  assert.equal(heading.fingerprint, fingerprintForDecay({code: 'structure_missing_h1', url: base.url}));

  const copyright = byCode.get('outdated_data_copyright_year');
  assert.equal(copyright.severity, 'medium');
  assert.equal(copyright.band, 'decayed');
  assert.match(copyright.evidence, /2023/);
});

test('a review note is recorded but never categorised as decay', () => {
  const {rows} = payload([page({declaredModifiedAt: '2021-01-01T00:00:00.000Z'})]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, 'freshness_declared_stale');
  assert.equal(rows[0].severity, 'low');
  assert.equal(rows[0].band, 'watch');
  assert.equal(rows[0].page_score, 100, 'age alone cannot lower the score');
});

test('the fingerprint follows the rule and the page, not the wording', () => {
  const url = 'https://example.com/service/';
  assert.equal(
    fingerprintForDecay({code: 'outdated_data_copyright_year', url}),
    fingerprintForDecay({code: 'outdated_data_copyright_year', url: 'https://example.com/service'})
  );
  assert.notEqual(
    fingerprintForDecay({code: 'outdated_data_copyright_year', url}),
    fingerprintForDecay({code: 'structure_missing_h1', url})
  );
  assert.equal(bandFor('critical'), 'stale');
  assert.equal(bandFor('medium'), 'decayed');
  assert.equal(bandFor('low'), 'watch');
  assert.equal(ageDays(null, TODAY), null);
  assert.equal(ageDays('2026-11-25T00:00:00Z', TODAY), 0, 'a future date is not negative age');
});

test('new decay opens an issue with the fingerprint as its stable key', () => {
  const {rows} = payload([page({signals: {h1Count: 0, copyrightYear: 2023}})]);
  const plan = issuePlan({websiteId, rows, issues: [], nowIso: '2026-11-28T12:00:00.000Z'});

  assert.equal(plan.create.length, 2);
  const created = plan.create.find(issue => issue.title === rows.find(row => row.code === 'structure_missing_h1').title);
  assert.ok(created);
  assert.equal(created.issue_key, fingerprintForDecay({code: 'structure_missing_h1', url: base.url}));
  assert.equal(created.recommended_tool, 'content_decay');
  assert.equal(created.status, 'new');
  assert.equal(created.verification, 'unverified');
  assert.equal(created.page_url, base.url);
  assert.equal(created.severity, 'high');
  assert.equal(created.evidence.code, 'structure_missing_h1');
  assert.equal(created.evidence.scanId, scanId);
  assert.equal(created.date_discovered, '2026-11-28T12:00:00.000Z');
});

test('low-severity review notes are recorded but do not open issues', () => {
  const {rows} = payload([page({declaredModifiedAt: '2021-01-01T00:00:00.000Z'})]);
  const plan = issuePlan({websiteId, rows, issues: [], nowIso: '2026-11-28T12:00:00.000Z'});
  assert.equal(rows.length, 1);
  assert.equal(plan.create.length, 0, 'a stale declared date is a note, not work');
});

test('an issue that already exists is not opened twice', () => {
  const {rows} = payload([page({signals: {h1Count: 0}})]);
  const fingerprint = rows[0].fingerprint;
  const plan = issuePlan({
    websiteId,
    rows,
    issues: [{id: issueId, issue_key: fingerprint, status: 'in_progress', page_url: base.url, recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.equal(plan.create.length, 0);
  assert.deepEqual(plan.reopenIds, []);
  assert.deepEqual(plan.completeIds, []);
  assert.deepEqual(plan.recurring, [fingerprint]);
});

test('completion is driven by the open issue, not by the previous scan rows', () => {
  // The regression this fixes: an issue whose page an earlier scan never crawled
  // has no row in that scan, so completion must start from the issue itself.
  const plan = issuePlan({
    websiteId,
    rows: [],
    issues: [{id: issueId, issue_key: 'fp-orphan', status: 'new', page_url: base.url, recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(plan.resolved, ['fp-orphan']);
  assert.deepEqual(plan.completeIds, [issueId]);
  assert.deepEqual(plan.unverified, []);
});

test('decay that is gone completes the issue, decay that returns reopens it', () => {
  const {rows} = payload([page({signals: {h1Count: 0}})]);
  const fingerprint = rows[0].fingerprint;

  const resolved = issuePlan({
    websiteId,
    rows: [],
    issues: [{id: issueId, issue_key: fingerprint, status: 'in_progress', page_url: base.url, recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(resolved.completeIds, [issueId]);
  assert.deepEqual(resolved.resolved, [fingerprint]);
  assert.deepEqual(completedPatch('2026-11-28T12:00:00.000Z'), {
    status: 'completed',
    verification: 'verified',
    date_completed: '2026-11-28T12:00:00.000Z',
    last_verification_at: '2026-11-28T12:00:00.000Z'
  });

  const recurring = issuePlan({
    websiteId,
    rows,
    issues: [{id: issueId, issue_key: fingerprint, status: 'completed', page_url: base.url, recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(recurring.reopenIds, [issueId], 'a closed issue whose page decayed again is reopened');
  assert.equal(recurring.create.length, 0);
});

test('a finding downgraded to a review note completes its open issue', () => {
  const fingerprint = fingerprintForDecay({code: 'outdated_data_copyright_year', url: base.url});
  const plan = issuePlan({
    websiteId,
    // The rule still fires, but its severity is now below the issue threshold.
    rows: [{fingerprint, code: 'outdated_data_copyright_year', url: base.url, severity: 'low', band: 'watch'}],
    issues: [{id: issueId, issue_key: fingerprint, status: 'new', page_url: base.url, recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(plan.completeIds, [issueId], 'the issue was opened while the rule was work');
  assert.deepEqual(plan.resolved, [fingerprint]);
  assert.equal(plan.create.length, 0, 'a review note is not a new issue');
  assert.deepEqual(plan.recurring, [], 'a review note does not keep the issue in the open set');
});

test('an issue the customer already closed stays closed if the scan still misses it', () => {
  const plan = issuePlan({
    websiteId,
    rows: [],
    issues: [{id: issueId, issue_key: 'fp-old', status: 'completed', page_url: 'https://example.com/retired', recommended_tool: 'content_decay'}],
    scannedUrls: ['https://example.com/retired'],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(plan.completeIds, [], 'already completed, nothing to rewrite');
});

test('a finding whose page was not re-crawled is never resolved', () => {
  // The page-limit cutoff, a deadline, a robots skip and a sitemap removal all
  // drop a page from the scan without saying anything about its content.
  const plan = issuePlan({
    websiteId,
    rows: [],
    issues: [
      {id: issueId, issue_key: 'fp-offcut', status: 'new', page_url: 'https://example.com/deep/page', recommended_tool: 'content_decay'},
      {id: 'other-issue', issue_key: 'fp-robots', status: 'in_progress', page_url: 'https://example.com/private', recommended_tool: 'content_decay'},
      {id: 'scanned-issue', issue_key: 'fp-scanned', status: 'new', page_url: 'https://example.com/service/', recommended_tool: 'content_decay'}
    ],
    // Only the third page was fetched this scan; the trailing slash must not
    // break the match against the stored URL.
    scannedUrls: ['https://example.com/service', 'https://example.com/about'],
    nowIso: '2026-11-28T12:00:00.000Z'
  });

  assert.deepEqual(plan.resolved, ['fp-scanned']);
  assert.deepEqual(plan.unverified, ['fp-offcut', 'fp-robots']);
  assert.deepEqual(plan.completeIds, ['scanned-issue'], 'only the issue whose page was fetched can close');
  assert.deepEqual(plan.recurring, []);
});

test('a legacy finding with no recorded page stays open', () => {
  const plan = issuePlan({
    websiteId,
    rows: [],
    issues: [{id: issueId, issue_key: 'fp-legacy', status: 'new', recommended_tool: 'content_decay'}],
    scannedUrls: [base.url],
    nowIso: '2026-11-28T12:00:00.000Z'
  });
  assert.deepEqual(plan.resolved, []);
  assert.deepEqual(plan.unverified, ['fp-legacy']);
  assert.deepEqual(plan.completeIds, []);
});

test('the summary counts what the monthly report needs', () => {
  const {rows} = payload([
    page({signals: {h1Count: 0, copyrightYear: 2023}}),
    page({url: 'https://example.com/pricing', declaredModifiedAt: '2021-01-01T00:00:00.000Z'})
  ]);
  const counts = summary(rows);
  assert.equal(counts.findings, rows.length);
  assert.equal(counts.pagesAffected, 2);
  assert.equal(counts.stale, 1);
  assert.equal(counts.watch, 1);
  assert.ok(counts.decayed >= 1);
  assert.ok(MAX_DECAY_ROWS >= rows.length);
});

test('a website without a completed scan reads as not scanned, not as fresh', () => {
  const freshness = contentFreshness();
  assert.equal(freshness.status, 'unknown');
  assert.equal(freshness.label, 'No monitoring scan yet');
  assert.equal(freshness.scannedAt, null);
  assert.equal(freshness.findings, 0);
});

test('freshness is read from the latest scan rows and only real decay needs attention', () => {
  const scan = {id: scanId, finished_at: '2026-11-19T10:00:00Z'};
  const decaying = contentFreshness({
    scan,
    rows: [
      {url: 'https://example.com/service', band: 'decayed', severity: 'medium'},
      {url: 'https://example.com/pricing', band: 'watch', severity: 'low'}
    ]
  });
  assert.equal(decaying.status, 'attention');
  assert.equal(decaying.label, '1 content decay finding needs attention');
  assert.equal(decaying.scannedAt, '2026-11-19T10:00:00Z');
  assert.deepEqual(
    {findings: decaying.findings, pages: decaying.pagesAffected, stale: decaying.stale, decayed: decaying.decayed, watch: decaying.watch},
    {findings: 2, pages: 2, stale: 0, decayed: 1, watch: 1}
  );

  const clean = contentFreshness({scan, rows: [{url: 'https://example.com/service', band: 'watch', severity: 'low'}]});
  assert.equal(clean.status, 'fresh');
  assert.equal(clean.label, 'No content decay in the latest scan');
});
