'use strict';
// Recurring technical-health monitoring.
//
// The monitoring scan already fetches every page. This module turns that same
// HTML into a small set of technical facts, compares them with the previous
// scan's facts, and decides which workspace issues to open, reopen and complete.
// It adds no requests and no page allowance.
//
// What it can see and what it cannot:
//   - It reads initial HTML only, like the rest of the scan. Response headers
//     (including X-Robots-Tag), redirect chains, rendered JavaScript and real
//     performance measurements are not available here and are not claimed.
//   - Missing title, description, H1, canonical, viewport or lang are facts
//     about the document, not opinions about quality.
//   - JSON-LD that does not parse is a real error. A page with no JSON-LD at
//     all is recorded but only as a review note: many useful pages need none.
//   - A schema type that was present last scan and is gone now is a regression
//     worth an issue; a type that appears is not.

const crypto = require('node:crypto');
const cheerio = require('cheerio');
const { MAX_URL_BYTES, normalizeUrl } = require('./page-changes');

const MAX_HEALTH_ROWS = 400;
const MAX_SCHEMA_TYPES = 50;
const MAX_SCHEMA_TYPE_LENGTH = 100;
const ISSUE_SEVERITIES = new Set(['critical', 'high', 'medium']);
// Same lifecycle as decay issues: a fixed problem can come back.
const REOPENABLE = new Set(['completed', 'resolved']);
const COMPLETABLE = new Set(['new', 'in_progress', 'needs_rechecking', 'reopened']);

const CHECKS = {
  title_missing: {
    severity: 'high',
    title: 'Page title is missing',
    recommendation: 'Give the page a descriptive <title> that states what the page is about.'
  },
  noindex: {
    severity: 'high',
    title: 'Page is marked noindex',
    recommendation: 'Remove the noindex directive if this page should appear in search and AI answers.'
  },
  schema_invalid: {
    severity: 'high',
    title: 'Structured data does not parse',
    recommendation: 'Fix or remove the invalid application/ld+json block; validate the corrected markup.'
  },
  schema_type_removed: {
    severity: 'medium',
    title: 'Structured data type disappeared',
    recommendation: 'Restore the structured data type if its content is still on the page, and re-validate it.'
  },
  h1_missing: {
    severity: 'medium',
    title: 'Page has no H1 heading',
    recommendation: 'Add one clear main heading that describes the page.'
  },
  description_missing: {
    severity: 'medium',
    title: 'Meta description is missing',
    recommendation: 'Add a concise meta description that summarises this page accurately.'
  },
  canonical_missing: {
    severity: 'medium',
    title: 'Canonical link is missing',
    recommendation: 'Declare a canonical URL so duplicate versions of this page consolidate.'
  },
  schema_missing: {
    severity: 'low',
    title: 'No structured data found',
    recommendation: 'Add accurate structured data only where it describes the visible page.'
  },
  viewport_missing: {
    severity: 'low',
    title: 'Viewport meta tag is missing',
    recommendation: 'Declare width=device-width so mobile layouts scale correctly.'
  },
  lang_missing: {
    severity: 'low',
    title: 'Page language is not declared',
    recommendation: 'Set the lang attribute on the html element to the page language.'
  },
  image_alt_missing: {
    severity: 'low',
    title: 'Some images have no alt attribute',
    recommendation: 'Add useful alternative text for meaningful images; leave decorative images with an empty alt.'
  },
  schema_required_missing: {
    severity: 'high',
    title: 'Structured data is missing a required property',
    recommendation: 'Add the missing property with accurate visible-page values and re-validate the markup.'
  },
  schema_property_removed: {
    severity: 'medium',
    title: 'Structured data property disappeared',
    recommendation: 'Restore the property if it still describes the page, then re-validate the markup.'
  },
  identity_conflict: {
    severity: 'medium',
    title: 'Business identity is inconsistent across pages',
    recommendation: 'Use one consistent business name, phone, email and address on every monitored page.'
  }
};

