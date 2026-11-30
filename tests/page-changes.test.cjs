'use strict';

// Offline tests for page-level change detection: no crawler, no database. The
// HTML strings are what the crawler already hands to the monitoring hook.

const test = require('node:test');
const assert = require('node:assert/strict');
const {MAX_PAGE_ROWS, MAX_URL_BYTES, normalizeUrl, dedupeSnapshots, snapshotFor, changePlan, changeSummary} = require('../netlify/functions/lib/page-changes');

const page = (url, html) => snapshotFor({url, html});
const body = (text, title = 'Service page') => '<html><head><title>' + title + '</title></head><body><p>' + text + '</p></body></html>';

test('a snapshot hashes a page title and its visible text, not its markup', () => {
  const compact = page('https://example.com/service/', body('We clean offices.'));
  const padded = page('https://example.com/service', body('  We   clean\n offices. '));
  assert.equal(compact.url, 'https://example.com/service');
  assert.equal(compact.content_hash, padded.content_hash, 'whitespace and a trailing slash do not change a page');
  assert.equal(compact.title, 'Service page');
  assert.equal(compact.word_count, 3);
  assert.ok(MAX_PAGE_ROWS >= 25);
});

test('scripts, styles and hidden scaffolding do not count as content', () => {
  const plain = page('https://example.com/service', body('We clean offices.'));
  const noisy = page('https://example.com/service', '<html><head><title>Service page</title><script>track()</script><style>p{color:red}</style></head><body><noscript>Enable JS</noscript><p>We clean offices.</p><script>var x=1;</script></body></html>');
  assert.equal(plain.content_hash, noisy.content_hash);

  const changed = page('https://example.com/service', body('We clean offices and warehouses.'));
  assert.notEqual(plain.content_hash, changed.content_hash);
});

test('a title change is an update and a missing page returns no snapshot', () => {
  const before = page('https://example.com/service', body('We clean offices.'));
  const after = snapshotFor({url: 'https://example.com/service', html: '<html><head><title>Commercial cleaning</title></head><body><p>We clean offices.</p></body></html>'});
  assert.notEqual(before.content_hash, after.content_hash);
  assert.equal(after.title, 'Commercial cleaning');
  assert.equal(snapshotFor({url: 'https://example.com/service'}), null);
  assert.equal(normalizeUrl('https://example.com/a/#top'), 'https://example.com/a');
});

test('a complete pair of crawls reports added, updated, removed and unchanged pages', () => {
  const previous = [
    page('https://example.com/', body('Home copy')),
    page('https://example.com/services', body('Old service copy')),
    page('https://example.com/old', body('Retired page'))
  ];
  const current = [
    page('https://example.com/', body('Home copy')),
    page('https://example.com/services', body('New service copy')),
    page('https://example.com/pricing', body('New pricing page'))
  ];
  const plan = changePlan({current, previous, complete: true, previousComplete: true});
  assert.deepEqual(plan.added, ['https://example.com/pricing']);
  assert.deepEqual(plan.updated, ['https://example.com/services']);
  assert.deepEqual(plan.removed, ['https://example.com/old']);
  assert.equal(plan.unchanged, 1);
  assert.equal(plan.complete, true);
});

test('a truncated crawl never reports a page as removed', () => {
  const previous = [page('https://example.com/', body('Home')), page('https://example.com/deep', body('Deep page'))];
  const current = [page('https://example.com/', body('Home'))];
  const plan = changePlan({current, previous, complete: false, previousComplete: true});
  assert.deepEqual(plan.removed, [], 'absence from an incomplete crawl is not a removal');
  assert.deepEqual(plan.added, []);
});

test('a URL too long for the unique index is not turned into a row', () => {
  const long = 'https://example.com/' + 'a'.repeat(MAX_URL_BYTES + 1);
  assert.equal(snapshotFor({url: long, html: body('Long URL')}), null,
    'one over-long URL must not be able to reject the whole batch');
  // The same page at a storable length is kept.
  assert.ok(snapshotFor({url: 'https://example.com/' + 'a'.repeat(MAX_URL_BYTES - 20), html: body('OK')}));
});

