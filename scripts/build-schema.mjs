#!/usr/bin/env node
'use strict';
// Keeps the four structured-data signals an AI-visibility audit asks for on
// every public page, without ever writing a second copy of a node that page
// already has:
//   1. Organization with name, url, logo, sameAs and contactPoint
//   2. BreadcrumbList describing the page's place in the hierarchy
//   3. a Person author (name + url) for E-E-A-T
//   4. SoftwareApplication for tool pages, HowTo for step-by-step guides
//
// Existing nodes are patched in place (an Organization node only gains the
// fields it is missing, and the SEO-map pages keep their own breadcrumbs and
// article authors), so the generated output stays valid Schema.org and the
// "exactly one Organization / one BreadcrumbList" rule in
// tests/standalone-structured-data.test.cjs keeps holding.
//
// Usage: node scripts/build-schema.mjs          (write)
//        node scripts/build-schema.mjs --check  (verify, used in CI)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site');
const ORIGIN = 'https://aeogeosearch.com';
const HOME = `${ORIGIN}/`;
const START = '<!-- site-schema:start -->';
const END = '<!-- site-schema:end -->';
const checkOnly = process.argv.includes('--check');

// App shells, checkout and preview screens: no marketing schema, no index.
// Exported so tests read the same list instead of keeping a copy that drifts.
export const PRIVATE_PAGES = [
  '404.html',
  'account/index.html',
  'app/dashboard/index.html',
  'auth/callback/index.html',
  'login/index.html',
  'owner-billing-check/index.html',
  'owner-monthly-test/service-checkout/index.html',
  'owner-monthly-test/setup/index.html',
  'service-checkout/index.html',
  'ai-visibility-schema-studio/app/index.html',
  'competitor-intelligence/sample-preview.html',
  'content-decay/report/index.html',
  'geo-audit/run/index.html',
];

// Pages whose whole purpose is a tool. Pages that already ship a
// WebApplication node (itself a SoftwareApplication subtype) are left alone.
export const TOOL_PAGES = {
  '/quiz/': { free: true },
  '/geo-audit/': { free: true },
  '/ai-visibility-schema-studio': { free: false },
};

// Pages whose brand node is a local service business, so it carries `geo` (and
// `priceRange`). Those are Place/LocalBusiness properties: a plain Organization
// cannot claim them and validator.schema.org reports them as UNKNOWN_FIELD, so
// these pages keep the LocalBusiness subtype ProfessionalService instead. `geo`
// never appears on the Organization nodes of every other page.
export const LOCAL_BUSINESS_PAGES = new Set(['ai-visibility-schema-studio.html']);

// Literal Organization, not ProfessionalService: strict validators and
// auditors that match on the exact type only count "Organization". Pages in
// LOCAL_BUSINESS_PAGES override the type for their own brand node.
const ORGANIZATION = {
  '@type': 'Organization',
  '@id': `${ORIGIN}/#organization`,
  name: 'AEOGEO Search',
  url: HOME,
  logo: `${ORIGIN}/images/aeogeo-header-logo.png`,
  image: `${ORIGIN}/images/bg-ai-circles.webp`,
  email: 'aeogeosearch@atomicmail.io',
  telephone: '+1-469-905-2836',
  // The business location (address, geo, priceRange) lives on the LocalBusiness
  // node; a plain Organization may not carry priceRange or geo itself.
  location: { '@id': `${ORIGIN}/#localbusiness` },
  address: {
    '@type': 'PostalAddress',
    addressLocality: 'McKinney',
    addressRegion: 'TX',
    postalCode: '75072',
    addressCountry: 'US',
  },
  contactPoint: [
    {
      '@type': 'ContactPoint',
      contactType: 'customer service',
      telephone: '+1-469-905-2836',
      email: 'aeogeosearch@atomicmail.io',
      areaServed: 'US',
      availableLanguage: ['English'],
    },
  ],
  sameAs: [
    'https://www.facebook.com/aeogeosearch/',
    'https://www.instagram.com/aeogeo2027/',
    'https://share.google/C7xntNcfotkegVb3H',
  ],
};

