'use strict';

/**
 * The four structured-data signals an AI-visibility audit asks for, checked on
 * every public page:
 *   - one Organization node with name, url, logo, sameAs and contactPoint
 *   - one BreadcrumbList that ends on the page's canonical URL (none on home)
 *   - a Person author with a name and a url
 *   - SoftwareApplication on tool pages, HowTo on step-by-step guides
 *
 * tests/standalone-structured-data.test.cjs already validates the SEO-map
 * pages in depth; this covers the whole public site and the fields that audit
 * names, so a page cannot ship with the schema half-filled.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const HOME = 'https://aeogeosearch.com/';

// Both lists come from the generator itself, so a page added there cannot be
// silently skipped here (or checked here and missed there).
const { PRIVATE_PAGES: GENERATOR_PRIVATE_PAGES, TOOL_PAGES: GENERATOR_TOOL_PAGES } = require('../scripts/build-schema.mjs');

const PRIVATE_PAGES = new Set(GENERATOR_PRIVATE_PAGES);
const TOOL_PAGES = GENERATOR_TOOL_PAGES;
const HOW_TO = /knowledge-library\/how-to-/;

function walk(dir = SITE, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.name.endsWith('.html')) acc.push(full);
  }
  return acc;
}

const pages = walk()
  .map((file) => ({ file, relative: path.relative(SITE, file).split(path.sep).join('/') }))
  .filter((page) => !PRIVATE_PAGES.has(page.relative))
  .map((page) => {
    const html = fs.readFileSync(page.file, 'utf8');
    const nodes = [];
    const errors = [];
    for (const match of html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const data = JSON.parse(match[1]);
        for (const node of data['@graph'] || [data]) if (node && typeof node === 'object') nodes.push(node);
      } catch (error) {
        errors.push(`${page.relative}: invalid JSON-LD (${error.message})`);
      }
    }
    const canonicalTag = html.match(/<link\b[^>]*\brel=["']?canonical["']?[^>]*>/i);
    const canonical = canonicalTag ? (canonicalTag[0].match(/\bhref=["']?([^"'\s>]+)/i) || [])[1] : undefined;
    return { ...page, html, nodes, errors, canonical };
  });

const isOrg = (node) => ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']);
// The business location node is a LocalBusiness on purpose: priceRange and geo
// are Place/LocalBusiness properties, so the Organization must not carry them.
const LOCAL_BUSINESS_ID = 'https://aeogeosearch.com/#localbusiness';
const isBrandOrg = (node) => isOrg(node) && node['@id'] !== LOCAL_BUSINESS_ID;

test('every public page carries the four structured-data signals', () => {
  const problems = [...pages.flatMap((page) => page.errors)];

  for (const page of pages) {
    const organizations = page.nodes.filter(isBrandOrg);
    if (organizations.length !== 1) {
      problems.push(`${page.relative}: expected one Organization, found ${organizations.length}`);
    } else {
      const org = organizations[0];
      if (!org.name) problems.push(`${page.relative}: Organization has no name`);
      if (!org.url) problems.push(`${page.relative}: Organization has no url`);
      if (!org.logo) problems.push(`${page.relative}: Organization has no logo`);
      if (!Array.isArray(org.sameAs) || !org.sameAs.length) problems.push(`${page.relative}: Organization has no sameAs profiles`);
      const points = Array.isArray(org.contactPoint) ? org.contactPoint : org.contactPoint ? [org.contactPoint] : [];
      if (!points.length) problems.push(`${page.relative}: Organization has no contactPoint`);
      for (const point of points) {
        if (!point.telephone && !point.email) problems.push(`${page.relative}: contactPoint needs a telephone or email`);
        if (!point.contactType) problems.push(`${page.relative}: contactPoint needs a contactType`);
      }
      // schema.org defines priceRange on LocalBusiness and geo on Place; a node
      // typed Organization may not carry them (the validator reports
      // UNKNOWN_FIELD), so they belong on the linked LocalBusiness node.
      // A LocalBusiness subtype (the studio page is a ProfessionalService) is
      // allowed to carry both; only a plain Organization is not.
      const misplaced = org['@type'] === 'Organization' ? ['priceRange', 'geo'].filter((key) => org[key]) : [];
      if (misplaced.length) problems.push(`${page.relative}: Organization must not carry ${misplaced.join('/')}; move it to ${LOCAL_BUSINESS_ID}`);
      if (org['@type'] === 'Organization') {
        const place = page.nodes.find((node) => node['@id'] === LOCAL_BUSINESS_ID);
        if (!place) {
          problems.push(`${page.relative}: Organization does not link a LocalBusiness location node`);
        } else {
          if (place['@type'] !== 'LocalBusiness') problems.push(`${page.relative}: the location node must be a LocalBusiness, found ${place['@type']}`);
          if (!place.geo) problems.push(`${page.relative}: the location node has no geo`);
          if (!place.priceRange) problems.push(`${page.relative}: the location node has no priceRange`);
          if (!place.address) problems.push(`${page.relative}: the location node has no address`);
          if (!org.location || org.location['@id'] !== LOCAL_BUSINESS_ID) problems.push(`${page.relative}: Organization.location must point at the location node`);
        }
      }
    }

    // isPartOf only accepts a CreativeWork: pointing it at the Organization (or a
    // Person) is what the validator reports as INVALID_OBJECT, and pointing it at
    // an @id no node on the page defines silently dangles.
    const nodesById = new Map(page.nodes.filter((node) => node['@id']).map((node) => [node['@id'], node]));
    for (const node of page.nodes) {
      const reference = node.isPartOf;
      if (!reference || typeof reference !== 'object' || !reference['@id']) continue;
      const target = nodesById.get(reference['@id']);
      if (!target) {
        problems.push(`${page.relative}: ${node['@type']}.isPartOf points at ${reference['@id']}, which no node on the page defines`);
      } else if (isOrg(target) || target['@type'] === 'Person') {
        problems.push(`${page.relative}: ${node['@type']}.isPartOf points at ${target['@type']} ${reference['@id']}; isPartOf needs a CreativeWork`);
      }
    }

    const breadcrumbs = page.nodes.filter((node) => node['@type'] === 'BreadcrumbList');
    if (page.relative === 'index.html') {
      if (breadcrumbs.length) problems.push('index.html: the homepage should not carry a breadcrumb');
    } else if (breadcrumbs.length !== 1) {
      problems.push(`${page.relative}: expected one BreadcrumbList, found ${breadcrumbs.length}`);
    } else {
      const items = breadcrumbs[0].itemListElement || [];
      if (items.length < 2) problems.push(`${page.relative}: breadcrumb needs at least two levels`);
      items.forEach((item, index) => {
        if (item.position !== index + 1) problems.push(`${page.relative}: breadcrumb level ${index + 1} has position ${item.position}`);
        if (!item.name) problems.push(`${page.relative}: breadcrumb level ${index + 1} has no name`);
        if (!/^https:\/\/aeogeosearch\.com\//.test(item.item || '')) {
          problems.push(`${page.relative}: breadcrumb level ${index + 1} needs an absolute site URL`);
        }
      });
      const last = items[items.length - 1];
      if (last && page.canonical && last.item !== page.canonical) {
        problems.push(`${page.relative}: breadcrumb ends on ${last.item} instead of the canonical ${page.canonical}`);
      }
    }

    const people = page.nodes.filter((node) => node['@type'] === 'Person');
    if (!people.length) problems.push(`${page.relative}: no Person author`);
    for (const person of people) {
      if (!person.name) problems.push(`${page.relative}: Person has no name`);
      if (!/^https:\/\/aeogeosearch\.com\//.test(person.url || '')) problems.push(`${page.relative}: Person needs an absolute site url`);
    }

    const urlPath = page.canonical ? page.canonical.slice('https://aeogeosearch.com'.length) : '';
    const apps = page.nodes.filter((node) => node['@type'] === 'SoftwareApplication' || node['@type'] === 'WebApplication');
    if (Object.hasOwn(TOOL_PAGES, urlPath) && !apps.length) problems.push(`${page.relative}: tool page has no SoftwareApplication schema`);

    const howTos = page.nodes.filter((node) => node['@type'] === 'HowTo');
    if (HOW_TO.test(page.relative)) {
      if (howTos.length !== 1) {
        problems.push(`${page.relative}: expected one HowTo, found ${howTos.length}`);
      } else {
        const steps = howTos[0].step || [];
        if (steps.length < 2) problems.push(`${page.relative}: HowTo needs at least two steps`);
        steps.forEach((step, index) => {
          if (step['@type'] !== 'HowToStep') problems.push(`${page.relative}: HowTo step ${index + 1} is not a HowToStep`);
          if (step.position !== index + 1) problems.push(`${page.relative}: HowTo step ${index + 1} has position ${step.position}`);
          if (!step.name) problems.push(`${page.relative}: HowTo step ${index + 1} has no name`);
        });
      }
    }
  }

  assert.deepEqual(problems, [], `Structured-data gaps:\n${problems.join('\n')}`);
});

// Google's Merchant listings report rejects a Product that has no image or
// whose Offer omits shippingDetails/hasMerchantReturnPolicy; the Directory
// Listing Kit was flagged for exactly those fields. npm run build:site runs
// this file through ci:site, so a Product cannot ship without them.
test('every Product node carries the Merchant listing fields', () => {
  const problems = [];
  const imageUrl = (image) => (typeof image === 'string' ? image : image && image.url);
  const isSiteImage = (image) => /^https:\/\/aeogeosearch\.com\//.test(imageUrl(image) || '');

  for (const page of pages) {
    for (const product of page.nodes.filter((node) => node['@type'] === 'Product')) {
      const label = `${page.relative}: Product ${product.name || product['@id'] || '(unnamed)'}`;
      const images = Array.isArray(product.image) ? product.image : product.image ? [product.image] : [];
      if (!images.length) problems.push(`${label} has no image`);
      else if (!images.some(isSiteImage)) problems.push(`${label} image needs an absolute site URL`);

      const offers = Array.isArray(product.offers) ? product.offers : product.offers ? [product.offers] : [];
      if (!offers.length) {
        problems.push(`${label} has no offers`);
        continue;
      }
      for (const offer of offers) {
        if (!offer.shippingDetails || typeof offer.shippingDetails !== 'object') {
          problems.push(`${label} Offer has no shippingDetails`);
        }
        if (!offer.hasMerchantReturnPolicy || typeof offer.hasMerchantReturnPolicy !== 'object') {
          problems.push(`${label} Offer has no hasMerchantReturnPolicy`);
        }
      }
    }
  }

  assert.deepEqual(problems, [], `Merchant listing gaps:\n${problems.join('\n')}`);
});

test('the generated schema block matches scripts/build-schema.mjs', () => {
  const { execFileSync } = require('node:child_process');
  const result = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-schema.mjs'), '--check'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(result, /pages carry Organization, breadcrumbs, author and tool schema/);
});

// The published business range spans the cheapest paid service through the
// highest published B2B starting rate. Keep this literal in sync with the
// offers on /pricing; it is deliberately independent of the generator so a
// silent change to the generator cannot update both sides of the comparison.
const PUBLISHED_PRICE_RANGE = '$49-$4,500+';

test('the homepage and every generated page publish the same price range', () => {
  const problems = [];
  let pagesWithOrganizations = 0;

  for (const file of walk()) {
    const relative = path.relative(SITE, file).split(path.sep).join('/');
    const html = fs.readFileSync(file, 'utf8');
    const nodes = [];

    for (const match of html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const data = JSON.parse(match[1]);
        for (const node of data['@graph'] || [data]) if (node && typeof node === 'object') nodes.push(node);
      } catch (error) {
        problems.push(`${relative}: invalid JSON-LD (${error.message})`);
      }
    }

    const organizations = nodes.filter((node) => node && ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']));
    if (!organizations.length) continue;
    pagesWithOrganizations += 1;

    const brand = organizations.find((node) => node['@id'] !== LOCAL_BUSINESS_ID);
    if (relative === 'index.html' && !brand) {
      problems.push('index.html: homepage ProfessionalService node is missing');
    }

    // A range may only be the published one, wherever it appears. This catches
    // a stale value on any duplicated organization or location node.
    for (const node of organizations) {
      if (node.priceRange !== undefined && node.priceRange !== PUBLISHED_PRICE_RANGE) {
        problems.push(`${relative}: ${node['@type']} priceRange is ${JSON.stringify(node.priceRange)}, expected ${JSON.stringify(PUBLISHED_PRICE_RANGE)}`);
      }
    }

    if (!brand) continue;
    if (brand['@type'] === 'Organization') {
      // A plain Organization may not carry priceRange; its linked location
      // node is the one that must publish the range.
      const place = organizations.find((node) => node['@id'] === LOCAL_BUSINESS_ID);
      if (!place || place.priceRange !== PUBLISHED_PRICE_RANGE) {
        problems.push(`${relative}: LocalBusiness priceRange must be ${JSON.stringify(PUBLISHED_PRICE_RANGE)}`);
      }
    } else if (brand.priceRange !== PUBLISHED_PRICE_RANGE) {
      problems.push(`${relative}: ${brand['@type']} priceRange must be ${JSON.stringify(PUBLISHED_PRICE_RANGE)}`);
    }
  }

  if (!pagesWithOrganizations) problems.push('no page with organization schema was found');

  assert.deepEqual(problems, [], `Price-range drift:\n${problems.join('\n')}`);
});
