'use strict';

// DOM-level test for the paid Content Decay report renderer. The real page and
// the real site/assets/content-decay-report.js run in jsdom, with the session
// helper and API response supplied as fixtures, so the rendered findings,
// severity order, evidence and pages table are covered without a server.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');

const SITE = path.resolve(__dirname, '../site');
const SCAN = '22222222-2222-4222-8222-222222222222';
const STALE = 'pppppppp-1111-4111-8111-111111111111';
const UNDATED = 'pppppppp-2222-4222-8222-222222222222';
const FRESH = 'pppppppp-3333-4333-8333-333333333333';

const REPORT_HTML = fs.readFileSync(
  path.join(SITE, 'content-decay/report/index.html'), 'utf8');
const REPORT_JS = fs.readFileSync(
  path.join(SITE, 'assets/content-decay-report.js'), 'utf8');

// Mirrors GET action=report: findings already ordered by severity then
// priority, pages carrying their own page scores.
function fixture() {
  return {
    scan: {
      id: SCAN,
      hostname: 'example.com',
      targetUrl: 'https://example.com',
      status: 'completed',
      pagesScanned: 3,
      overallScore: 58,
      summary: {
        pagesDiscovered: 7,
        pagesDiscoveredLowerBound: true,
        coverageComplete: false,
        undatedPages: 1,
        staleOver12Months: 1,
        thinPages: 2,
        pagesWithoutSingleH1: 1
      },
      completedAt: '2026-11-19T12:00:00.000Z'
    },
    pages: [
      {
        id: FRESH,
        url: 'https://example.com/fresh',
        title: 'Fresh page',
        wordCount: 820,
        declaredModifiedAt: '2026-10-02T00:00:00.000Z',
        pageScore: 92,
        severity: 'low'
      },
      {
        id: STALE,
        url: 'https://example.com/stale',
        title: 'Stale page',
        wordCount: 210,
        declaredModifiedAt: '2023-04-02T00:00:00.000Z',
        pageScore: 41,
        severity: 'critical'
      },
      {
        id: UNDATED,
        url: 'https://example.com/undated',
        title: 'Undated page',
        wordCount: 260,
        declaredModifiedAt: null,
        pageScore: 73,
        severity: 'medium'
      }
    ],
    findings: [
      {
        pageId: STALE,
        category: 'outdated_data',
        code: 'stale_statistic',
        severity: 'critical',
        priority: 5,
        title: 'Cited statistic is years old',
        detail: 'A 2022 figure is presented as current.',
        evidence: '“63% of marketers…”',
        recommendation: 'Replace the figure with a current, linked source.',
        suggestedReplacement: 'In 2026, 71% of marketers reported…'
      },
      {
        pageId: STALE,
        category: 'freshness',
        code: 'no_declared_date',
        severity: 'high',
        priority: 10,
        title: 'No declared update date',
        detail: 'The page declares no date.',
        evidence: '“Updated recently”',
        recommendation: 'Add a visible date.',
        suggestedReplacement: null
      },
      {
        pageId: UNDATED,
        category: 'structure',
        code: 'weak_heading',
        severity: 'medium',
        priority: 20,
        title: 'Question heading has no direct answer',
        detail: 'The section opens with background.',
        evidence: '“What does this do?”',
        recommendation: 'Open with a one-sentence answer.',
        suggestedReplacement: null
      },
      {
        pageId: null,
        category: 'ai_readiness',
        code: 'no_summary',
        severity: 'low',
        priority: 30,
        title: 'No concise summary near the top',
        detail: 'The page starts with background.',
        evidence: null,
        recommendation: 'Add a one-sentence answer near the top.',
        suggestedReplacement: null
      }
    ],
    generatedAt: '2026-11-20T00:00:00.000Z'
  };
}

// Mirrors GET action=monitoring for a report buyer with no subscription yet.
function monitoringFixture(overrides = {}) {
  return {
    purchased: true,
    eligible: true,
    active: false,
    interval: 'month',
    manageUrl: '/account/',
    pricingUrl: '/pricing',
    plan: {id: 'starter', name: 'Starter', monthly: 4900, monthlyPages: 300, scansPerMonth: 2, domains: 1},
    ...overrides
  };
}