// `priceRange` and `geo` are LocalBusiness/Place properties. A plain Organization
// cannot carry them, and validator.schema.org reports UNKNOWN_FIELD when it does,
// so the business location lives on its own LocalBusiness node and the brand node
// points at it with `location`. Pages typed as a LocalBusiness subtype already
// accept both and keep them in place.
const LOCAL_BUSINESS = {
  '@type': 'LocalBusiness',
  '@id': `${ORIGIN}/#localbusiness`,
  name: 'AEOGEO Search',
  url: HOME,
  telephone: '+1-469-905-2836',
  priceRange: '$49-$1500',
  address: {
    '@type': 'PostalAddress',
    addressLocality: 'McKinney',
    addressRegion: 'TX',
    postalCode: '75072',
    addressCountry: 'US',
  },
  geo: { '@type': 'GeoCoordinates', latitude: 33.1675, longitude: -96.7266 },
};

const PERSON = {
  '@type': 'Person',
  '@id': `${ORIGIN}/about#founder`,
  name: 'Michelle S.',
  jobTitle: 'Founder',
  url: `${ORIGIN}/about`,
  image: `${ORIGIN}/images/michelle-smith.jpg`,
  description: 'Founder of AEOGEO Search with 15 years of digital marketing experience.',
  worksFor: { '@id': `${ORIGIN}/#organization` },
};

function listPages(dir = SITE, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listPages(full, acc);
    else if (entry.name.endsWith('.html')) acc.push(full);
  }
  return acc;
}

const decode = (value) =>
  String(value)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

function slugToName(segment) {
  const words = segment.replace(/\.html$/, '').replace(/[-_]+/g, ' ').trim();
  return words.replace(/\b\w/g, (c) => c.toUpperCase());
}

function pageUrl(file) {
  const rel = path.relative(SITE, file).split(path.sep).join('/');
  if (rel === 'index.html') return HOME;
  if (rel.endsWith('/index.html')) return `${ORIGIN}/${rel.slice(0, -'index.html'.length)}`;
  return `${ORIGIN}/${rel.replace(/\.html$/, '')}`;
}