test('a title is capped by code points and never ends in a lone surrogate', () => {
  const title = 'a'.repeat(299) + '😀';
  const emojiPage = page('https://example.com/emoji', body('Copy', title));
  assert.equal([...emojiPage.title].length, 300, 'code points, not UTF-16 units');
  assert.ok(emojiPage.title.endsWith('😀'), 'the astral character is not split');
  // Iterating by code point keeps the emoji whole; only a lone surrogate would
  // appear as its own character in the D800–DFFF range.
  assert.ok(![...emojiPage.title].some(ch => {
    const code = ch.codePointAt(0);
    return code >= 0xD800 && code <= 0xDFFF;
  }), 'no lone surrogate can reach the insert');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(emojiPage.title)));
});

test('the recorded scan_page_changes row becomes the surface counts', () => {
  const scan = { id: 'scan-2', finished_at: '2026-11-30T00:00:00Z' };
  const event = {
    created_at: '2026-11-30T00:01:00Z',
    payload: { scanId: 'scan-2', added: 2, updated: 3, removed: 1, unchanged: 9, complete: true }
  };
  const summary = changeSummary({ scan, event });
  assert.deepEqual(summary, {
    status: 'changed',
    label: '2 added, 3 updated, 1 removed',
    scannedAt: '2026-11-30T00:00:00Z',
    added: 2,
    updated: 3,
    removed: 1,
    unchanged: 9,
    complete: true
  });

  const none = changeSummary({ scan, event: { payload: { scanId: 'scan-2', added: 0, updated: 0, removed: 0 } } });
  assert.equal(none.status, 'unchanged');
  assert.equal(none.label, 'No page changes in the latest scan');
});

test('an older scan\'s page-change event is not shown as the current state', () => {
  const scan = { id: 'scan-2' };
  const older = { payload: { scanId: 'scan-1', added: 5, updated: 0, removed: 0 } };
  const summary = changeSummary({ scan, event: older });
  assert.equal(summary.status, 'unknown');
  assert.equal(summary.added, 0);
  assert.equal(changeSummary({ scan, event: null }).status, 'unknown');
  assert.equal(changeSummary().status, 'unknown');
});

test('snapshots are deduped by normalized URL, last one winning', () => {
  const first = page('https://example.com/service', body('Old copy'));
  const redirected = page('https://example.com/service/#pricing', body('Final copy'));
  const other = page('https://example.com/about', body('About'));

  const unique = dedupeSnapshots([first, redirected, other]);
  assert.equal(unique.length, 2, 'one row per normalized URL');
  assert.equal(unique.filter(entry => entry.url === 'https://example.com/service').length, 1);
  assert.equal(unique.find(entry => entry.url === 'https://example.com/service').content_hash,
    redirected.content_hash, 'the last document for that URL wins');
  assert.deepEqual(dedupeSnapshots([]), []);
});

test('a robots-skipped page is not removed, and a previously skipped page is not new', () => {
  const previous = [
    page('https://example.com/', body('Home')),
    page('https://example.com/private', body('Known page'))
  ];
  const current = [page('https://example.com/', body('Home'))];

  // The live crawl completed: it reached its whole queue. The private page was
  // known but skipped by robots, which is not evidence that it was deleted.
  const skippedNow = changePlan({
    current,
    previous,
    complete: true,
    previousComplete: true,
    skipped: ['https://example.com/private']
  });
  assert.deepEqual(skippedNow.removed, [], 'a robots skip is not a removal');

  // The reverse case: the page was skipped last time and readable now, so it
  // existed all along and is not a newly added page.
  const skippedBefore = changePlan({
    current: [...current, page('https://example.com/private', body('Known page'))],
    previous: [page('https://example.com/', body('Home'))],
    complete: true,
    previousComplete: true,
    previousSkipped: ['https://example.com/private']
  });
  assert.deepEqual(skippedBefore.added, [], 'a previously skipped page is not new');
});

test('a page is only new when the previous crawl was complete', () => {
  const previous = [page('https://example.com/', body('Home'))];
  const current = [page('https://example.com/', body('Home')), page('https://example.com/pricing', body('Pricing'))];

  const unknown = changePlan({current, previous, complete: true, previousComplete: false});
  assert.deepEqual(unknown.added, [], 'a page missed by a truncated earlier crawl is not new');

  const known = changePlan({current, previous, complete: true, previousComplete: true});
  assert.deepEqual(known.added, ['https://example.com/pricing']);
});

// Page-change review items use the same Action Center lifecycle as decay and
// technical-health findings. One stable key per page and change type, created
// only from a real comparison, completed by the next scan that can see the page
// is stable, and reopened when a page changes again.
const {MAX_PAGE_CHANGE_ISSUES, fingerprintForPageChange, pageChangePlan, pageChangeReopenPatch} = require('../netlify/functions/lib/page-changes');

