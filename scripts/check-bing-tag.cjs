#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SITE_URL = 'https://aeogeosearch.com/';
const EXPECTED = '2E167DAFE14DBC1C787CCF4F3D1D6ED9';
const TAG = `<meta name="msvalidate.01" content="${EXPECTED}" />`;
const SITE_ROOT = path.join(__dirname, '..', 'site');
const HOMEPAGE = path.join(SITE_ROOT, 'index.html');
const BING_XML = path.join(SITE_ROOT, 'BingSiteAuth.xml');
const ANALYTICS_SNIPPET = 'aeogeo-analytics.js';

// Every page that loads the analytics snippet is a page Bing has to verify.
function trackedPages() {
  const pages = [];
  const walk = directory => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.name.endsWith('.html')) {
        const html = fs.readFileSync(file, 'utf8');
        if (html.includes(ANALYTICS_SNIPPET)) pages.push({ file, html });
      }
    }
  };
  walk(SITE_ROOT);
  return pages;
}

// Parsed rather than string-matched: these pages omit optional tags like </body>,
// and some omit <head> entirely, so only the parser knows what lands in <head>.
function inspect(html, label) {
  const { document } = new JSDOM(html).window;

  const tags = [...document.querySelectorAll('meta[name="msvalidate.01"]')];
  if (tags.length !== 1) {
    throw new Error(`${label}: expected exactly 1 msvalidate.01 tag, found ${tags.length}`);
  }

  const headTags = [...document.head.querySelectorAll('meta[name="msvalidate.01"]')];
  if (headTags.length !== 1) {
    throw new Error(`${label}: msvalidate.01 must sit inside <head>`);
  }

  const content = tags[0].getAttribute('content');
  if (content !== EXPECTED) {
    throw new Error(`${label}: msvalidate.01 content is "${content}", expected ${EXPECTED}`);
  }

  const raw = (html.match(/msvalidate\.01/gi) || []).length;
  if (raw !== 1) {
    throw new Error(`${label}: expected exactly 1 msvalidate.01 occurrence in the source, found ${raw}`);
  }

  return headTags[0].outerHTML;
}

function inspectXml(xml, label) {
  if (!/<users\b[^>]*>[\s\S]*<\/users>/i.test(xml)) throw new Error(`${label}: no <users> root found`);
  if (!new RegExp(`<user>${EXPECTED}</user>`).test(xml)) throw new Error(`${label}: XML does not contain ${EXPECTED}`);
  if ((xml.match(/<user\b/gi) || []).length !== 1) throw new Error(`${label}: expected exactly 1 <user> entry`);
}

function addTag(html) {
  if (/msvalidate\.01/i.test(html)) return html;

  const googleTag = /<meta\b[^>]*\bname\s*=\s*["']?google-site-verification["']?[^>]*>/i;
  const googleMatch = html.match(googleTag);
  if (googleMatch) {
    const at = googleMatch.index + googleMatch[0].length;
    return `${html.slice(0, at)}\n${TAG}${html.slice(at)}`;
  }

  const head = html.match(/<head\b[^>]*>/i) || html.match(/<html\b[^>]*>/i);
  if (!head) throw new Error('no <head> or <html> element found');
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}\n${TAG}${html.slice(at)}`;
}

async function inspectProduction() {
  const response = await fetch(SITE_URL, {
    cache: 'no-store',
    redirect: 'follow',
    headers: { 'user-agent': 'AEO GEO rollback verification check' }
  });
  if (!response.ok) throw new Error(`${SITE_URL}: HTTP ${response.status}`);

  const tag = inspect(await response.text(), SITE_URL);
  console.log(`Production OK: ${response.url} -> ${tag}`);

  const xmlUrl = new URL('/BingSiteAuth.xml', SITE_URL);
  const xmlResponse = await fetch(xmlUrl, {
    cache: 'no-store',
    redirect: 'follow',
    headers: { 'user-agent': 'AEO GEO rollback verification check' }
  });
  if (!xmlResponse.ok) throw new Error(`${xmlUrl}: HTTP ${xmlResponse.status}`);
  inspectXml(await xmlResponse.text(), String(xmlUrl));
  console.log(`Production XML OK: ${xmlUrl}`);
}

(async () => {
  const write = process.argv.includes('--write');
  let html = fs.readFileSync(HOMEPAGE, 'utf8');

  if (write) {
    const next = addTag(html);
    if (next !== html) {
      fs.writeFileSync(HOMEPAGE, next);
      html = next;
      console.log(`Inserted Bing verification tag into ${HOMEPAGE}`);
    }
  }

  const tag = inspect(html, HOMEPAGE);
  inspectXml(fs.readFileSync(BING_XML, 'utf8'), BING_XML);
  console.log(`Local OK: ${HOMEPAGE} -> ${tag}`);
  console.log(`Local XML OK: ${BING_XML}`);

  const pages = trackedPages();
  if (pages.length < 10) {
    throw new Error(`only ${pages.length} pages load ${ANALYTICS_SNIPPET}; expected the analytics-tracked page set`);
  }
  for (const page of pages) inspect(page.html, page.file);
  console.log(`Local OK: ${pages.length} analytics pages each carry exactly one ${TAG}`);

  if (process.argv.includes('--production')) await inspectProduction();
})().catch(error => {
  console.error(`Bing verification check failed: ${error.message}`);
  process.exitCode = 1;
});
