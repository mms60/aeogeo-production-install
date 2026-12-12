#!/usr/bin/env node
'use strict';
// Keeps the four structured-data signals an AI-visibility audit asks for on
// every public page, without ever writing a second copy of a node that page
// already has:
//   1. Organization with name, url, logo, sameAs and contactPoint
//   2. BreadcrumbList describing the page's place in the hierarchy
//   3. a Person author (name, url + sameAs) for E-E-A-T
//   4. SoftwareApplication for tool pages, HowTo for step-by-step guides
//   5. FAQPage for the AEOM page's visible question-and-answer section
//
// Existing nodes are patched in place (an Organization node only gains the
// fields it is missing, and the SEO-map pages keep their own breadcrumbs and
// article authors), so the generated output stays valid Schema.org and the
// "exactly one Organization / one BreadcrumbList" rule in
// tests/standalone-structured-data.test.cjs keeps holding.
//
// Each page carries ONE brand node, typed ProfessionalService. That is a
// LocalBusiness subtype (and therefore an Organization), so the business
// location properties (`address`, `geo`, `priceRange`) are valid on it without
// a second LocalBusiness node that the one-Organization rule would count.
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
  '/business-listing-builder/': { free: false, lowPrice: '67', highPrice: '497' },
};

// The brand node is a ProfessionalService on every page: a LocalBusiness
// subtype, so `geo` and `priceRange` are valid on it, and still an Organization
// for consumers that resolve subtypes. Only one Organization-type node is
// emitted, which is what tests/standalone-structured-data.test.cjs checks.
const BRAND_TYPE = 'ProfessionalService';
const LOCAL_BUSINESS_ID = `${ORIGIN}/#localbusiness`;
const ORGANIZATION = {
  '@type': BRAND_TYPE,
  '@id': `${ORIGIN}/#organization`,
  name: 'AEO GEO Search',
  url: HOME,
  logo: `${ORIGIN}/images/aeogeo-header-logo.png`,
  image: `${ORIGIN}/images/bg-ai-circles.webp`,
  email: 'aeogeosearch@atomicmail.io',
  telephone: '+1-469-905-2836',
  priceRange: '$49-$4,500+',
  geo: { '@type': 'GeoCoordinates', latitude: 33.1675, longitude: -96.7266 },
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

const PERSON = {
  '@type': 'Person',
  '@id': `${ORIGIN}/about#founder`,
  name: 'Michelle S.',
  jobTitle: 'Founder',
  url: `${ORIGIN}/about`,
  // The site publishes no personal profile page, so sameAs points at the
  // public profiles the founder runs. Replace with a personal profile
  // (LinkedIn, X) when one exists.
  sameAs: [...ORGANIZATION.sameAs],
  image: `${ORIGIN}/images/michelle-smith.jpg`,
  description: 'Founder of AEO GEO Search with 15 years of digital marketing experience.',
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

function faqNode(html, canonical) {
  const start = html.search(/<section\b[^>]*\bid=["']?faq["']?/i);
  if (start === -1) return null;
  const end = html.indexOf('</section>', start);
  if (end === -1) return null;
  const section = html.slice(start, end);
  const questions = [];
  for (const match of section.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/gi)) {
    const inner = match[1];
    const summary = inner.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
    if (!summary) continue;
    const name = decode(summary[1]);
    const text = decode(inner.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/i, '').replace(/<\/(?:p|div|li)>/gi, ' '));
    if (!name || !text) continue;
    questions.push({
      '@type': 'Question',
      name,
      acceptedAnswer: { '@type': 'Answer', text },
    });
  }
  if (!questions.length) return null;
  return {
    '@type': 'FAQPage',
    '@id': `${canonical}#faq`,
    url: canonical,
    mainEntity: questions,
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
          offers: {
            '@type': 'AggregateOffer',
            lowPrice: config.lowPrice || '49',
            highPrice: config.highPrice || '1500',
            priceCurrency: 'USD',
          },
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

// Older output put the location on a second LocalBusiness node and linked it
// from the brand node's `location`. Keep exactly one Organization-type node:
// fold the location properties onto the brand node and drop the extra node, so
// the page no longer declares the same business twice.
function mergeLocationNode(html) {
  let changed = false;
  for (;;) {
    const block = parseBlocks(html).find((candidate) => {
      try {
        const data = JSON.parse(candidate.body);
        const graph = data['@graph'] || [data];
        const place = graph.find((node) => node && node['@id'] === LOCAL_BUSINESS_ID);
        const brand = graph.find((node) => node && ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']) && node['@id'] !== LOCAL_BUSINESS_ID);
        // Only the leftover node, a brand node that still links it, or a brand
        // node carrying an outdated published price range needs a rewrite.
        // Once the range matches, the pass terminates.
        return Boolean(place || (brand && (brand.location || brand.priceRange !== ORGANIZATION.priceRange)));
      } catch {
        return false;
      }
    });
    if (!block) break;

    let data = JSON.parse(block.body);
    // A block can be a bare node rather than a @graph; adding to the temporary
    // [data] array would silently drop changes, so wrap the document first.
    if (!Array.isArray(data['@graph'])) {
      data = { '@context': data['@context'] || 'https://schema.org', '@graph': [data] };
    }
    const graph = data['@graph'];
    const brand = graph.find((node) => node && ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']) && node['@id'] !== LOCAL_BUSINESS_ID);
    const placeIndex = graph.findIndex((node) => node && node['@id'] === LOCAL_BUSINESS_ID);
    const place = placeIndex === -1 ? null : graph[placeIndex];
    if (brand) {
      for (const key of ['geo', 'address']) {
        if (!brand[key] && place && place[key]) brand[key] = place[key];
        if (!brand[key] && ORGANIZATION[key]) brand[key] = JSON.parse(JSON.stringify(ORGANIZATION[key]));
      }
      // Every page's brand node must publish the same range, even when an
      // older block already carries a value. Do not preserve stale ranges.
      if (brand.priceRange !== ORGANIZATION.priceRange) {
        brand.priceRange = ORGANIZATION.priceRange;
      }
      // `location` is a Place reference; the brand node now owns the location
      // itself, so a self-reference (or one to the removed node) must go.
      if (brand.location) delete brand.location;
    }
    if (placeIndex !== -1) graph.splice(placeIndex, 1);

    const pretty = block.body.includes('\n');
    const body = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    html = html.slice(0, block.start) + block.raw.replace(block.body, body) + html.slice(block.end);
    changed = true;
  }
  return { html, changed };
}

function patchOrganizations(html, brandType = BRAND_TYPE) {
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
      if (node['@id'] === LOCAL_BUSINESS_ID) continue;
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

// The founder node is repeated in the head block and as each article's author.
// Every copy shares one @id, so every copy gains the same url and sameAs
// profiles; a Person without them cannot be matched to a real entity.
function patchPersons(html) {
  let changed = false;
  for (const block of parseBlocks(html)) {
    let data;
    try {
      data = JSON.parse(block.body);
    } catch {
      continue;
    }
    let touched = false;
    const visit = (node) => {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (!node || typeof node !== 'object') return;
      if (node['@type'] === 'Person' && node['@id'] === PERSON['@id']) {
        if (!node.url) {
          node.url = PERSON.url;
          touched = true;
        }
        if (!node.sameAs || !node.sameAs.length) {
          node.sameAs = [...PERSON.sameAs];
          touched = true;
        }
      }
      for (const key of Object.keys(node)) {
        if (key !== '@context') visit(node[key]);
      }
    };
    visit(data['@graph'] || data);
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
  html = mergeLocationNode(html).html;
  html = patchOrganizations(html, BRAND_TYPE).html;
  html = patchPersons(html).html;
  html = patchBreadcrumbs(html, canonical, name).html;
  const nodes = nodesOf(parseBlocks(html));
  const add = [];

  if (!nodes.some((node) => ['Organization', 'ProfessionalService', 'LocalBusiness'].includes(node['@type']))) {
    add.push(JSON.parse(JSON.stringify(ORGANIZATION)));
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
  if (url === `${ORIGIN}/what-is-aeom` && !nodes.some((node) => node['@type'] === 'FAQPage')) {
    const faq = faqNode(html, canonical);
    if (faq) add.push(faq);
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