const websiteId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scanId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const previousScanId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const nowIso = '2026-11-30T12:00:00.000Z';

function issueFor(row, id) {
  return {...row, id};
}

test('a baseline or empty diff opens no page-change items', () => {
  const baseline = [page('https://example.com/', body('Home'))];
  const plan = changePlan({current: baseline, previous: [], complete: true, previousComplete: false});
  const result = pageChangePlan({
    websiteId, plan, current: baseline, previous: [], issues: [], complete: true,
    scanId, previousScanId: null, nowIso
  });
  assert.deepEqual(result.create, []);
  assert.equal(result.changes, 0);
});

test('a complete change set opens one medium Action Center item per added, updated and removed page', () => {
  const previous = [
    page('https://example.com/', body('Home')),
    page('https://example.com/services', body('Old service copy', 'Old service page')),
    page('https://example.com/old', body('Retired page'))
  ];
  const current = [
    page('https://example.com/', body('Home')),
    page('https://example.com/services', body('New service copy', 'New service page')),
    page('https://example.com/pricing', body('New pricing page'))
  ];
  const plan = changePlan({current, previous, complete: true, previousComplete: true});
  const result = pageChangePlan({
    websiteId, plan, current, previous, issues: [], complete: true,
    scanId, previousScanId, nowIso
  });

  assert.equal(result.create.length, 3);
  assert.deepEqual(result.create.map(row => row.evidence.change).sort(), ['added', 'removed', 'updated']);
  assert.equal(new Set(result.create.map(row => row.issue_key)).size, 3, 'one stable key per change');
  for (const row of result.create) {
    assert.equal(row.website_id, websiteId);
    assert.equal(row.severity, 'medium');
    assert.equal(row.status, 'new');
    assert.equal(row.verification, 'unverified');
    assert.equal(row.recommended_tool, 'content_checker');
    assert.equal(row.evidence.kind, 'page_change');
    assert.equal(row.evidence.scanId, scanId);
    assert.equal(row.evidence.previousScanId, previousScanId);
    assert.deepEqual(row.evidence.affectedPages, [row.page_url]);
    assert.ok(row.title.length <= 300);
  }
  const updated = result.create.find(row => row.evidence.change === 'updated');
  assert.match(updated.title, /^Page changed: \/services$/);
  assert.match(updated.explanation, /Old service page/);
  assert.match(updated.explanation, /New service page/);
  assert.equal(updated.evidence.title, 'New service page');
  assert.equal(updated.evidence.previousTitle, 'Old service page');
});

test('the next scan completes added and updated items, and leaves a still-missing removed page open', () => {
  const before = [
    page('https://example.com/', body('Home')),
    page('https://example.com/services', body('Old service copy')),
    page('https://example.com/old', body('Retired page'))
  ];
  const changed = [
    page('https://example.com/', body('Home')),
    page('https://example.com/services', body('New service copy')),
    page('https://example.com/pricing', body('New pricing page'))
  ];
  const firstPlan = changePlan({current: changed, previous: before, complete: true, previousComplete: true});
  const created = pageChangePlan({
    websiteId, plan: firstPlan, current: changed, previous: before, issues: [], complete: true,
    scanId, previousScanId, nowIso
  }).create.map((row, index) => issueFor(row, 'issue-' + index));

  // The next scan reaches the same pages with no further changes. The removed
  // page is still absent, so its removal item cannot be verified yet.
  const stable = changePlan({current: changed, previous: changed, complete: true, previousComplete: true});
  const result = pageChangePlan({
    websiteId, plan: stable, current: changed, previous: changed, issues: created, complete: true,
    scanId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', previousScanId: scanId, nowIso
  });

  assert.equal(result.create.length, 0);
  assert.equal(result.completeIds.length, 2, 'the added and updated pages are stable now');
  assert.equal(result.completeIds.includes(created.find(row => row.evidence.change === 'removed').id), false);
  assert.equal(result.unverified.length, 1);
  assert.equal(result.unverified[0], created.find(row => row.evidence.change === 'removed').issue_key);

  // If the removed page comes back, that removal item is verified as resolved.
  const returned = [...changed, page('https://example.com/old', body('Retired page'))];
  const returnedPlan = changePlan({current: returned, previous: changed, complete: true, previousComplete: true});
  const reopened = pageChangePlan({
    websiteId, plan: returnedPlan, current: returned, previous: changed,
    issues: created.filter(row => row.evidence.change === 'removed'), complete: true,
    scanId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', previousScanId: scanId, nowIso
  });
  assert.ok(reopened.completeIds.includes(created.find(row => row.evidence.change === 'removed').id));
});

