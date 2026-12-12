'use strict';

// Offline tests for recurring technical health: no crawler, no database. The
// HTML strings are what the crawl already hands to the monitoring hook.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fingerprintForHealth,
  technicalSnapshot,
  findingsFor,
  schemaRegressions,
  identityFindings,
  healthPlan,
  summary,
  technicalHealth
} = require('../netlify/functions/lib/technical-health');

const URL_HOME = 'https://health.example/';
const full = ({ head = '', body = '<h1>Home</h1>' } = {}) => '<html lang="en"><head>'
  + '<title>Home services</title>'
  + '<meta name="description" content="What we do.">'
  + '<meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<link rel="canonical" href="https://health.example/">'
  + head
  + '</head><body>' + body + '</body></html>';

const rowFor = (overrides = {}) => ({
  url: URL_HOME,
  title_present: true,
  description_present: true,
  h1_present: true,
  canonical_present: true,
  noindex: false,
  viewport_present: true,
  lang_present: true,
  jsonld_blocks: 1,
  jsonld_invalid: 0,
  schema_types: ['Article'],
  images: 0,
  images_missing_alt: 0,
  ...overrides
});

test('technical facts come from the HTML the crawl already fetched', () => {
  const snapshot = technicalSnapshot({
    url: URL_HOME,
    html: full({
      head: '<script type="application/ld+json">{"@type":"Article"}</script>'
        + '<script type="application/ld+json">{"@graph":[{"@type":"Organization"},{"@type":["WebPage","FAQPage"]}]}</script>'
        + '<script type="application/ld+json">{not json</script>',
      body: '<h1>Home</h1><img src="/a.png" alt="A"><img src="/b.png">'
    })
  });
  assert.equal(snapshot.url, 'https://health.example');
  assert.equal(snapshot.title_present, true);
  assert.equal(snapshot.description_present, true);
  assert.equal(snapshot.h1_present, true);
  assert.equal(snapshot.canonical_present, true);
  assert.equal(snapshot.noindex, false);
  assert.equal(snapshot.viewport_present, true);
  assert.equal(snapshot.lang_present, true);
  assert.equal(snapshot.jsonld_blocks, 2, 'only parseable object blocks count');
  assert.equal(snapshot.jsonld_invalid, 1);
  assert.deepEqual(snapshot.schema_types.sort(), ['Article', 'FAQPage', 'Organization', 'WebPage']);
  assert.equal(snapshot.images, 2);
  assert.equal(snapshot.images_missing_alt, 1, 'an empty alt is not a missing attribute');
});

test('document-level problems become findings with honest severities', () => {
  const snapshot = technicalSnapshot({
    url: URL_HOME,
    html: '<html><head><meta name="robots" content="noindex, follow">'
      + '<script type="application/ld+json">{oops</script></head>'
      + '<body><img src="/a.png"></body></html>'
  });
  const codes = findingsFor(snapshot).map(item => item.code).sort();
  assert.deepEqual(codes, [
    'canonical_missing', 'description_missing', 'h1_missing', 'image_alt_missing',
    'lang_missing', 'noindex', 'schema_invalid', 'schema_missing', 'title_missing',
    'viewport_missing'
  ]);
  const byCode = new Map(findingsFor(snapshot).map(item => [item.code, item]));
  assert.equal(byCode.get('noindex').severity, 'high');
  assert.equal(byCode.get('schema_invalid').severity, 'high');
  assert.equal(byCode.get('title_missing').severity, 'high');
  assert.equal(byCode.get('schema_missing').severity, 'low', 'no schema is a review note, not an issue');
  assert.equal(byCode.get('image_alt_missing').severity, 'low');

  // A clean page has no findings, and empty alt attributes are acceptable.
  const clean = technicalSnapshot({
    url: URL_HOME,
    html: full({
      head: '<script type="application/ld+json">{"@type":"Article"}</script>',
      body: '<h1>Home</h1><img src="/a.png" alt="">'
    })
  });
  assert.deepEqual(findingsFor(clean), []);
});

test('a schema type that disappears is a regression; an added type is not', () => {
  const previous = [
    rowFor({ url: URL_HOME, schema_types: ['Article', 'FAQPage'] }),
    rowFor({ url: 'https://health.example/gone', schema_types: ['Article'] })
  ];
  const current = [
    rowFor({ url: URL_HOME, schema_types: ['Article', 'Service'] }),
    rowFor({ url: 'https://health.example/new', schema_types: ['Article'] })
  ];
  const regressions = schemaRegressions(previous, current);
  assert.equal(regressions.length, 1, 'one removed type on a page both scans read');
  assert.equal(regressions[0].code, 'schema_type_removed');
  assert.equal(regressions[0].type, 'FAQPage');
  assert.equal(regressions[0].url, 'https://health.example');
  assert.equal(regressions[0].severity, 'medium');
});

