'use strict';

/**
 * Every /resources and /learn article keeps the same link furniture, because
 * internal links between the guides and sourced external links are what make
 * the library useful to a reader and to a crawler:
 *
 *   - one related-reading block [data-aeogeo-related] holding at least three
 *     internal links, each one resolving to a page on the site
 *   - one sources block [data-aeogeo-sources] holding at least three external
 *     links
 *   - every external link in the article marked rel="nofollow", so a citation
 *     never passes ranking signals by accident
 *
 * A new article is picked up from the folder, so it cannot ship without the
 * blocks, and an edit that deletes them fails ci:site instead of going quiet.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');

// Netlify rewrites friendly URLs (/services/) onto the real file (/services.html).
const rewrites = new Set();
for (const line of fs.readFileSync(path.join(SITE, '_redirects'), 'utf8').split('\n')) {
  const parts = line.trim().split(/\s+/);
  if (!parts[0] || parts[0].startsWith('#')) continue;
  rewrites.add(parts[0]);
  rewrites.add(parts[0].replace(/\/$/, ''));
}

function articleFiles() {
  const files = [];
  const resources = path.join(SITE, 'resources');
  for (const entry of fs.readdirSync(resources, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const index = path.join(resources, entry.name, 'index.html');
    if (fs.existsSync(index)) files.push(index);
  }
  const library = path.join(SITE, 'knowledge-library');
  for (const entry of fs.readdirSync(library, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.html')) files.push(path.join(library, entry.name));
  }
  return files.sort();
}

// Returns the file a site-absolute link points at, or null when none exists.
function resolveInternal(href) {
  const bare = href.split('#')[0].split('?')[0];
  if (!bare.startsWith('/')) return null;
  const direct = path.join(SITE, bare);
  const candidates = bare.endsWith('/')
    ? [path.join(direct, 'index.html')]
    : [direct, direct + '.html', path.join(direct, 'index.html')];
  const file = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  if (file) return file;
  return rewrites.has(bare) || rewrites.has(bare.replace(/\/$/, '')) ? direct : null;
}

function anchorsOf(file) {
  if (!file.endsWith('.html') || !fs.existsSync(file)) return null;
  const $ = load(fs.readFileSync(file, 'utf8'));
  const ids = new Set();
  $('[id]').each((i, el) => ids.add($(el).attr('id')));
  $('a[name]').each((i, el) => ids.add($(el).attr('name')));
  return ids;
}

const articles = articleFiles().map((file) => ({
  file,
  relative: path.relative(SITE, file).split(path.sep).join('/'),
  $: load(fs.readFileSync(file, 'utf8')),
}));

test('the article folders hold the guides the library promises', () => {
  assert.ok(articles.length >= 20, `expected the resource and library articles, found ${articles.length}`);
});

test('every article keeps one related-reading block with three working internal links', () => {
  const problems = [];

  for (const { relative, $ } of articles) {
    const block = $('[data-aeogeo-related]');
    if (block.length !== 1) {
      problems.push(`${relative}: expected one [data-aeogeo-related] block, found ${block.length}`);
      continue;
    }

    const links = block.find('a[href]').toArray();
    const internal = links.filter((el) => $(el).attr('href').startsWith('/'));
    if (internal.length < 3) {
      problems.push(`${relative}: related block has ${internal.length} internal links, needs 3`);
    }

    for (const el of internal) {
      const href = $(el).attr('href');
      const target = resolveInternal(href);
      if (!target) {
        problems.push(`${relative}: related link ${href} goes nowhere`);
        continue;
      }
      const fragment = href.split('#')[1];
      if (fragment) {
        const ids = anchorsOf(target);
        if (ids && !ids.has(decodeURIComponent(fragment))) {
          problems.push(`${relative}: related link ${href} points at a missing anchor`);
        }
      }
    }
  }

  assert.deepEqual(problems, [], `Related-reading gaps:\n${problems.join('\n')}`);
});

test('every article keeps one sources block with three external links', () => {
  const problems = [];

  for (const { relative, $ } of articles) {
    const block = $('[data-aeogeo-sources]');
    if (block.length !== 1) {
      problems.push(`${relative}: expected one [data-aeogeo-sources] block, found ${block.length}`);
      continue;
    }

    const external = block.find('a[href^="http"]').toArray();
    if (external.length < 3) {
      problems.push(`${relative}: sources block has ${external.length} external links, needs 3`);
    }

    for (const el of external) {
      const href = $(el).attr('href');
      if (!/^https:\/\//i.test(href)) problems.push(`${relative}: source ${href} is not a full https URL`);
    }
  }

  assert.deepEqual(problems, [], `Sources gaps:\n${problems.join('\n')}`);
});

test('every external link in an article is nofollow', () => {
  const problems = [];

  for (const { relative, $ } of articles) {
    const article = $('article');
    if (!article.length) {
      problems.push(`${relative}: no <article> element to check`);
      continue;
    }

    const external = article.find('a[href^="http"]').toArray();
    for (const el of external) {
      const href = $(el).attr('href');
      const rel = ($(el).attr('rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!rel.includes('nofollow')) {
        problems.push(`${relative}: external link ${href.slice(0, 70)} is missing rel="nofollow"`);
      }
    }
  }

  assert.deepEqual(problems, [], `External link gaps:\n${problems.join('\n')}`);
});
