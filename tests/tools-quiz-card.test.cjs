'use strict';

// The tools quiz card used to live in a separate script that injected it after
// React had rendered the tools page. Its MutationObserver put the card back after
// every DOM change, so a client-side move to /resources kept the tools section.
// The tools route now renders the card itself: React removes it when the route
// changes. These checks hold that contract in place.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const APP = fs.readFileSync(path.join(SITE, 'assets', 'app.js'), 'utf8');
const INJECTOR = path.join(SITE, 'assets', 'tools-quiz-card.js');
const CARD = 'data-aeogeo-tools-quiz-card';
const TITLE = 'How Much Content Are You Wasting?';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function routeComponent(route) {
  const pattern = new RegExp(
    `path:"${escapeRegExp(route)}",element:r\\.jsx\\(([A-Za-z0-9_$]+),\\{\\}\\)`
  );
  const match = APP.match(pattern);
  assert.ok(match, `expected a client route table entry for ${route}`);
  return match[1];
}

// The bundle is minified. Compile each candidate declaration from the
// function's opening brace forward until the first candidate that parses; the
// Function constructor only compiles the text, it does not run it.
function functionBody(name) {
  const marker = `function ${name}(`;
  const start = APP.indexOf(marker);
  assert.notEqual(start, -1, `expected function ${name} in the client bundle`);

  for (let end = APP.indexOf('{', start); end < APP.length; end += 1) {
    if (APP[end] !== '}') continue;
    const candidate = APP.slice(start, end + 1);
    try {
      new Function(candidate);
      return candidate;
    } catch {
      // An earlier closing brace leaves an incomplete declaration.
    }
  }
  assert.fail(`could not find the end of function ${name}`);
}

function walk(directory, predicate) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(full, predicate);
    return entry.isFile() && predicate(full) ? [full] : [];
  });
}

test('the tools route renders the quiz card and /resources does not', () => {
  const toolsBody = functionBody(routeComponent('/tools'));
  assert.match(
    toolsBody,
    new RegExp(CARD),
    'the tools route itself must render the quiz card, so React removes it on navigation'
  );
  assert.ok(toolsBody.includes(TITLE), 'the tools route must render the quiz card title');
  assert.ok(toolsBody.includes('/quiz/'), 'the quiz card must link to the quiz route');

  const resourcesBody = functionBody(routeComponent('/resources'));
  assert.doesNotMatch(
    resourcesBody,
    new RegExp(`${CARD}|${escapeRegExp(TITLE)}`),
    'the resources route must not render the tools quiz card'
  );
});

test('the quiz card cannot return through an injector script', () => {
  assert.equal(
    fs.existsSync(INJECTOR),
    false,
    'the tools-quiz-card.js injector asset must stay deleted'
  );

  const references = [];
  for (const file of walk(SITE, entry => /\.(?:html|js|css)$/i.test(entry))) {
    const text = fs.readFileSync(file, 'utf8');
    if (/tools-quiz-card\.js/i.test(text)) references.push(path.relative(ROOT, file));
  }
  assert.deepEqual(
    references,
    [],
    'no page or asset may load the deleted tools quiz injector script'
  );

  const resources = fs.readFileSync(path.join(SITE, 'resources.html'), 'utf8');
  assert.equal(
    resources.includes(CARD),
    false,
    'the static resources page must not keep a copy of the tools quiz card'
  );
});
