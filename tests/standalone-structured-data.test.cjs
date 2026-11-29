'use strict';

/**
 * Structural validation for the standalone pages in AEOGEO_SAFE_SEO.
 *
 * The article tests cover article JSON-LD; these pages carry the organization
 * node and the breadcrumbs the client router injects. Parse alone does not prove
 * a breadcrumb is ordered or that a publisher/logo is resolvable, so this test
 * checks the Schema.org shape of both the prerendered page and the map schema.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const APP = fs.readFileSync(path.join(SITE, 'assets', 'app.js'), 'utf8');

function extractObject(source, marker) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `${marker} not found in app.js`);
  const start = source.indexOf('{', at);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced object after ${marker}`);
}

const SEO_MAP = new Function(`return ${extractObject(APP, 'AEOGEO_SAFE_SEO={')}`)();
const SITE_URL = 'https://aeogeosearch.com/';

function pageFile(key) {
  if (key === '/') return path.join(SITE, 'index.html');
  const relative = key.replace(/^\//, '');
  const flat = path.join(SITE, `${relative}.html`);
  if (fs.existsSync(flat)) return flat;
  const nested = path.join(SITE, relative, 'index.html');
  return fs.existsSync(nested) ? nested : null;
}

function nodesFromHtml(html) {
  return [...html.matchAll(/<script\b[^>]*type=application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => {
      try {
        return JSON.parse(match[1]);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .flatMap(data => (data['@graph'] || [data]).map(node => ({ ...node, '@context': node['@context'] || data['@context'] })));
}

function nodesFromSchema(schema) {
  if (!schema) return [];
  return (schema['@graph'] || [schema]).map(node => ({ ...node, '@context': node['@context'] || schema['@context'] }));
}

function canonicalOf(html) {
  const tag = (html.match(/<link\b[^>]*\brel=["']?canonical["']?[^>]*>/i) || [])[0];
  if (!tag) return null;
  const href = tag.match(/\bhref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return href ? href[1] ?? href[2] ?? href[3] : null;
}

const decodeText = value =>
  String(value)
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

const isSiteUrl = value => typeof value === 'string' && value.startsWith(SITE_URL);

function validateBreadcrumb(node, expected, problems, label) {
  const require = (condition, message) => {
    if (!condition) problems.push(`${label}: ${message}`);
  };

  require(node['@context'] === 'https://schema.org', 'BreadcrumbList @context must be https://schema.org');
  require(node['@type'] === 'BreadcrumbList', 'BreadcrumbList @type must be BreadcrumbList');

  const items = node.itemListElement;
  require(Array.isArray(items) && items.length >= 2, 'BreadcrumbList needs at least two levels');
  if (!Array.isArray(items)) return;

  items.forEach((item, index) => {
    require(item['@type'] === 'ListItem', `breadcrumb level ${index + 1} must be a ListItem`);
    require(item.position === index + 1, `breadcrumb level ${index + 1} position must be ${index + 1}`);
    require(typeof item.name === 'string' && item.name.trim(), `breadcrumb level ${index + 1} must have a name`);
    require(isSiteUrl(item.item), `breadcrumb level ${index + 1} must have an absolute site URL`);
  });

  require(items[0].name === 'Home', 'the first breadcrumb level must be Home');
  require(items[0].item === SITE_URL, `the first breadcrumb item must be ${SITE_URL}`);

  const last = items[items.length - 1];
  require(last.item === expected.url, `the last breadcrumb item must be the canonical page URL ${expected.url}`);
  require(last.name === expected.name, `the last breadcrumb name must be "${expected.name}"`);
}

function validateOrganization(node, problems, label) {
  const require = (condition, message) => {
    if (!condition) problems.push(`${label}: ${message}`);
  };

  require(node['@context'] === 'https://schema.org', 'Organization @context must be https://schema.org');
  require(
    ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']),
    `Organization @type "${node['@type']}" is not an Organization type`
  );
  require(isSiteUrl(node['@id']), 'Organization @id must be an absolute site URL');
  require(typeof node.name === 'string' && node.name.trim(), 'Organization must have a name');
  require(isSiteUrl(node.url), 'Organization url must be an absolute site URL');
  require(typeof node.telephone === 'string' && node.telephone.trim(), 'Organization must have a telephone');

  const logo = node.logo;
  const logoUrl = typeof logo === 'string' ? logo : logo && logo.url;
  require(isSiteUrl(logoUrl), 'Organization logo must be an absolute site URL');

  const address = node.address;
  require(address && address['@type'] === 'PostalAddress', 'Organization address must be a PostalAddress');
  if (address) {
    require(typeof address.addressLocality === 'string' && address.addressLocality.trim(), 'PostalAddress needs addressLocality');
    require(typeof address.addressRegion === 'string' && address.addressRegion.trim(), 'PostalAddress needs addressRegion');
    require(typeof address.addressCountry === 'string' && address.addressCountry.trim(), 'PostalAddress needs addressCountry');
  }
}

test('standalone page JSON-LD meets Schema.org requirements', () => {
  const problems = [];

  for (const key of Object.keys(SEO_MAP)) {
    const file = pageFile(key);
    if (!file) {
      problems.push(`${key}: no prerendered page`);
      continue;
    }

    const html = fs.readFileSync(file, 'utf8');
    const nodes = nodesFromHtml(html);

    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleTag ? decodeText(titleTag[1]) : null;
    if (!pageTitle) {
      problems.push(`${key}: page has no <title>`);
    } else if (pageTitle !== SEO_MAP[key].title) {
      problems.push(`${key}: page title "${pageTitle}" does not match the map title "${SEO_MAP[key].title}"`);
    }

    const canonical = canonicalOf(html);
    if (!canonical) {
      problems.push(`${key}: page has no canonical URL`);
      continue;
    }

    const organizations = nodes.filter(node =>
      ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type'])
    );
    if (organizations.length !== 1) {
      problems.push(`${key}: expected exactly one Organization node, found ${organizations.length}`);
    } else {
      validateOrganization(organizations[0], problems, `${key} page`);
    }

    const breadcrumbs = nodes.filter(node => node['@type'] === 'BreadcrumbList');
    if (key === '/') {
      // The homepage is a top-level page; a one-level breadcrumb adds nothing.
      if (breadcrumbs.length) problems.push('/: homepage should not carry a breadcrumb');
    } else if (breadcrumbs.length !== 1) {
      problems.push(`${key}: expected exactly one BreadcrumbList, found ${breadcrumbs.length}`);
    } else {
      const name = breadcrumbs[0].itemListElement?.[breadcrumbs[0].itemListElement.length - 1]?.name;
      validateBreadcrumb(breadcrumbs[0], { url: canonical, name }, problems, `${key} page`);

      const mapNodes = nodesFromSchema(SEO_MAP[key].schema);
      const mapBreadcrumb = mapNodes.find(node => node['@type'] === 'BreadcrumbList');
      if (!mapBreadcrumb) {
        problems.push(`${key}: the SEO map schema has no BreadcrumbList for client navigation`);
      } else {
        validateBreadcrumb(mapBreadcrumb, { url: canonical, name }, problems, `${key} map`);
        const pageItems = breadcrumbs[0].itemListElement.map(({ position, name: itemName, item }) => ({ position, name: itemName, item }));
        const mapItems = mapBreadcrumb.itemListElement.map(({ position, name: itemName, item }) => ({ position, name: itemName, item }));
        if (JSON.stringify(mapItems) !== JSON.stringify(pageItems)) {
          problems.push(`${key}: map breadcrumb does not match the prerendered breadcrumb`);
        }
      }
    }
  }

  assert.deepEqual(problems, [], `Standalone structured data drift:\n${problems.join('\n')}`);
});
