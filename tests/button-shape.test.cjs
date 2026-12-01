'use strict';
// The 12px button shape is one shared !important rule in
// typography-consistency.css. It has silently missed real CTAs five times
// because the rule listed utility classes while the pages used their own:
// .hr-button and .hr-button-secondary on the homepage and free tools, classless
// links inside the homepage plan table, .cd-cta on content decay, and .st-button
// in the schema studio. Each time the fix was to add the class to the rule, and
// nothing stopped the next class from being left out.
//
// This test pins the contract in both directions:
//   1. every CTA class below is still used by real markup, so the test cannot
//      quietly become a check of dead selectors, and
//   2. every one of those classes is still covered by the canonical rule, and
//   3. no later stylesheet escalates a pill radius on them with !important,
//      which would beat the canonical rule no matter what it lists.
// Renaming a CTA, adding a new one, or trimming the selector list fails here
// instead of shipping a pill button.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const TYPOGRAPHY_CSS = path.join(SITE, 'assets', 'typography-consistency.css');

// Real CTA classes, each with the page that ships it today.
const CTA_CLASSES = [
  { cls: 'hr-button', pages: ['site/index.html', 'site/free-tools/index.html'] },
  { cls: 'hr-button-secondary', pages: ['site/index.html', 'site/free-tools/index.html'] },
  { cls: 'cd-cta', pages: ['site/content-decay/index.html'] },
  { cls: 'st-button', pages: ['site/ai-visibility-schema-studio.html'] }
];

function walk(directory, predicate) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(fullPath, predicate));
    else if (predicate(fullPath)) files.push(fullPath);
  }
  return files;
}

const htmlPages = walk(SITE, file => file.endsWith('.html'));
const cssFiles = walk(SITE, file => file.endsWith('.css'));

function classTokens(html) {
  const tokens = new Set();
  for (const match of html.matchAll(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    for (const token of (match[1] ?? match[2] ?? match[3] ?? '').split(/\s+/)) {
      if (token) tokens.add(token);
    }
  }
  return tokens;
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// Innermost `selector{declarations}` chunks. At-rule wrappers do not match
// because they contain braces, so rules inside a media query are still read.
function rules(css) {
  const found = [];
  for (const match of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    found.push({ selector: match[1].trim(), body: match[2] });
  }
  return found;
}

function borderRadius(body) {
  const match = body.match(/border-radius\s*:\s*([^;]+);?/i);
  return match ? match[1].trim() : null;
}

function mentionsClass(selector, cls) {
  return new RegExp(`\\.${cls}(?![A-Za-z0-9_-])`).test(selector);
}

const typographyCss = fs.readFileSync(TYPOGRAPHY_CSS, 'utf8');
// The generic rule is the one that also matches inline radii; the other 12px
// rules target narrower utility classes and must not be mistaken for it.
const canonicalRule = rules(typographyCss).find(
  rule => /:is\(a,button\):is\(/.test(rule.selector)
    && /\[style\*=["']border-radius/.test(rule.selector)
    && borderRadius(rule.body)?.startsWith('12px')
);

test('the shared button rule still exists and sets a 12px radius with !important', () => {
  assert.ok(canonicalRule, 'expected the :is(a,button):is(...) button rule in typography-consistency.css');
  assert.match(canonicalRule.body, /border-radius\s*:\s*12px\s*!important/i,
    'the canonical button rule must force 12px so page styles cannot re-pill it');
});

test('every real CTA class is still used by markup, so the coverage check is not dead', () => {
  for (const { cls, pages } of CTA_CLASSES) {
    const users = htmlPages.filter(page => classTokens(fs.readFileSync(page, 'utf8')).has(cls));
    assert.ok(users.length > 0, `.${cls} is no longer used anywhere; update CTA_CLASSES instead of leaving a dead selector`);
    for (const page of pages) {
      const tokens = classTokens(fs.readFileSync(path.join(ROOT, page), 'utf8'));
      assert.ok(tokens.has(cls), `${page} must still ship .${cls}`);
    }
  }
});

test('the canonical rule covers every real CTA class', () => {
  for (const { cls } of CTA_CLASSES) {
    assert.ok(mentionsClass(canonicalRule.selector, cls),
      `.${cls} is a real CTA but the canonical 12px rule does not list it, so it would render as a pill`);
  }
});

test('the homepage plan table CTAs are covered by the structural rule', () => {
  const home = fs.readFileSync(path.join(ROOT, 'site/index.html'), 'utf8');
  assert.ok(classTokens(home).has('hr-plan-table'), 'homepage no longer ships .hr-plan-table');

  const planTableIndex = home.indexOf('hr-plan-table');
  const afterTable = home.slice(planTableIndex, planTableIndex + 4000);
  assert.match(afterTable, /<td[^>]*>\s*<a\s+(?![^>]*\bclass=)/i,
    'expected a classless <a> inside a plan-table cell; if these links gained a class, add it to CTA_CLASSES');

  const structuralRule = rules(typographyCss).find(
    rule => mentionsClass(rule.selector, 'hr-plan-table') && /(?:^|[\s>])a\[href\]/.test(rule.selector)
  );
  assert.ok(structuralRule, 'expected a .hr-plan-table ... td>a[href] rule for the classless plan links');
  assert.match(structuralRule.body, /border-radius\s*:\s*12px\s*!important/i,
    'the plan-table rule must force 12px as well');
  assert.match(structuralRule.selector, /html body/, 'the plan-table rule needs the same specificity as the button rule');
});

test('no later stylesheet escalates a pill radius on a covered CTA with !important', () => {
  const offenders = [];
  for (const file of cssFiles) {
    if (file === TYPOGRAPHY_CSS) continue;
    const relative = path.relative(ROOT, file);
    for (const rule of rules(fs.readFileSync(file, 'utf8'))) {
      const radius = borderRadius(rule.body);
      if (!radius || !/!important/i.test(radius)) continue;
      for (const { cls } of CTA_CLASSES) {
        if (!mentionsClass(rule.selector, cls)) continue;
        if (!/^12px/.test(radius)) offenders.push(`${relative}: ${rule.selector} { border-radius: ${radius} }`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'these rules would override the canonical shape and must be removed or made non-important');
});