function canonicalOf(html, url) {
  const tag = (html.match(/<link\b[^>]*\brel=["']?canonical["']?[^>]*>/i) || [])[0];
  if (!tag) return url;
  const href = tag.match(/\bhref=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return (href && (href[1] || href[2] || href[3])) || url;
}

function pageName(html, url) {
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1 && decode(h1[1])) return decode(h1[1]);
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (title) {
    const first = decode(title[1]).split(/\s+[|·–—-]\s+/)[0];
    if (first) return first;
  }
  const last = url.replace(/\/$/, '').split('/').pop() || 'Home';
  return slugToName(last);
}

function metaDescription(html) {
  const tag = (html.match(/<meta\b[^>]*name=["']?description["']?[^>]*>/i) || [])[0];
  if (!tag) return undefined;
  const content = tag.match(/\bcontent=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return content ? decode(content[1] || content[2] || content[3]) : undefined;
}

function sectionCrumb(url) {
  const relative = url.startsWith(HOME) ? url.slice(HOME.length) : url.slice(ORIGIN.length + 1);
  if (relative.startsWith('resources/')) return { name: 'Resources', item: `${ORIGIN}/resources` };
  if (relative.startsWith('tools/')) return { name: 'Free DIY Tools', item: `${ORIGIN}/tools` };
  if (relative.startsWith('knowledge-library/')) return { name: 'Knowledge Library', item: `${ORIGIN}/learn` };
  return null;
}

function breadcrumbNode(url, canonical, name) {
  const items = [{ '@type': 'ListItem', position: 1, name: 'Home', item: HOME }];
  const section = sectionCrumb(url);
  if (section) items.push({ '@type': 'ListItem', position: 2, name: section.name, item: section.item });
  items.push({ '@type': 'ListItem', position: items.length + 1, name, item: canonical });
  return { '@type': 'BreadcrumbList', '@id': `${canonical}#breadcrumb`, itemListElement: items };
}

function howToNode(html, canonical, name, description) {
  const sections = [];
  const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2\b|<\/section>|<\/main>|$)/gi;
  for (const match of html.matchAll(heading)) {
    const stepName = decode(match[1]);
    if (!stepName || /^(faq|frequently asked|related|sources|key takeaways)/i.test(stepName)) continue;
    const paragraph = match[2].match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const text = paragraph ? decode(paragraph[1]).slice(0, 320) : '';
    sections.push({ stepName, text });
  }
  // Prefer the numbered steps an editor actually wrote; a numbered ordered list
  // is the next best source of real instructions. Section headings are only a
  // fallback, because most of them are context ("Quick Answer", "What is X?")
  // rather than steps.
  const numbered = sections.filter((section) => /^step\s*\d+\b/i.test(section.stepName));
  const lists = [...html.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)]
    .map((match) =>
      [...match[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
        .map((item) => decode(item[1]))
        .filter((text) => text.length > 8)
    )
    .filter((items) => items.length >= 3)
    .sort((a, b) => b.length - a.length);

  let chosen;
  if (numbered.length >= 3) {
    chosen = numbered.slice(0, 10).map((section) => ({ stepName: section.stepName, text: section.text }));
  } else if (lists.length) {
    chosen = lists[0].slice(0, 10).map((text) => ({
      stepName: text.length > 90 ? `${text.slice(0, 87).replace(/[\s,;:.]+$/, '')}...` : text,
      text: text.slice(0, 320),
    }));
  } else {
    chosen = sections.filter((section) => section.text).slice(0, 10);
  }
  if (chosen.length < 2) return null;
  return {
    '@type': 'HowTo',
    '@id': `${canonical}#howto`,
    name,
    ...(description ? { description } : {}),
    url: canonical,
    step: chosen.map((section, index) => ({
      '@type': 'HowToStep',
      position: index + 1,
      name: section.stepName,
      ...(section.text ? { text: section.text } : {}),
      url: `${canonical}#${section.stepName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
    })),
  };
}

function applicationNode(canonical, name, description, config) {
  return {
    '@type': 'SoftwareApplication',
    '@id': `${canonical}#software`,
    name,
    ...(description ? { description } : {}),
    url: canonical,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Any',
    ...(config.free
      ? { isAccessibleForFree: true, offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } }
      : {
          isAccessibleForFree: false,
          offers: { '@type': 'AggregateOffer', lowPrice: '49', highPrice: '1500', priceCurrency: 'USD' },
        }),
    publisher: { '@id': `${ORIGIN}/#organization` },
  };
}

function parseBlocks(html) {
  return [...html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (match) => ({ start: match.index, end: match.index + match[0].length, body: match[1], raw: match[0] })
  );
}

function nodesOf(blocks) {
  const nodes = [];
  for (const block of blocks) {
    let data;
    try {
      data = JSON.parse(block.body);
    } catch {
      continue;
    }
    for (const node of data['@graph'] || [data]) if (node && typeof node === 'object') nodes.push(node);
  }
  return nodes;
}

// Adds the fields the audit asks for to an Organization node that already
// exists, and leaves everything else in the block untouched.
// Move the location properties off an Organization brand node and onto the
// LocalBusiness node, adding or merging that node and linking it with `location`.
// Each pass re-reads the document, because rewriting one block shifts the offsets
// of the ones after it.
function relocatePlaceFields(html) {
  let changed = false;
  const LB_ID = LOCAL_BUSINESS['@id'];
  for (;;) {
    const block = parseBlocks(html).find((candidate) => {
      try {
        const data = JSON.parse(candidate.body);
        const graph = data['@graph'] || [data];
        const brand = graph.find((node) => node && node['@type'] === 'Organization');
        if (!brand) return false;
        const place = graph.find((node) => node && node['@id'] === LB_ID);
        // Every Organization page gets the location node, whether or not this
        // particular page still carries the properties to move onto it.
        return Boolean(
          !place ||
          place['@type'] !== 'LocalBusiness' ||
          !brand.location ||
          brand.location['@id'] !== LB_ID ||
          brand.geo ||
          brand.priceRange
        );
      } catch {
        return false;
      }
    });
    if (!block) break;

    let data = JSON.parse(block.body);
    // A block can be a bare node rather than a @graph; adding to the temporary
    // [data] array would silently drop the new node, so wrap the document first.
    if (!Array.isArray(data['@graph'])) {
      data = { '@context': data['@context'] || 'https://schema.org', '@graph': [data] };
    }
    const graph = data['@graph'];
    const brand = graph.find((node) => node && node['@type'] === 'Organization');
    let place = graph.find((node) => node && node['@id'] === LB_ID);
    if (!place) {
      place = JSON.parse(JSON.stringify(LOCAL_BUSINESS));
      graph.push(place);
    } else {
      place['@type'] = 'LocalBusiness';
      for (const key of ['name', 'url', 'telephone', 'address', 'geo', 'priceRange']) {
        if (!place[key]) place[key] = JSON.parse(JSON.stringify(LOCAL_BUSINESS[key]));
      }
    }
    if (brand.priceRange) {
      place.priceRange = brand.priceRange;
      delete brand.priceRange;
    }
    if (brand.geo) {
      place.geo = brand.geo;
      delete brand.geo;
    }
    if (!brand.location) brand.location = { '@id': LOCAL_BUSINESS['@id'] };

    const pretty = block.body.includes('\n');
    const body = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    html = html.slice(0, block.start) + block.raw.replace(block.body, body) + html.slice(block.end);
    changed = true;
  }
  return { html, changed };
}

function patchOrganizations(html, brandType = 'Organization') {
  let changed = false;
  const blocks = parseBlocks(html);
  for (const block of blocks) {
    let data;
    try {
      data = JSON.parse(block.body);
    } catch {
      continue;
    }
    const graph = data['@graph'] || [data];
    let touched = false;
    for (const node of graph) {
      if (!node || !['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type'])) continue;
      // The location node is a LocalBusiness on purpose; retyping it here is what
      // turned it into a second Organization and left `location` dangling.
      if (node['@id'] === LOCAL_BUSINESS['@id']) continue;
      if (node['@type'] !== brandType) {
        node['@type'] = brandType;
        touched = true;
      }
      if (!node['@id']) {
        node['@id'] = `${ORIGIN}/#organization`;
        touched = true;
      }
      if (!node.name) {
        node.name = ORGANIZATION.name;
        touched = true;
      }
      if (!node.url) {
        node.url = HOME;
        touched = true;
      }
      if (!node.logo) {
        node.logo = ORGANIZATION.logo;
        touched = true;
      }
      if (!node.image) {
        node.image = ORGANIZATION.image;
        touched = true;
      }
      if (!node.telephone) {
        node.telephone = ORGANIZATION.telephone;
        touched = true;
      }
      if (!node.email) {
        node.email = ORGANIZATION.email;
        touched = true;
      }
      if (!node.address) {
        node.address = { ...ORGANIZATION.address };
        touched = true;
      }
      if (!node.sameAs || !node.sameAs.length) {
        node.sameAs = [...ORGANIZATION.sameAs];
        touched = true;
      }
      if (!node.contactPoint || !node.contactPoint.length) {
        node.contactPoint = ORGANIZATION.contactPoint.map((point) => ({ ...point }));
        touched = true;
      }
    }
    if (!touched) continue;
    const pretty = block.body.includes('\n');
    const body = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    html = html.slice(0, block.start) + block.raw.replace(block.body, body) + html.slice(block.end);
    changed = true;
  }
  return { html, changed };
}

// A breadcrumb that ends on the parent page (the thanks screen did) tells AI
// models the wrong URL for the page, so the last level is corrected to the
// page's own canonical address.
function patchBreadcrumbs(html, canonical, name) {
  let changed = false;
  for (const block of parseBlocks(html)) {
    let data;
    try {
      data = JSON.parse(block.body);
    } catch {
      continue;
    }
    const graph = data['@graph'] || [data];
    let touched = false;
    for (const node of graph) {
      if (!node || node['@type'] !== 'BreadcrumbList' || !Array.isArray(node.itemListElement)) continue;
      const last = node.itemListElement[node.itemListElement.length - 1];
      if (!last || last.item === canonical) continue;
      last.item = canonical;
      last.name = name;
      touched = true;
    }
    if (!touched) continue;
    const pretty = block.body.includes('\n');
    const body = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    html = html.slice(0, block.start) + block.raw.replace(block.body, body) + html.slice(block.end);
    changed = true;
  }
  return { html, changed };
}

function markerBlock(nodes) {
  return `${START}\n<script type="application/ld+json">\n${JSON.stringify(
    { '@context': 'https://schema.org', '@graph': nodes },
    null,
    2
  )}\n</script>\n${END}`;
}

// The marker block is regenerated from scratch on every run, so the page's own
// schema (not our previous output) decides what still has to be added. Without
// this the script would add a node, then see it on the next run and remove the
// block again.
function stripMarker(html) {
  const start = html.indexOf(START);
  if (start === -1) return html;
  const end = html.indexOf(END, start);
  if (end === -1) return html;
  const lineStart = html.lastIndexOf('\n', start) + 1;
  const dropFrom = /^[ \t]*$/.test(html.slice(lineStart, start)) ? lineStart : start;
  const after = html[end + END.length] === '\n' ? end + END.length + 1 : end + END.length;
  return html.slice(0, dropFrom) + html.slice(after);
}

function expectedPage(file) {
  let html = stripMarker(fs.readFileSync(file, 'utf8'));
  const url = pageUrl(file);
  const canonical = canonicalOf(html, url);
  const name = pageName(html, url);
  const description = metaDescription(html);
  const brandType = LOCAL_BUSINESS_PAGES.has(path.relative(SITE, file).split(path.sep).join('/'))
    ? 'ProfessionalService'
    : 'Organization';

  html = patchOrganizations(html, brandType).html;
  html = relocatePlaceFields(html).html;
  html = patchBreadcrumbs(html, canonical, name).html;
  const nodes = nodesOf(parseBlocks(html));
  const add = [];

  if (!nodes.some((node) => ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']))) {
    add.push({ ...JSON.parse(JSON.stringify(ORGANIZATION)), '@type': brandType });
    // Marker-managed pages have their block stripped and rebuilt from these
    // constants, so the location node has to be emitted here as well.
    if (brandType === 'Organization') add.push(JSON.parse(JSON.stringify(LOCAL_BUSINESS)));
  }
  if (url !== HOME && !nodes.some((node) => node['@type'] === 'BreadcrumbList')) {
    add.push(breadcrumbNode(url, canonical, name));
  }
  if (!nodes.some((node) => node['@type'] === 'Person')) {
    add.push(JSON.parse(JSON.stringify(PERSON)));
  }
  const toolConfig = TOOL_PAGES[url.slice(ORIGIN.length) || '/'];
  if (toolConfig && !nodes.some((node) => node['@type'] === 'SoftwareApplication' || node['@type'] === 'WebApplication')) {
    add.push(applicationNode(canonical, name, description, toolConfig));
  }
  if (/knowledge-library\/how-to-/.test(url) && !nodes.some((node) => node['@type'] === 'HowTo')) {
    const howTo = howToNode(html, canonical, name, description);
    if (howTo) add.push(howTo);
  }

  if (add.length) {
    const block = markerBlock(add);
    // Some tool pages are minified documents with no explicit </head>, so the
    // block goes before the first element a browser would treat as body.
    const candidates = ['</head>', '<body', '<!-- site-header:start -->', '<header', '<main']
      .map((needle) => html.indexOf(needle))
      .filter((index) => index !== -1);
    if (!candidates.length) throw new Error(`${file}: no head, body or header to place the schema block`);
    const at = Math.min(...candidates);
    const separator = html.slice(0, at).endsWith('\n') ? '' : '  ';
    html = `${html.slice(0, at)}${separator}${block}\n${html.slice(at)}`;
  }
  return html;
}

function generate() {
  const files = listPages().filter((file) => !PRIVATE_PAGES.includes(path.relative(SITE, file).split(path.sep).join('/')));
  const drift = [];
  let written = 0;
  for (const file of files) {
    const before = fs.readFileSync(file, 'utf8');
    const after = expectedPage(file);
    if (before === after) continue;
    drift.push(path.relative(ROOT, file));
    if (!checkOnly) {
      fs.writeFileSync(file, after);
      written += 1;
    }
  }

  if (checkOnly) {
    if (drift.length) {
      console.error(`Structured data is out of date on ${drift.length} page(s). Run: node scripts/build-schema.mjs`);
      drift.forEach((file) => console.error(`  ${file}`));
      process.exit(1);
    }
    console.log(`schema: ${files.length} pages carry Organization, breadcrumbs, author and tool schema`);
  } else {
    console.log(`schema: updated ${written} of ${files.length} pages`);
  }
}

// Importing this module (the page-schema test does, for the lists above) must
// not rewrite the site, so only generate when it runs as a script.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) generate();