test('only actionable findings open issues, and the lifecycle is verified', () => {
  const noindex = fingerprintForHealth({ code: 'noindex', url: URL_HOME });
  const title = fingerprintForHealth({ code: 'title_missing', url: URL_HOME });
  const unread = fingerprintForHealth({ code: 'h1_missing', url: 'https://health.example/other' });
  const fixed = 'https://health.example/fixed';
  const issues = [
    { id: 'i-noindex', issue_key: noindex, status: 'completed', page_url: URL_HOME, recommended_tool: 'technical_health' },
    { id: 'i-fixed', issue_key: 'h1-fixed', status: 'new', page_url: fixed, recommended_tool: 'technical_health' },
    { id: 'i-unread', issue_key: unread, status: 'new', page_url: 'https://health.example/other', recommended_tool: 'technical_health' },
    { id: 'i-audit', issue_key: 'audit-key', status: 'new', page_url: URL_HOME, recommended_tool: 'audit' }
  ];
  const plan = healthPlan({
    websiteId: 'site',
    // A new title problem creates work, viewport is a low review note that must
    // not, and noindex is back on a page whose issue was completed.
    rows: [
      rowFor({ noindex: true, title_present: false, viewport_present: false }),
      // A clean row for the fixed page is this pass's proof that it was read.
      rowFor({ url: fixed })
    ],
    previousRows: [],
    issues,
    nowIso: '2026-11-30T00:00:00.000Z'
  });

  assert.deepEqual(plan.create.map(issue => issue.severity), ['high']);
  assert.equal(plan.create[0].issue_key, title);
  assert.equal(plan.create[0].recommended_tool, 'technical_health');
  assert.deepEqual(plan.reopenIds, ['i-noindex']);
  assert.deepEqual(plan.completeIds, ['i-fixed'], 'a verified page clears its old issue');
  assert.deepEqual(plan.unverified, [unread], 'an unfetched page is not called fixed');
  assert.ok(!plan.completeIds.includes('i-audit'), 'other tools\' issues are untouched');
});

test('a removed schema type stays open while the type is still missing', () => {
  const type = 'FAQPage';
  const key = fingerprintForHealth({code: 'schema_type_removed', url: URL_HOME, type});
  const issue = {
    id: 'i-schema', issue_key: key, status: 'new', page_url: URL_HOME, recommended_tool: 'technical_health',
    evidence: {code: 'schema_type_removed', schemaType: type, url: URL_HOME}
  };
  const missing = healthPlan({
    websiteId: 'site',
    // The page was read and FAQPage is still gone, but the previous scan also
    // lacked it, so a previous-scan comparison alone sees no regression.
    rows: [rowFor({schema_types: ['Article']})],
    previousRows: [rowFor({schema_types: ['Article']})],
    issues: [issue],
    nowIso: '2026-11-30T00:00:00.000Z'
  });
  assert.deepEqual(missing.completeIds, [], 'the issue must not close while the type is still gone');
  assert.deepEqual(missing.resolved, []);
  assert.ok(missing.recurring.includes(key));
  assert.deepEqual(missing.unverified, []);
  assert.equal(missing.create.length, 0, 'no duplicate issue for the same type and page');
  assert.equal(missing.findings.filter(item => item.code === 'schema_type_removed').length, 1);

  const reopened = healthPlan({
    websiteId: 'site',
    rows: [rowFor({schema_types: ['Article']})],
    previousRows: [rowFor({schema_types: ['Article']})],
    issues: [{...issue, id: 'i-schema-done', status: 'completed'}],
    nowIso: '2026-11-30T00:00:00.000Z'
  });
  assert.deepEqual(reopened.reopenIds, ['i-schema-done'], 'an incorrectly completed removal is reopened');

  const restored = healthPlan({
    websiteId: 'site',
    rows: [rowFor({schema_types: ['Article', 'FAQPage']})],
    previousRows: [],
    issues: [issue],
    nowIso: '2026-11-30T00:00:00.000Z'
  });
  assert.deepEqual(restored.completeIds, ['i-schema'], 'the type is back, so the issue can close');
  assert.deepEqual(restored.resolved, [key]);
});

