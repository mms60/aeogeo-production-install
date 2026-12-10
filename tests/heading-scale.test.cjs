'use strict';

/* Locks the one heading and body scale in site/assets/typography-consistency.css.

   The site used to grow its H1 at 640px and again at 1024px (34 -> 48 -> 60),
   and article pages carried a second, smaller heading scale, so the same title
   was a different size on different pages and different widths. This test fails
   the build when:

     - a locked size changes,
     - a heading size gets a second breakpoint override,
     - a heading rule goes back to a clamp, a vw value or a hardcoded size
       instead of the shared token,
     - an inline style on a heading element sets its own heading size, which
       the shared !important rule would only hide.

   Run by `npm run ci:site`. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CSS_PATH = path.join(ROOT, 'site', 'assets', 'typography-consistency.css');
const css = fs.readFileSync(CSS_PATH, 'utf8');

// The agreed scale, in px, desktop / mobile.
const LOCKED_MOBILE = {
  '--type-h1': 34,
  '--type-h2': 28,
  '--type-h3': 24,
  '--type-h4': 20,
  '--type-h5': 17,
  '--type-h6': 16,
  '--type-body-size': 15,
  '--type-small-size': 13,
  '--type-micro-size': 12,
  '--type-eyebrow-size': 10,
  '--type-button-size': 14,
};

const LOCKED_DESKTOP = {
  '--type-h1': 48,
  '--type-h2': 36,
  '--type-h3': 28,
  '--type-h4': 22,
  '--type-h5': 18,
  '--type-h6': 16,
  '--type-body-size': 15,
  '--type-small-size': 14,
  '--type-micro-size': 12,
  '--type-eyebrow-size': 11,
  '--type-button-size': 14,
};

// Component rules that intentionally sit below the page scale (tool chrome,
// footer legal copy, homepage note cards). A new selector with a hardcoded
// heading size is not on this list, so it fails the test.
const COMPONENT_HEADING_SIZES = [
  /#root#root:has\(#robots-txt-generator\)/,
  /#root#root footer :is\(h3/,
  /\.ed-scorecard h3/,
  /\.ed-aeom-note h3/,
];

// Every page that ships its own <style> block or inline styles.
const SITE_DIR = path.join(ROOT, 'site');
const SKIP_DIRS = new Set(['node_modules', 'artifacts', '.git', 'images']);

function pageFiles(dir = SITE_DIR, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) pageFiles(full, found);
    } else if (entry.name.endsWith('.html')) {
      found.push(full);
    }
  }
  return found;
}

const HEADING_SELECTOR = /\bh[1-6]\b/;

function sharedSize(value) {
  return value.startsWith('var(--type-') || value === 'inherit' || value === '1em' || value === '100%';
}

function pxValue(value) {
  const trimmed = value.trim();
  const rem = trimmed.match(/^(-?[\d.]+)rem$/);
  if (rem) return Math.round(parseFloat(rem[1]) * 16 * 1000) / 1000;
  const px = trimmed.match(/^(-?[\d.]+)px$/);
  if (px) return parseFloat(px[1]);
  return null;
}

function declarations(block) {
  const found = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    found[match[1]] = match[2].trim();
  }
  return found;
}

function blockAfter(source, startIndex) {
  const open = source.indexOf('{', startIndex);
  assert.ok(open !== -1, 'expected a declaration block');
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error('unclosed declaration block');
}

const baseBlock = blockAfter(css, css.indexOf(':root'));
const desktopStart = css.indexOf('@media (min-width:768px)');
assert.notEqual(desktopStart, -1, 'the desktop step must be a single 768px media query');
const desktopRoot = css.indexOf(':root', desktopStart);
const desktopBlock = blockAfter(css, desktopRoot);

test('the mobile heading and text scale is the agreed one', () => {
  const tokens = declarations(baseBlock);
  for (const [name, px] of Object.entries(LOCKED_MOBILE)) {
    assert.ok(tokens[name], `${name} must be defined in the shared :root block`);
    assert.equal(
      pxValue(tokens[name]),
      px,
      `${name} is ${tokens[name]} (${pxValue(tokens[name])}px); the locked mobile size is ${px}px`
    );
  }
});

test('the desktop scale changes once, at 768px, to the agreed sizes', () => {
  const tokens = declarations(desktopBlock);
  for (const [name, px] of Object.entries(LOCKED_DESKTOP)) {
    assert.ok(tokens[name], `${name} must be set in the 768px block`);
    assert.equal(
      pxValue(tokens[name]),
      px,
      `${name} is ${tokens[name]} at 768px (${pxValue(tokens[name])}px); the locked desktop size is ${px}px`
    );
  }
});

test('no heading size is redefined at a second breakpoint or in a page rule', () => {
  for (const name of ['--type-h1', '--type-h2', '--type-h3', '--type-h4', '--type-h5', '--type-h6']) {
    const hits = [...css.matchAll(new RegExp(`${name}\\s*:`, 'g'))];
    assert.equal(
      hits.length,
      2,
      `${name} is declared ${hits.length} times; it belongs once in :root and once in the 768px block`
    );
  }
});

test('heading rules use the shared tokens, never a clamp or a fixed size', () => {
  const offenders = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].replace(/\s+/g, ' ').trim();
    if (!/\bh[1-6]\b/.test(selector)) continue;
    const sizes = [...match[2].matchAll(/font-size\s*:\s*([^;!]+)/g)].map(hit => hit[1].trim());
    for (const size of sizes) {
      // Any other token (eyebrow, card title, body) is a deliberate component
      // rule that only mentions a heading in its selector.
      if (size.startsWith('var(--type-')) continue;
      if (size === 'inherit' || size === '1em' || size === '100%') continue;
      if (COMPONENT_HEADING_SIZES.some(allowed => allowed.test(selector))) continue;
      offenders.push(`${selector} { font-size:${size} }`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `heading sizes must come from --type-h1..h6:\n  ${offenders.join('\n  ')}`
  );
});

test('no heading rule is sized with a viewport unit', () => {
  const offenders = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].replace(/\s+/g, ' ').trim();
    if (!/\bh[1-6]\b/.test(selector)) continue;
    for (const hit of match[2].matchAll(/font-size\s*:\s*([^;!]+)/g)) {
      const size = hit[1].trim();
      if (/\b(clamp|min|max)\(/.test(size) || /\d(vw|vh|vmin|vmax)\b/.test(size)) {
        offenders.push(`${selector} { font-size:${size} }`);
      }
    }
  }
  assert.deepEqual(offenders, [], `heading sizes must not scale with the viewport:\n  ${offenders.join('\n  ')}`);
});

test('no heading element carries an inline font-size', () => {
  const offenders = [];
  for (const file of pageFiles()) {
    const html = fs.readFileSync(file, 'utf8');
    const relative = path.relative(ROOT, file);
    for (const element of html.matchAll(/<(h[1-6])\b[^>]*?\sstyle=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const declarations = element[2] ?? element[3] ?? element[4] ?? '';
      const hit = declarations.match(/font-size\s*:\s*([^;]+)/i);
      if (!hit) continue;
      const size = hit[1].trim();
      if (sharedSize(size)) continue;
      offenders.push(`${relative}: <${element[1].toLowerCase()}> { font-size:${size} }`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `heading elements must take their size from the shared scale:\n  ${offenders.join('\n  ')}`
  );
});
