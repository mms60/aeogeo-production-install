'use strict';
// Guard: every eyebrow label on the site is green and reads at one size.
// The colour and the type live in one rule in typography-consistency.css, so a
// page that adds a blue, grey or oversized kicker has to fail here first.

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {load} = require('cheerio');

const SITE = path.join(__dirname, '..', 'site');
const CSS = path.join(SITE, 'assets', 'typography-consistency.css');

function pages() {
  const found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['assets', 'images', 'downloads'].includes(entry.name)) walk(full);
      } else if (entry.name.endsWith('.html')) {
        found.push(full);
      }
    }
  })(SITE);
  return found;
}

// A kicker is the short line of capitalised text that sits right above a heading.
function kicker(prev, $) {
  const text = $(prev).text().replace(/\s+/g, ' ').trim();
  if (!text || text.length > 90) return null;
  const cls = String($(prev).attr('class') || '');
  if (!/(^|\s)uppercase(\s|$)/.test(cls)) return null;
  return {text, cls};
}

const NAMED = /(^|\s)(eyebrow|[a-z]+-eyebrow|badge-pill|kicker|tag|route-role|hr-card-number|kit-hero-card-label|ed-kicker|ss-kicker|bl-tier-kicker)(\s|$)/;
const TAILWIND = cls => /(^|\s)uppercase(\s|$)/.test(cls) && /(^|\s)text-royal-(300|400)(\s|$)/.test(cls);

test('the shared rule sets one green and one size for eyebrow labels', () => {
  const css = fs.readFileSync(CSS, 'utf8');
  const blocks = [...css.matchAll(/\{([^{}]*)\}/g)].map(match => match[1]);
  const eyebrowBlocks = blocks.filter(body => body.includes('font-size:var(--type-eyebrow-size)!important') && body.includes('color:#34d399!important'));
  assert.ok(eyebrowBlocks.length >= 1, 'the eyebrow rule is missing from typography-consistency.css');
  for (const body of eyebrowBlocks) {
    assert.match(body, /color:#34d399\s*!important/, 'the eyebrow color must be the site green');
    assert.match(body, /letter-spacing:\.13em\s*!important/, 'the eyebrow tracking must be one value');
    assert.match(body, /text-transform:uppercase\s*!important/);
    assert.match(body, /font-weight:600\s*!important/);
  }
  assert.match(css, /--type-eyebrow-size:/, 'the eyebrow size token must exist');
});

test('every page eyebrow uses the shared style instead of its own color', () => {
  const bad = [];
  for (const file of pages()) {
    const $ = load(fs.readFileSync(file, 'utf8'));
    $('h1, h2, h3').each((_, heading) => {
      const prev = $(heading).prev().get(0);
      if (!prev) return;
      const item = kicker(prev, $);
      if (!item) return;
      if (NAMED.test(item.cls) || TAILWIND(item.cls)) return;
      bad.push(path.relative(SITE, file) + ': "' + item.text + '" (' + item.cls.slice(0, 80) + ')');
    });
  }
  assert.deepEqual(bad, [], 'these eyebrows are outside the shared rule:\n' + bad.join('\n'));
});