function render(data = fixture(), {monitoring = monitoringFixture(), fetchImpl = null} = {}) {
  const dom = new JSDOM(REPORT_HTML, {
    url: 'https://aeogeosearch.com/content-decay/report/?scan=' + SCAN,
    runScripts: 'outside-only'
  });
  const {window} = dom;
  const calls = [];
  const fetchCalls = [];

  // Starting monitoring posts to the plan checkout; the default response is a
  // deliberately wrong address so a test never navigates the jsdom window.
  window.fetch = async (url, options) => {
    fetchCalls.push({url: String(url), options});
    if (fetchImpl) return fetchImpl(url, options);
    return {ok: true, json: async () => ({url: 'https://example.com/not-stripe'})};
  };

  window.ContentDecaySession = {
    session: async () => ({
      access_token: 'session-token',
      user: {email: 'buyer@example.com'}
    }),
    api: async (action, options) => {
      calls.push({action, options});
      if (action === 'monitoring') return monitoring;
      return data;
    },
    signInUrl: next => '/login/?next=' + encodeURIComponent(next),
    download: async () => {
      throw new Error('download is not part of this fixture');
    }
  };
  window.eval(REPORT_JS);
  return {dom, window, calls, fetchCalls};
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Timed out waiting for ' + label);
}

test('the report page renders fixture findings, severity order, evidence and pages', async () => {
  const data = fixture();
  const {dom, window, calls} = render(data);
  const document = window.document;

  await waitFor(
    () => document.getElementById('cd-report-body').hidden === false,
    'the populated report body');

  // The page asked the API for this scan with the signed-in session.
  assert.equal(calls.filter(call => call.action === 'report').length, 1);
  assert.equal(calls[0].action, 'report');
  assert.equal(calls[0].options.scan, SCAN);
  assert.equal(calls[0].options.token, 'session-token');

  // Header, score and status.
  assert.equal(document.title, 'Content Decay report · example.com | AEO GEO Search');
  assert.equal(
    document.getElementById('cd-report-title').textContent,
    'Content Decay report: example.com');
  const meta = document.getElementById('cd-report-meta').textContent;
  assert.match(meta, /Scan of example\.com · 3 pages read · completed/);
  assert.ok(meta.includes('buyer@example.com'));
  assert.equal(document.getElementById('cd-report-status').textContent, '');
  assert.equal(document.getElementById('cd-pdf').hidden, false);
  assert.equal(document.getElementById('cd-overall').textContent, '58');

  // Severity totals.
  const severity = [...document.querySelectorAll('#cd-severity .cd-sev-count')].map(cell => ({
    key: cell.className.replace('cd-sev-count is-', ''),
    count: cell.querySelector('b').textContent,
    label: cell.querySelector('span').textContent
  }));
  assert.deepEqual(severity, [
    {key: 'critical', count: '1', label: 'Critical'},
    {key: 'high', count: '1', label: 'High'},
    {key: 'medium', count: '1', label: 'Medium'},
    {key: 'low', count: '1', label: 'Low'}
  ]);

  // Coverage metrics, including the lower-bound and partial-scan wording.
  const metrics = [...document.querySelectorAll('#cd-report-metrics .cd-metric')].map(cell => [
    cell.querySelector('dt').textContent,
    cell.querySelector('dd').textContent,
    cell.querySelector('dd').className
  ]);
  assert.deepEqual(metrics, [
    ['Pages read', '3', ''],
    ['Pages discovered', 'at least 7', ''],
    ['Pages declaring no date', '1', 'cd-warn'],
    ['Declared stale over 12 months', '1', 'cd-warn'],
    ['Pages under 300 words', '2', 'cd-warn'],
    ['Pages without one clear H1', '1', 'cd-warn'],
    ['Findings', '4', 'cd-warn']
  ]);
  const note = document.getElementById('cd-report-note').textContent;
  assert.ok(note.includes('This scan was partial'));
  assert.ok(note.includes('discovered count is a lower bound'));

  // Findings render in the API's severity order, each with its own badge.
  const cards = [...document.querySelectorAll('#cd-findings article.cd-finding')];
  assert.equal(cards.length, 4);
  assert.equal(document.getElementById('cd-no-findings').hidden, true);
  assert.deepEqual(cards.map(card => card.className), [
    'cd-finding is-critical',
    'cd-finding is-high',
    'cd-finding is-medium',
    'cd-finding is-low'
  ]);
  assert.deepEqual(cards.map(card => card.querySelector('.cd-badge').textContent), [
    'Critical', 'High', 'Medium', 'Low'
  ]);
  assert.deepEqual(cards.map(card => card.querySelector('.cd-finding-title').textContent), [
    'Cited statistic is years old',
    'No declared update date',
    'Question heading has no direct answer',
    'No concise summary near the top'
  ]);
  assert.deepEqual(cards.map(card => card.querySelector('.cd-finding-category').textContent), [
    'Outdated data', 'Freshness', 'Structure', 'AI readiness'
  ]);

  // Evidence, fix and suggested copy stay attached to the finding they belong to.
  const first = cards[0];
  assert.equal(first.querySelector('.cd-evidence').textContent, '“63% of marketers…”');
  assert.equal(
    first.querySelector('.cd-fix').textContent,
    'Fix: Replace the figure with a current, linked source.');
  assert.equal(
    first.querySelector('.cd-replacement').textContent,
    'In 2026, 71% of marketers reported…');
  const firstPageLink = first.querySelector('.cd-finding-page a');
  assert.equal(firstPageLink.textContent, 'https://example.com/stale');
  assert.equal(firstPageLink.getAttribute('href'), 'https://example.com/stale');
  assert.equal(firstPageLink.getAttribute('target'), '_blank');
  assert.equal(firstPageLink.getAttribute('rel'), 'noopener noreferrer');

  assert.equal(cards[1].querySelector('.cd-evidence').textContent, '“Updated recently”');
  assert.equal(cards[2].querySelector('.cd-evidence').textContent, '“What does this do?”');
  assert.equal(cards[3].querySelector('.cd-evidence'), null);
  assert.equal(cards[3].querySelector('.cd-finding-page'), null);
  assert.equal(cards[3].querySelector('.cd-replacement'), null);

  // Pages table is sorted by page score, lowest first.
  const rows = [...document.querySelectorAll('#cd-pages-body tr')].map(row => {
    const cells = [...row.children];
    return {
      url: cells[0].querySelector('a').textContent,
      href: cells[0].querySelector('a').getAttribute('href'),
      title: cells[0].querySelector('.cd-help')?.textContent || '',
      words: cells[1].textContent,
      declared: cells[2].textContent,
      score: cells[3].textContent,
      severity: cells[4].textContent,
      severityClass: cells[4].querySelector('.cd-badge').className
    };
  });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.url), [
    'https://example.com/stale',
    'https://example.com/undated',
    'https://example.com/fresh'
  ]);
  assert.deepEqual(rows.map(row => row.score), ['41', '73', '92']);
  assert.deepEqual(rows.map(row => row.words), ['210', '260', '820']);
  assert.ok(rows[0].declared.includes('2023'));
  assert.equal(rows[1].declared, 'None declared');
  assert.ok(rows[2].declared.includes('2026'));
  assert.deepEqual(rows.map(row => row.title), ['Stale page', 'Undated page', 'Fresh page']);
  assert.deepEqual(rows.map(row => row.severity), ['Critical', 'Medium', 'Low']);
  assert.deepEqual(rows.map(row => row.severityClass), [
    'cd-badge cd-badge-critical',
    'cd-badge cd-badge-medium',
    'cd-badge cd-badge-low'
  ]);
  assert.equal(rows[0].href, 'https://example.com/stale');

  dom.window.close();
});