// Only properties that search and AI systems need in order to identify the
// entity. Optional/recommended properties are recorded but do not open work.
const REQUIRED_SCHEMA = {
  Organization: ['name', 'url'],
  LocalBusiness: ['name', 'address']
};
const IDENTITY_TYPES = new Set(['Organization', 'LocalBusiness', 'Corporation', 'Store', 'ProfessionalService']);

// Must match the expression documented in database/27-technical-health-monitoring.sql.
function fingerprintForHealth({ code, url, type = '' } = {}) {
  return crypto
    .createHash('md5')
    .update('technical_health|' + String(code || '') + '|' + String(type || '') + '|' + normalizeUrl(url))
    .digest('hex');
}

// Remove unpaired UTF-16 surrogates: PostgreSQL text and JSON reject them.
function wellFormed(value) {
  return [...String(value)].filter(text => {
    const code = text.codePointAt(0);
    return code < 0xD800 || code > 0xDFFF;
  }).join('');
}

function metaContent($, selector) {
  const value = $(selector).first().attr('content');
  return value ? wellFormed(value).trim() : '';
}

function textValue(value) {
  return typeof value === 'string' ? wellFormed(value).replace(/\s+/g, ' ').trim() : '';
}

function postalAddress(value) {
  if (!value) return '';
  if (typeof value === 'string') return textValue(value);
  if (typeof value !== 'object') return '';
  const parts = ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode', 'addressCountry']
    .map(key => textValue(value[key])).filter(Boolean);
  return parts.join(', ');
}

function schemaFactsFrom(blocks) {
  const types = new Set();
  const properties = {};
  const requiredMissing = new Set();
  const identity = {};
  const walk = value => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const declared = value['@type'];
    const names = (Array.isArray(declared) ? declared : [declared])
      .map(type => typeof type === 'string' ? type.trim() : '')
      .filter(Boolean);
    for (const type of names) {
      types.add(type);
      const keys = Object.keys(value).filter(key => !key.startsWith('@'));
      if (!properties[type]) properties[type] = new Set();
      keys.forEach(key => properties[type].add(key));
      for (const required of REQUIRED_SCHEMA[type] || []) {
        if (!keys.includes(required)) requiredMissing.add(type + '.' + required);
      }
      if (IDENTITY_TYPES.has(type)) {
        const fields = {
          name: textValue(value.name),
          telephone: textValue(value.telephone),
          email: textValue(value.email),
          address: postalAddress(value.address)
        };
        for (const [key, fieldValue] of Object.entries(fields)) {
          if (fieldValue && !identity[key]) identity[key] = fieldValue;
        }
      }
    }
    for (const key of ['@graph', 'mainEntity', 'itemListElement', 'hasPart']) {
      if (value[key]) walk(value[key]);
    }
  };
  blocks.forEach(walk);
  const propertiesObject = {};
  for (const [type, keys] of Object.entries(properties)) {
    propertiesObject[type] = [...keys].sort().slice(0, 60).map(key => key.slice(0, MAX_SCHEMA_TYPE_LENGTH));
  }
  return {
    types: [...types].slice(0, MAX_SCHEMA_TYPES).map(type => type.slice(0, MAX_SCHEMA_TYPE_LENGTH)),
    properties: propertiesObject,
    requiredMissing: [...requiredMissing].sort().slice(0, 60),
    identity
  };
}

