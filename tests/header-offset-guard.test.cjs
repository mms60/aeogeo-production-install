'use strict';

/**
 * The fixed header is 72px tall, and the free-tools, tools, resources and
 * pricing pages clear it with hero padding rather than a body padding-top.
 * site/assets/header-offset-guard.js measures that gap at runtime and adds only
 * the shortfall, so those pages keep their current spacing but cannot slide
 * under the header if the hero padding is ever cut.
 *
 * Layout cannot be asserted here (jsdom has no boxes), so this checks the wiring
 * and the two properties that make the guard safe: it resets what it applied
 * before measuring, and it watches for layout changes instead of running once.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const guard = read('site/assets/header-offset-guard.js');
const PAGES = ['site/free-tools/index.html', 'site/tools.html', 'site/resources.html', 'site/pricing.html'];

test('the guard is wired into the four hero-spaced pages exactly once', () => {
  for (const page of PAGES) {
    const html = read(page);
    const tags = html.match(/<script\b[^>]*header-offset-guard\.js[^>]*><\/script>/g) || [];
    assert.equal(tags.length, 1, `${page} should load the guard once`);
    assert.match(tags[0], /defer/, `${page} should defer the guard`);
    // Some of these pages are minified without a closing </body>, so the stable
    // anchor is the shared header script the guard has to run after.
    assert.ok(
      html.indexOf('header-offset-guard.js') > html.indexOf('site-header.js'),
      `${page} should load the guard after the header script`
    );
    const bodyClose = html.indexOf('</body>');
    if (bodyClose !== -1) assert.ok(html.indexOf('header-offset-guard.js') < bodyClose, `${page} should load the guard before </body>`);
  }
});

test('the guard adds only the shortfall instead of a second fixed offset', () => {
  assert.match(guard, /main\.style\.paddingTop = '';/, 'the guard must clear what it applied before measuring');
  assert.match(guard, /getBoundingClientRect\(\)\.bottom/, 'the guard must measure the real header height');
  assert.match(guard, /if \(shortfall > 0\)/, 'the guard must be a no-op when the page already clears the header');
  assert.match(guard, /main\.style\.paddingTop = base \+ shortfall \+ 'px';/, 'the guard must add the shortfall to the existing padding');
  assert.match(
    guard,
    /getBoundingClientRect\(\)\.top \+ scrollY/,
    'the target must be measured in document space: viewport-relative maths padded <main> by thousands of pixels on a scrolled page (#anchor links)'
  );
  assert.doesNotMatch(guard, /paddingTop = '72px'/, 'the guard must not hard-code the header height as padding');
});

test('the guard re-measures when layout changes', () => {
  assert.match(guard, /ResizeObserver/);
  assert.match(guard, /MutationObserver/, 'style and class edits must re-run the guard even when no box resizes');
  assert.match(guard, /addEventListener\('resize'/, 'window resizes must re-run the guard');
  assert.match(guard, /addEventListener\('load'/, 'a late layout shift must re-run the guard');
  assert.match(guard, /document\.fonts\.ready/, 'web fonts settling must re-run the guard');
});

test('the four pages do not also carry a body header offset', () => {
  for (const page of PAGES) {
    const body = (read(page).match(/<body[^>]*>/) || [])[0] || '';
    assert.doesNotMatch(body, /data-page=/, `${page} must not opt into the body padding-top offset as well`);
  }
});