test('a rule downgraded to a review note completes its open issue', () => {
  const key = fingerprintForHealth({code: 'schema_missing', url: URL_HOME});
  const plan = healthPlan({
    websiteId: 'site',
    // The page still has no structured data, but that rule is a low review note;
    // this issue was opened while the rule was actionable.
    rows: [rowFor({jsonld_blocks: 0, schema_types: []})],
    previousRows: [],
    issues: [{id: 'i-review', issue_key: key, status: 'new', page_url: URL_HOME, recommended_tool: 'technical_health'}],
    nowIso: '2026-11-30T00:00:00.000Z'
  });
  assert.deepEqual(plan.completeIds, ['i-review'], 'the issue was opened while the rule was work');
  assert.deepEqual(plan.resolved, [key]);
  assert.equal(plan.create.length, 0, 'a review note is not a new issue');
  assert.ok(!plan.recurring.includes(key));
  assert.ok(plan.findings.some(item => item.code === 'schema_missing' && item.severity === 'low'),
    'the downgraded finding is still counted in the scan summary');
});

test('dashboard state separates not scanned, clear and attention', () => {
  assert.equal(technicalHealth().status, 'unknown');
  assert.equal(technicalHealth({ scan: { id: 's' }, rows: [rowFor()] }).status, 'clear');
  const attention = technicalHealth({ scan: { id: 's', finished_at: '2026-11-30T00:00:00Z' }, rows: [rowFor({ noindex: true })] });
  assert.equal(attention.status, 'attention');
  assert.equal(attention.issues, 1);
  assert.equal(attention.scannedAt, '2026-11-30T00:00:00Z');
  assert.match(attention.label, /1 technical health issue needs attention/);
});

test('summary counts findings, pages and review notes by code', () => {
  const counts = summary([
    ...findingsFor(rowFor({ noindex: true, jsonld_blocks: 0, schema_types: [] })),
    ...findingsFor(rowFor({ url: 'https://health.example/b', h1_present: false }))
  ]);
  assert.equal(counts.findings, 3);
  assert.equal(counts.pagesAffected, 2);
  assert.equal(counts.issues, 2, 'noindex is high and h1_missing is medium; schema_missing is low');
  assert.equal(counts.high, 1);
  assert.equal(counts.review, 1);
  assert.deepEqual(counts.byCode, { noindex: 1, schema_missing: 1, h1_missing: 1 });
});

test('a required schema property is a high finding; optional ones are not', () => {
  const missing = technicalSnapshot({
    url: URL_HOME,
    html: full({
      head: '<script type="application/ld+json">'
        + JSON.stringify({ '@type': 'Organization', name: 'Acme' })
        + '</script>'
    })
  });
  assert.deepEqual(missing.schema_required_missing, ['Organization.url'], 'url is required for Organization');
  const findings = findingsFor(missing);
  assert.equal(findings.length, 1, 'no other check fails on this page');
  assert.equal(findings[0].code, 'schema_required_missing');
  assert.equal(findings[0].type, 'Organization.url');
  assert.equal(findings[0].severity, 'high');
  assert.match(findings[0].detail, /Organization\.url property is required/);
  assert.equal(findings[0].url, 'https://health.example');

  // Every required property present, and an absent optional one, is not a finding.
  const complete = technicalSnapshot({
    url: URL_HOME,
    html: full({
      head: '<script type="application/ld+json">'
        + JSON.stringify({ '@type': 'LocalBusiness', name: 'Acme', address: { streetAddress: '1 Main St' } })
        + '</script>'
    })
  });
  assert.deepEqual(complete.schema_required_missing, []);
  assert.deepEqual(findingsFor(complete), [], 'telephone and email are optional');

  // Nested types are checked too, and the type prefix keeps them distinguishable.
  const nested = technicalSnapshot({
    url: URL_HOME,
    html: full({
      head: '<script type="application/ld+json">'
        + JSON.stringify({ '@graph': [{ '@type': 'Organization', name: 'Acme' }, { '@type': 'LocalBusiness', name: 'Acme' }] })
        + '</script>'
    })
  });
  assert.deepEqual(nested.schema_required_missing, ['LocalBusiness.address', 'Organization.url']);
});