// One parse per page, from the HTML the crawl already fetched.
function technicalSnapshot({ html, url } = {}) {
  if (!html || !url) return null;
  const pageUrl = wellFormed(normalizeUrl(url));
  if (!pageUrl || Buffer.byteLength(pageUrl, 'utf8') > MAX_URL_BYTES) return null;
  const $ = cheerio.load(String(html));

  const title = wellFormed($('title').first().text() || '').replace(/\s+/g, ' ').trim();
  const description = metaContent($, 'meta[name="description"]');
  const viewport = metaContent($, 'meta[name="viewport"]');
  const robots = metaContent($, 'meta[name="robots"]').toLowerCase();
  const canonical = wellFormed($('link[rel="canonical"]').first().attr('href') || '').trim();
  const lang = wellFormed($('html').first().attr('lang') || '').trim();

  const blocks = [];
  let invalid = 0;
  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      const parsed = JSON.parse($(element).text());
      if (parsed && typeof parsed === 'object') blocks.push(parsed);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  });

  const images = $('img').toArray();
  const missingAlt = images.filter(element => $(element).attr('alt') === undefined).length;
  const schema = schemaFactsFrom(blocks);

  return {
    url: pageUrl,
    title_present: title.length > 0,
    description_present: description.length > 0,
    h1_present: $('h1').length > 0,
    canonical_present: canonical.length > 0,
    noindex: /\bnoindex\b|\bnone\b/.test(robots),
    viewport_present: viewport.length > 0,
    lang_present: lang.length > 0,
    jsonld_blocks: blocks.length,
    jsonld_invalid: invalid,
    schema_types: schema.types,
    schema_properties: schema.properties,
    schema_required_missing: schema.requiredMissing,
    identity: schema.identity,
    images: images.length,
    images_missing_alt: missingAlt
  };
}

function finding(row, code, type = '', detail = '') {
  const check = CHECKS[code];
  return {
    code,
    type,
    url: normalizeUrl(row.url),
    severity: check.severity,
    title: check.title,
    detail: detail || check.title,
    recommendation: check.recommendation
  };
}

// Every failing check on one page, in a stable order.
function findingsFor(row) {
  if (!row?.url) return [];
  const findings = [];
  if (row.title_present === false) findings.push(finding(row, 'title_missing'));
  if (row.noindex === true) findings.push(finding(row, 'noindex'));
  if (Number(row.jsonld_invalid) > 0) {
    findings.push(finding(row, 'schema_invalid', '', Number(row.jsonld_invalid) + ' JSON-LD block(s) do not parse.'));
  }
  if (row.h1_present === false) findings.push(finding(row, 'h1_missing'));
  if (row.description_present === false) findings.push(finding(row, 'description_missing'));
  if (row.canonical_present === false) findings.push(finding(row, 'canonical_missing'));
  if (Number(row.jsonld_blocks) === 0) findings.push(finding(row, 'schema_missing'));
  if (row.viewport_present === false) findings.push(finding(row, 'viewport_missing'));
  if (row.lang_present === false) findings.push(finding(row, 'lang_missing'));
  if (Number(row.images) > 0 && Number(row.images_missing_alt) > 0) {
    findings.push(finding(row, 'image_alt_missing', '',
      Number(row.images_missing_alt) + ' of ' + Number(row.images) + ' image(s) have no alt attribute.'));
  }
  for (const property of Array.isArray(row.schema_required_missing) ? row.schema_required_missing : []) {
    if (!property) continue;
    findings.push(finding(row, 'schema_required_missing', property,
      'The ' + property + ' property is required for this structured-data type and is missing.'));
  }
  return findings;
}

// A schema type seen last scan and absent now is a regression; newly added types
// are not. Only pages both scans read are compared.
function schemaRegressions(previousRows = [], currentRows = []) {
  const before = new Map();
  for (const row of Array.isArray(previousRows) ? previousRows : []) {
    if (row?.url) before.set(normalizeUrl(row.url), row);
  }
  const findings = [];
  for (const row of Array.isArray(currentRows) ? currentRows : []) {
    const old = before.get(normalizeUrl(row.url));
    if (!old) continue;
    const now = new Set((row.schema_types || []).map(String));
    for (const type of (old.schema_types || []).map(String)) {
      if (!type || now.has(type)) continue;
      findings.push(finding(row, 'schema_type_removed', type,
        'The ' + type + ' structured data type was present in the previous scan and is gone now.'));
    }
    const oldProperties = old.schema_properties && typeof old.schema_properties === 'object' ? old.schema_properties : {};
    const nowProperties = row.schema_properties && typeof row.schema_properties === 'object' ? row.schema_properties : {};
    for (const [type, keys] of Object.entries(oldProperties)) {
      if (!now.has(type) || !Array.isArray(keys)) continue;
      const currentKeys = new Set(Array.isArray(nowProperties[type]) ? nowProperties[type].map(String) : []);
      for (const key of keys.map(String)) {
        if (!key || currentKeys.has(key)) continue;
        const property = type + '.' + key;
        findings.push(finding(row, 'schema_property_removed', property,
          'The ' + property + ' property was present in the previous scan and is gone now.'));
      }
    }
  }
  return findings;
}

