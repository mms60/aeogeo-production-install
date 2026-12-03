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
//      which would beat the canonical rule no matter what it lists, and
//   4. no stylesheet gives a pill radius to a class on a link or button unless
//      that class is covered by the canonical rule or is a deliberate pill
//      (navigation pills, icon chips, tab pills). This is the direction the
//      five regressions came from: the markup used a class the rule had never
//      heard of, and whatever stylesheet shaped it won.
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
// .btn-primary and .btn-secondary are the site-wide buttons. They were added
// after the homepage plan cards were re-pilled by a scoped `#home .btn-primary`
// rule with !important: listing them here means the escalation test below fails
// on any later scoped rule that gives them a pill radius, wherever it lives.
const CTA_CLASSES = [
  { cls: 'btn-primary', pages: ['site/index.html', 'site/pricing.html'] },
  { cls: 'btn-secondary', pages: ['site/index.html'] },
  { cls: 'hr-button', pages: ['site/free-tools/index.html'] },
  { cls: 'hr-button-secondary', pages: ['site/free-tools/index.html'] },
  { cls: 'cd-cta', pages: ['site/content-decay/index.html'] },
  { cls: 'st-button', pages: ['site/ai-visibility-schema-studio.html'] }
];

// Deliberate pills: controls that are not calls to action and whose round shape
// is part of the design. Every entry says why it exists, and the companion test
// below fails if one stops being a pill-shaped link or button, so this list
// cannot quietly grow into a place where new CTAs hide.
const INTENTIONAL_PILL_CLASSES = new Map([
  ['dialog-close', 'icon-only close control in the audit dialog'],
  ['tab', 'schema studio tab pill'],
  ['ed-tab', 'homepage diagnostic tool tab pill (navigation, not a CTA)'],
  ['ed-faq-tab', 'homepage FAQ category pill (tab control, not a CTA)'],
  ['ed-btn', 'homepage CTA shape: the approved reference design is fully rounded'],
  ['ed-track', 'homepage pricing track switch (segmented control, not a CTA)'],
  ['website-contact-icon', 'round phone and email icon link in the header'],
  ['website-resources-toggle', 'navigation dropdown toggle pill']
]);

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

function escapeClass(cls) {
  return cls.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const HTML_SOURCES = htmlPages.map(file => ({
  label: path.relative(ROOT, file),
  html: fs.readFileSync(file, 'utf8')
}));

// Classes that markup puts on a link or a button, which is where a CTA lives.
function markupCtaClasses() {
  const classes = new Map();
  for (const { label, html } of HTML_SOURCES) {
    for (const tag of html.matchAll(/<(?:a|button)\b[^>]*>/gi)) {
      const attribute = tag[0].match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!attribute) continue;
      for (const token of (attribute[1] ?? attribute[2] ?? attribute[3] ?? '').split(/\s+/)) {
        if (!token) continue;
        if (!classes.has(token)) classes.set(token, new Set());
        classes.get(token).add(label);
      }
    }
  }
  return classes;
}

// A pill is a corner radius at least as wide as a small button is tall (the
// 999px and 9999px used around the site) or a 50% circle. The 6px to 22px
// radii on cards and inputs are not pills and must stay out of this check.
function pillRadius(value) {
  const radius = String(value || '').trim().toLowerCase();
  const percent = radius.match(/^([\d.]+)%$/);
  if (percent) return Number(percent[1]) >= 40 ? radius : null;
  const pixels = radius.match(/([\d.]+)px/);
  if (pixels) return Number(pixels[1]) >= 100 ? radius : null;
  return null;
}

// True when the selector ends at the class, so `.hr-home .hr-button` styles the
// button while `.billing-toggle button` styles a descendant of the class and
// leaves the button's own class list out of it.
function stylesElement(selector, cls) {
  return new RegExp(`\\.${escapeClass(cls)}(?::[\\w-]+(?:\\([^)]*\\))?|\\[[^\\]]*\\])*$`).test(selector);
}

const CTA_MARKUP = markupCtaClasses();

// Every stylesheet the site ships, including the inline <style> blocks that page
// copies carry. The canonical file itself is skipped: it only declares 12px.
const STYLESHEETS = [
  ...cssFiles
    .filter(file => file !== TYPOGRAPHY_CSS)
    .map(file => ({ label: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') })),
  ...HTML_SOURCES.flatMap(({ label, html }) =>
    [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(match => ({
      label: `${label} (inline style)`,
      text: match[1]
    }))
  )
];

const PILL_RULES = [];
for (const { label, text } of STYLESHEETS) {
  for (const rule of rules(text)) {
    const radius = borderRadius(rule.body);
    if (pillRadius(radius)) PILL_RULES.push({ label, selector: rule.selector, radius });
  }
}

// Classes the canonical file already forces to 12px, whichever rule does it:
// the shared button selector, the header consultation rule, or the plan table.
function twelvePxCoverage() {
  const covered = new Set();
  for (const rule of rules(typographyCss)) {
    const radius = borderRadius(rule.body) || '';
    if (!/^12px/.test(radius) || !/!important/i.test(radius)) continue;
    for (const cls of CTA_MARKUP.keys()) {
      if (mentionsClass(rule.selector, escapeClass(cls))) covered.add(cls);
    }
  }
  return covered;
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

test('the homepage plan CTAs are covered by the structural rule', () => {
  const home = fs.readFileSync(path.join(ROOT, 'site/index.html'), 'utf8');
  const tokens = classTokens(home);

  // The homepage pricing cards replaced the old plan table; their CTAs still
  // need the canonical 12px treatment instead of becoming pills.
  const planCtas = ['btn-primary', 'btn-secondary'].filter(cls => tokens.has(cls));
  assert.ok(planCtas.length > 0, 'homepage plan CTAs lost their canonical button classes');

  for (const cls of planCtas) {
    assert.ok(mentionsClass(canonicalRule.selector, cls),
      `.${cls} is used by a homepage plan CTA but the canonical 12px rule does not cover it`);
  }
});

test('every pill-styled class on a link or button is covered by the 12px rule or listed as deliberate', () => {
  const covered = twelvePxCoverage();
  const offenders = [];
  for (const { label, selector, radius } of PILL_RULES) {
    for (const [cls, pages] of CTA_MARKUP) {
      if (!stylesElement(selector, cls)) continue;
      if (covered.has(cls) || INTENTIONAL_PILL_CLASSES.has(cls)) continue;
      offenders.push(`${label}: ${selector} { border-radius: ${radius} } leaves .${cls} pill-shaped (used on ${[...pages][0]})`);
    }
  }
  assert.deepEqual(offenders, [],
    'a pill-styled class on a link or button is not covered by the canonical 12px rule; add it there, or to INTENTIONAL_PILL_CLASSES only if it is genuinely not a call to action');
});

test('the deliberate-pill list only names classes that are still pill-shaped links or buttons', () => {
  const problems = [];
  for (const [cls, reason] of INTENTIONAL_PILL_CLASSES) {
    if (!CTA_MARKUP.has(cls)) {
      problems.push(`.${cls} (${reason}) is not on any link or button any more`);
    }
    if (!PILL_RULES.some(rule => stylesElement(rule.selector, cls))) {
      problems.push(`.${cls} (${reason}) no longer gets a pill radius from any stylesheet`);
    }
  }
  assert.deepEqual(problems, [], 'trim INTENTIONAL_PILL_CLASSES, it must stay a record of real deliberate pills');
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