test('a completed page-change item reopens when the page changes again, without duplicating an open one', () => {
  const addedKey = fingerprintForPageChange({change: 'added', url: 'https://example.com/pricing'});
  const completed = {
    id: 'issue-completed', website_id: websiteId, issue_key: addedKey,
    page_url: 'https://example.com/pricing', status: 'completed',
    evidence: {kind: 'page_change', change: 'added', url: 'https://example.com/pricing'}
  };
  const previous = [page('https://example.com/', body('Home'))];
  const current = [page('https://example.com/', body('Home')), page('https://example.com/pricing', body('Pricing'))];
  const plan = changePlan({current, previous, complete: true, previousComplete: true});

  const reopened = pageChangePlan({
    websiteId, plan, current, previous, issues: [completed], complete: true,
    scanId, previousScanId, nowIso
  });
  assert.deepEqual(reopened.reopenIds, [completed.id]);
  assert.equal(reopened.create.length, 0, 'the existing item is reused');
  assert.deepEqual(pageChangeReopenPatch(nowIso), {
    status: 'reopened', verification: 'unverified', date_completed: null, last_verification_at: nowIso
  });

  const alreadyOpen = {...completed, id: 'issue-open', status: 'new'};
  const noop = pageChangePlan({
    websiteId, plan, current, previous, issues: [alreadyOpen], complete: true,
    scanId, previousScanId, nowIso
  });
  assert.deepEqual(noop.reopenIds, []);
  assert.equal(noop.create.length, 0);
});

test('an audit issue with a change field is not treated as page-change work', () => {
  const auditIssue = {
    id: 'audit-issue', website_id: websiteId, issue_key: 'audit-fingerprint', status: 'new',
    page_url: 'https://example.com/services',
    evidence: {change: 'added', url: 'https://example.com/services'}
  };
  const result = pageChangePlan({
    websiteId, plan: {}, current: [], previous: [], issues: [auditIssue], complete: true,
    scanId, previousScanId, nowIso
  });
  assert.deepEqual(result.completeIds, []);
  assert.deepEqual(result.unverified, []);
});

test('an incomplete crawl leaves an unfetched page-change item open and unverified', () => {
  const key = fingerprintForPageChange({change: 'updated', url: 'https://example.com/services'});
  const issue = {
    id: 'issue-updated', website_id: websiteId, issue_key: key,
    page_url: 'https://example.com/services', status: 'in_progress',
    evidence: {kind: 'page_change', change: 'updated', url: 'https://example.com/services'}
  };
  const previous = [page('https://example.com/', body('Home')), page('https://example.com/services', body('Old'))];
  const current = [page('https://example.com/', body('Home'))];
  const plan = changePlan({current, previous, complete: false, previousComplete: true});

  const result = pageChangePlan({
    websiteId, plan, current, previous, issues: [issue], complete: false,
    scanId, previousScanId, nowIso
  });
  assert.deepEqual(result.completeIds, []);
  assert.deepEqual(result.unverified, [key]);

  // A complete crawl that proves the page was removed does close the superseded
  // update item: the change it asked the customer to review no longer exists.
  const removedPlan = changePlan({current, previous, complete: true, previousComplete: true});
  const afterRemoval = pageChangePlan({
    websiteId, plan: removedPlan, current, previous, issues: [issue], complete: true,
    scanId, previousScanId, nowIso
  });
  assert.deepEqual(afterRemoval.completeIds, [issue.id]);
});

test('page-change issue creation is capped per scan', () => {
  const previous = Array.from({length: MAX_PAGE_CHANGE_ISSUES + 5}, (_, index) =>
    page('https://example.com/page-' + index, body('Page ' + index)));
  const plan = changePlan({current: [], previous, complete: true, previousComplete: true});
  const result = pageChangePlan({
    websiteId, plan, current: [], previous, issues: [], complete: true,
    scanId, previousScanId, nowIso
  });
  assert.equal(result.create.length, MAX_PAGE_CHANGE_ISSUES);
  assert.equal(result.truncated, 5);
  assert.equal(result.changes, MAX_PAGE_CHANGE_ISSUES + 5);
});