// Business identity is only actionable when two pages disagree. A missing
// optional field is recorded in the scan facts, not turned into busywork.
function identityFindings(rows = []) {
  const fields = ['name', 'telephone', 'email', 'address'];
  const findings = [];
  for (const field of fields) {
    const values = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const value = row?.identity && typeof row.identity === 'object' ? String(row.identity[field] || '').trim() : '';
      if (!value) continue;
      const key = value.toLowerCase().replace(/\s+/g, ' ');
      if (!values.has(key)) values.set(key, { value, url: normalizeUrl(row.url) });
    }
    if (values.size < 2) continue;
    const distinct = [...values.values()];
    findings.push(finding({ url: distinct[0].url }, 'identity_conflict', field,
      'The business ' + field + ' differs across monitored pages: '
        + distinct.map(item => item.value).slice(0, 4).join(' / ')
        + '. Use one consistent value everywhere.'));
  }
  return findings;
}

// The scan_health row this pass recorded for an issue's page. The rows are the
// pass's own facts, so a missing row means the page was not read this scan (an
// unfetched page, an oversized URL, unreadable HTML or the row cap), and nothing
// about that page can be called fixed.
function rowForPage(issue, rows = []) {
  const url = normalizeUrl(issue?.page_url || issue?.evidence?.url || '');
  if (!url) return null;
  return (Array.isArray(rows) ? rows : []).find(row => normalizeUrl(row?.url) === url) || null;
}

// A removal is only visible for one scan: the next scan's previous rows already
// lack the type, so a previous-scan comparison alone would call the finding
// fixed while it is still gone. The open issue is the cumulative record; keep
// its finding current while the page this crawl read still lacks the type.
function stillMissingSchema(issue, row) {
  const type = String(issue?.evidence?.schemaType || '');
  if (!type || !row) return null;
  if (new Set((row.schema_types || []).map(String)).has(type)) return null;
  return finding(row, 'schema_type_removed', type,
    'The ' + type + ' structured data type was present in an earlier scan and is still missing.');
}

function issueRow({ websiteId, finding: item, nowIso }) {
  return {
    website_id: websiteId,
    issue_key: fingerprintForHealth(item),
    title: item.type ? item.title + ': ' + item.type : item.title,
    page_url: item.url,
    severity: item.severity,
    explanation: item.detail || '',
    recommended_correction: item.recommendation || '',
    recommended_tool: 'technical_health',
    evidence: {
      code: item.code,
      schemaType: item.type || null,
      url: item.url,
      detail: item.detail || null
    },
    status: 'new',
    verification: 'unverified',
    date_discovered: nowIso
  };
}