test('the report renders fact conflicts with both pages, both values and both quotes', async () => {
  const data = fixture();
  data.facts = [
    {pageId: FRESH, category: 'pricing', attribute: 'plan_price:starter:month', valueKey: 'usd:34900:month', valueDisplay: '$349 / month', quote: 'The starter plan is $349/month.', sourceUrl: 'https://example.com/fresh', sourceKind: 'visible'},
    {pageId: STALE, category: 'pricing', attribute: 'plan_price:starter:month', valueKey: 'usd:19900:month', valueDisplay: '$199 / month', quote: 'The starter plan is $199/month.', sourceUrl: 'https://example.com/stale', sourceKind: 'visible'}
  ];
  data.factConflicts = [
    {
      kind: 'drift',
      category: 'pricing',
      attribute: 'plan_price:starter:month',
      severity: 'medium',
      title: 'A possibly outdated page states a different value for the starter plan price',
      detail: 'example.com/fresh says "$349 / month". example.com/stale says "$199 / month".',
      valueA: '$349 / month',
      valueB: '$199 / month',
      pageAUrl: 'https://example.com/fresh',
      pageBUrl: 'https://example.com/stale',
      quoteA: 'The starter plan is $349/month.',
      quoteB: 'The starter plan is $199/month.',
      recommendation: 'Confirm whether the older page is still accurate.'
    },
    {
      kind: 'jsonld_vs_visible',
      category: 'phone',
      attribute: 'phone',
      severity: 'high',
      title: 'Structured data disagrees with the visible copy on the phone number',
      detail: 'example.com/fresh says "(469) 905-2836". example.com/fresh says "(469) 905-2837".',
      valueA: '(469) 905-2836',
      valueB: '(469) 905-2837',
      pageAUrl: 'https://example.com/fresh',
      pageBUrl: 'https://example.com/fresh',
      quoteA: 'Call (469) 905-2836',
      quoteB: 'telephone: +1 469 905 2837',
      recommendation: 'Make the structured data match the visible copy.'
    }
  ];

  const {dom, window} = render(data);
  const document = window.document;
  await waitFor(
    () => document.getElementById('cd-report-body').hidden === false,
    'the populated report body');

  const facts = [...document.querySelectorAll('#cd-facts article.cd-finding')];
  assert.equal(facts.length, 2);
  assert.equal(document.getElementById('cd-no-facts').hidden, true);

  const first = facts[0];
  assert.equal(first.className, 'cd-finding is-medium');
  assert.equal(
    first.querySelector('.cd-finding-title').textContent,
    'A possibly outdated page states a different value for the starter plan price');
  assert.deepEqual(
    [...first.querySelectorAll('.cd-finding-category')].map(item => item.textContent),
    ['Possibly outdated page', 'Pricing']);

  const sides = [...first.querySelectorAll('.cd-fact-side')];
  assert.equal(sides.length, 2);
  assert.equal(sides[0].querySelector('a').textContent, 'https://example.com/fresh');
  assert.equal(sides[0].querySelector('a').getAttribute('href'), 'https://example.com/fresh');
  assert.equal(sides[0].querySelector('.cd-fact-value').textContent, '$349 / month');
  assert.equal(sides[0].querySelector('.cd-evidence').textContent, 'The starter plan is $349/month.');
  assert.equal(sides[1].querySelector('a').textContent, 'https://example.com/stale');
  assert.equal(sides[1].querySelector('.cd-fact-value').textContent, '$199 / month');
  assert.match(first.querySelector('.cd-fix').textContent, /^Fix: Confirm whether the older page/);

  // A structured-data conflict shows the same page on both sides.
  const second = facts[1];
  assert.equal(second.className, 'cd-finding is-high');
  assert.deepEqual(
    [...second.querySelectorAll('.cd-fact-side a')].map(link => link.textContent),
    ['https://example.com/fresh', 'https://example.com/fresh']);

  const metricLabels = [...document.querySelectorAll('#cd-report-metrics .cd-metric dt')]
    .map(item => item.textContent);
  assert.ok(metricLabels.includes('Facts compared'));
  assert.ok(metricLabels.includes('Facts that disagree'));

  dom.window.close();
});

