#!/usr/bin/env node
'use strict';

// Every indexable page needs exactly one meta description in <head>, long
// enough to survive Bing's snippet and short enough that it is not truncated.
// Bing shows roughly 120-155 characters, so a missing, duplicated or out of
// band description fails here before Bing Webmaster Tools reports it.

const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SITE_ROOT = path.join(__dirname, '..', 'site');
const MIN_LENGTH = 120;
const MAX_LENGTH = 155;
const MIN_INDEXABLE_PAGES = 30;

function pages() {
  const found = [];
  const walk = directory => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'assets' || entry.name === 'images') continue;
        walk(file);
      } else if (entry.name.endsWith('.html')) {
        found.push(file);
      }
    }
  };
  walk(SITE_ROOT);
  return found;
}

function label(file) {
  return path.relative(SITE_ROOT, file) || file;
}

// Only pages that may appear in search results are checked. A page with no
// robots meta is indexable by default; noindex pages are deliberately skipped.
function isIndexable(document) {
  const robots = document.querySelector('meta[name="robots"]');
  if (!robots) return true;
  const value = (robots.getAttribute('content') || '').toLowerCase();
  if (!value.trim()) return true;
  if (/\b(noindex|none)\b/.test(value)) return false;
  return /\bindex\b/.test(value) && /\bfollow\b/.test(value);
}

function inspect(file) {
  const html = fs.readFileSync(file, 'utf8');
  const { document } = new JSDOM(html).window;

  if (!isIndexable(document)) return { skipped: true };

  const all = [...document.querySelectorAll('meta[name="description"]')];
  const inHead = document.head ? [...document.head.querySelectorAll('meta[name="description"]')] : [];

  if (all.length !== 1) {
    throw new Error(`${label(file)}: expected exactly 1 meta description, found ${all.length}`);
  }
  if (inHead.length !== 1) {
    throw new Error(`${label(file)}: the meta description must sit inside <head>`);
  }

  const content = (inHead[0].getAttribute('content') || '').replace(/\s+/g, ' ').trim();
  const length = content.length;
  if (!content) {
    throw new Error(`${label(file)}: meta description is empty`);
  }
  if (length < MIN_LENGTH) {
    throw new Error(`${label(file)}: meta description is ${length} characters, minimum is ${MIN_LENGTH}`);
  }
  if (length > MAX_LENGTH) {
    throw new Error(`${label(file)}: meta description is ${length} characters, maximum is ${MAX_LENGTH}`);
  }

  return { length };
}

function main() {
  const files = pages();
  const results = files.map(file => ({ file, ...inspect(file) }));
  const checked = results.filter(r => !r.skipped);
  const skipped = results.length - checked.length;

  if (checked.length < MIN_INDEXABLE_PAGES) {
    throw new Error(`only ${checked.length} indexable pages found; expected at least ${MIN_INDEXABLE_PAGES}`);
  }

  const lengths = checked.map(r => r.length).sort((a, b) => a - b);
  console.log(
    `Meta description OK: ${checked.length} indexable pages, each with exactly one head description ` +
      `(${lengths[0]}-${lengths[lengths.length - 1]} characters, allowed ${MIN_LENGTH}-${MAX_LENGTH}); ` +
      `${skipped} noindex pages skipped`
  );
}

try {
  main();
} catch (error) {
  console.error(`Meta description check failed: ${error.message}`);
  process.exitCode = 1;
}