// Decide what this scan changes in the workspace.
//
// Completion is driven by the open health issues themselves, not by the previous
// scan's rows: a finding only counts as fixed when this pass recorded facts for
// the page and no longer sees the problem. A page this pass did not read leaves
// its issue untouched and counted unverified, exactly like decay.
function healthPlan({ websiteId, rows = [], previousRows = [], issues = [], nowIso } = {}) {
  const current = new Map();
  for (const item of [...findingsForAll(rows), ...schemaRegressions(previousRows, rows), ...identityFindings(rows)]) {
    current.set(fingerprintForHealth(item), item);
  }
  const openHealth = (Array.isArray(issues) ? issues : []).filter(issue =>
    issue?.issue_key && issue.recommended_tool === 'technical_health');
  const byKey = new Map();
  for (const issue of openHealth) if (!byKey.has(issue.issue_key)) byKey.set(issue.issue_key, issue);

  // Carry a still-missing schema type forward from its open issue. Without this
  // the issue would be completed on the next scan even though nothing changed.
  // A page this pass did not read has no row, so the type stays unknown and the
  // completion rule below counts the issue unverified.
  for (const issue of openHealth) {
    if (issue?.evidence?.code !== 'schema_type_removed' || current.has(issue.issue_key)) continue;
    const item = stillMissingSchema(issue, rowForPage(issue, rows));
    if (item) current.set(issue.issue_key, item);
  }
  // Only actionable findings keep an issue open. A rule downgraded to a review
  // note is still counted in the scan summary, but an issue opened while it was
  // work must complete rather than stay open with nothing to act on.
  const actionable = new Map([...current].filter(([, item]) => ISSUE_SEVERITIES.has(item.severity)));

  const create = [];
  const created = new Set();
  for (const [key, item] of actionable) {
    if (byKey.has(key) || created.has(key)) continue;
    created.add(key);
    create.push(issueRow({ websiteId, finding: item, nowIso }));
  }

  const reopenIds = [];
  for (const [key] of actionable) {
    const issue = byKey.get(key);
    if (issue && REOPENABLE.has(issue.status)) reopenIds.push(issue.id);
  }

  const resolved = [];
  const unverified = [];
  const completeIds = [];
  for (const [key, issue] of byKey) {
    if (actionable.has(key)) continue;
    if (!rowForPage(issue, rows)) {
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
    recurring: [...actionable.keys()].filter(key => byKey.has(key)).sort(),
    findings: [...current.values()]
  };
}

function findingsForAll(rows = []) {
  const list = [];
  for (const row of Array.isArray(rows) ? rows : []) list.push(...findingsFor(row));
  return list;
}

// Activity-log and scan-response counts.
function summary(findings = []) {
  const list = Array.isArray(findings) ? findings : [];
  const byCode = {};
  for (const item of list) byCode[item.code] = (byCode[item.code] || 0) + 1;
  return {
    findings: list.length,
    pagesAffected: new Set(list.map(item => normalizeUrl(item.url))).size,
    issues: list.filter(item => ISSUE_SEVERITIES.has(item.severity)).length,
    high: list.filter(item => item.severity === 'critical' || item.severity === 'high').length,
    review: list.filter(item => !ISSUE_SEVERITIES.has(item.severity)).length,
    byCode
  };
}

// Migration 28 adds the richer facts. A database that has not applied it yet
// must still accept the base health row instead of failing the whole scan.
const LEGACY_HEALTH_FIELDS = ['scan_id', 'website_id', 'url', 'title_present', 'description_present',
  'h1_present', 'canonical_present', 'noindex', 'viewport_present', 'lang_present',
  'jsonld_blocks', 'jsonld_invalid', 'schema_types', 'images', 'images_missing_alt'];
function legacyHealthRow(row) {
  const result = {};
  for (const key of LEGACY_HEALTH_FIELDS) result[key] = row[key];
  return result;
}

// What the dashboard shows for one website, from its latest completed scan's
// facts alone. Schema regressions need the previous scan, so they are reported
// through issues rather than this chip.
function technicalHealth({ scan = null, rows = [] } = {}) {
  if (!scan) {
    return {
      status: 'unknown',
      label: 'No technical health scan yet',
      scannedAt: null,
      pages: 0,
      issues: 0,
      pagesAffected: 0,
      high: 0,
      review: 0,
      byCode: {}
    };
  }
  const counts = summary(findingsForAll(rows));
  return {
    status: counts.issues > 0 ? 'attention' : 'clear',
    label: counts.issues > 0
      ? counts.issues + ' technical health ' + (counts.issues === 1 ? 'issue needs' : 'issues need') + ' attention'
      : 'No technical health issues in the latest scan',
    scannedAt: scan.finished_at || scan.created_at || null,
    pages: (Array.isArray(rows) ? rows : []).length,
    ...counts
  };
}

module.exports = {
  MAX_HEALTH_ROWS,
  MAX_SCHEMA_TYPES,
  ISSUE_SEVERITIES,
  CHECKS,
  REQUIRED_SCHEMA,
  fingerprintForHealth,
  technicalSnapshot,
  findingsFor,
  schemaRegressions,
  identityFindings,
  issueRow,
  healthPlan,
  legacyHealthRow,
  summary,
  technicalHealth
};