test('a report buyer is offered the Starter monitoring subscription and can start it', async () => {
  const {dom, window, fetchCalls} = render();
  const document = window.document;

  await waitFor(
    () => document.getElementById('cd-report-body').hidden === false
      && document.getElementById('cd-monitoring').hidden === false,
    'the monitoring offer');

  assert.equal(
    document.getElementById('cd-monitoring-title').textContent,
    'Keep this report current every month');
  assert.match(document.getElementById('cd-monitoring-copy').textContent, /same Content Decay rules/);
  const start = document.getElementById('cd-monitoring-start');
  assert.equal(start.textContent.trim(), 'Start monitoring · $49/month');
  assert.equal(start.hidden, false);
  assert.equal(document.getElementById('cd-monitoring-manage').hidden, true);
  assert.equal(document.getElementById('cd-monitoring-status').textContent, '');

  start.click();
  await waitFor(() => fetchCalls.length === 1, 'the checkout request');
  const request = fetchCalls[0];
  assert.equal(request.url, '/.netlify/functions/create-checkout');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer session-token');
  assert.equal(request.options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(request.options.body);
  assert.equal(body.plan, 'starter');
  assert.equal(body.interval, 'month');
  assert.match(body.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

  await waitFor(
    () => document.getElementById('cd-monitoring-status').textContent.includes('secure Stripe address'),
    'the refused checkout message');
  assert.equal(start.disabled, false, 'a refused checkout leaves the button usable');

  dom.window.close();
});

test('an account that already has monitoring is shown management, not another start', async () => {
  const {dom, window} = render(fixture(), {monitoring: monitoringFixture({active: true})});
  const document = window.document;
  await waitFor(
    () => document.getElementById('cd-monitoring').hidden === false,
    'the monitoring section');

  assert.equal(
    document.getElementById('cd-monitoring-title').textContent,
    'Recurring monitoring is already on');
  assert.equal(document.getElementById('cd-monitoring-start').hidden, true);
  assert.equal(document.getElementById('cd-monitoring-manage').hidden, false);
  assert.equal(document.getElementById('cd-monitoring-manage').getAttribute('href'), '/account/');
  assert.equal(document.getElementById('cd-monitoring-status').textContent, 'Manage the subscription from your account.');

  dom.window.close();
});

test('the offer stays hidden for an account with no paid report', async () => {
  const {dom, window} = render(fixture(), {monitoring: monitoringFixture({purchased: false, eligible: false})});
  const document = window.document;
  await waitFor(
    () => document.getElementById('cd-report-body').hidden === false,
    'the report body');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(document.getElementById('cd-monitoring').hidden, true);

  dom.window.close();
});