test('a schema property that disappears is a regression; an added one is not', () => {
  const before = rowFor({
    url: URL_HOME,
    schema_types: ['Organization', 'FAQPage'],
    schema_properties: { Organization: ['name', 'telephone', 'url'], FAQPage: ['mainEntity'] }
  });
  const after = rowFor({
    url: URL_HOME,
    schema_types: ['Organization'],
    schema_properties: { Organization: ['name', 'email', 'url'] }
  });

  const regressions = schemaRegressions([before], [after]);
  assert.deepEqual(regressions.map(item => [item.code, item.type, item.severity]), [
    ['schema_type_removed', 'FAQPage', 'medium'],
    ['schema_property_removed', 'Organization.telephone', 'medium']
  ], 'a removed type is reported once, not property-by-property');
  assert.match(regressions[1].detail, /Organization\.telephone property was present/);
  assert.ok(!regressions.some(item => item.type === 'Organization.email'), 'a new property is not a regression');

  // A type that survived unchanged produces nothing, and unread pages are skipped.
  assert.deepEqual(schemaRegressions([before], [before]), []);
  assert.deepEqual(schemaRegressions([before], []), []);
});

test('identity conflicts need two pages to disagree', () => {
  const home = rowFor({
    url: URL_HOME,
    identity: { name: 'Acme', telephone: '+1 469 905 2836', address: '1 Main St, Plano, TX' }
  });
  const about = rowFor({
    url: 'https://health.example/about',
    identity: { name: 'Acme LLC', telephone: '+1 469 905 2836' }
  });

  const conflicts = identityFindings([home, about]);
  assert.deepEqual(conflicts.map(item => [item.code, item.type, item.severity]), [
    ['identity_conflict', 'name', 'medium']
  ], 'the shared telephone is agreement, and address only on one page is not a conflict');
  assert.match(conflicts[0].detail, /differs across monitored pages: Acme \/ Acme LLC/);

  // One page total, or the same values on every page, is not actionable.
  assert.deepEqual(identityFindings([home]), []);
  assert.deepEqual(identityFindings([home, rowFor({ url: 'https://health.example/about', identity: { name: 'ACME', telephone: '+1 469 905 2836', address: '1 Main St, Plano, TX' } })]), []);
  assert.deepEqual(identityFindings([]), []);
});

test('the new schema and identity checks reach the workspace plan with stable keys', () => {
  const previous = rowFor({
    url: URL_HOME,
    schema_types: ['Organization'],
    schema_properties: { Organization: ['name', 'telephone', 'url'] }
  });
  const home = rowFor({
    url: URL_HOME,
    schema_types: ['Organization'],
    schema_properties: { Organization: ['name', 'url'] },
    schema_required_missing: ['Organization.url'],
    identity: { name: 'Acme' }
  });
  const about = rowFor({
    url: 'https://health.example/about',
    identity: { name: 'Acme LLC' }
  });
  const plan = healthPlan({
    websiteId: 'site',
    rows: [home, about],
    previousRows: [previous],
    issues: [],
    scannedUrls: [URL_HOME, 'https://health.example/about'],
    nowIso: '2026-12-01T00:00:00.000Z'
  });

  const created = plan.create
    .map(issue => ({ code: issue.evidence.code, type: issue.evidence.schemaType, severity: issue.severity, tool: issue.recommended_tool, title: issue.title }))
    .sort((a, b) => a.code.localeCompare(b.code));
  assert.deepEqual(created.map(item => item.code), [
    'identity_conflict', 'schema_property_removed', 'schema_required_missing'
  ]);
  const byCode = new Map(created.map(item => [item.code, item]));
  assert.equal(byCode.get('schema_required_missing').severity, 'high');
  assert.equal(byCode.get('schema_required_missing').type, 'Organization.url');
  assert.match(byCode.get('schema_required_missing').title, /Structured data is missing a required property: Organization\.url/);
  assert.equal(byCode.get('schema_property_removed').type, 'Organization.telephone');
  assert.equal(byCode.get('identity_conflict').type, 'name');
  assert.ok(created.every(item => item.tool === 'technical_health'));

  const keys = plan.create.map(issue => issue.issue_key);
  assert.equal(new Set(keys).size, keys.length, 'each finding gets its own issue key');
  // The same rows on the next scan reopen the same keys instead of duplicating.
  const repeat = healthPlan({
    websiteId: 'site',
    rows: [home, about],
    previousRows: [previous],
    issues: plan.create.map((issue, index) => ({ ...issue, id: 'i' + index, status: 'new' })),
    scannedUrls: [URL_HOME, 'https://health.example/about'],
    nowIso: '2026-12-01T01:00:00.000Z'
  });
  assert.deepEqual(repeat.create, []);
  assert.equal(repeat.recurring.length, 3);
});
