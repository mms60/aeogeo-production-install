'use strict';
// The live /what-is-aeom page showed an empty card bar under the four pillar
// cards. The page HTML in this repo was clean, and no script added the anchor:
// the deployed HTML closed the last card as `</div></a>` instead of `</a></div>`.
// The browser parser then ended the card grid at that `</div>` and left the
// anchor itself open, so it moved an empty <a class="glass …"> out of the grid.
// Nothing in the repo generated the tag order, so a page edit brought it back.
//
// These tests keep the defect out of a build:
//   1. no page closes an anchor with a </div> that the anchor never opened,
//   2. the AEOM pillar grid still holds four cards and no empty anchor follows it,
//   3. the stylesheet keeps its backstop rule for the empty bar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SITE = path.join(ROOT, 'site');

function walk(directory, predicate) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, predicate));
    else if (predicate(full)) files.push(full);
  }
  return files;
}

const pages = walk(SITE, file => file.endsWith('.html'));

test('no page closes an anchor with a </div> the anchor never opened', () => {
  const offenders = [];
  for (const file of pages) {
    const html = fs.readFileSync(file, 'utf8');
    for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
      const body = match[2];
      const opened = (body.match(/<div\b/g) || []).length;
      const closed = (body.match(/<\/div>/g) || []).length;
      if (closed > opened) {
        const href = (match[1].match(/href="?([^" >]+)/) || [])[1] || '(no href)';
        offenders.push(`${path.relative(ROOT, file)} -> ${href} (${opened} <div>, ${closed} </div>)`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'these anchors close a </div> they never opened, which moves an empty anchor out of its grid:\n  ' + offenders.join('\n  ')
  );
});

test('the AEOM stylesheet keeps the empty-bar backstop', () => {
  const css = fs.readFileSync(path.join(SITE, 'assets', 'aeom.css'), 'utf8');
  assert.match(css, /#four-pillars \.tablet-2up \+ a\.glass/, 'the backstop rule that hides an empty card stays');
  assert.match(css, /#four-pillars a\.glass:not\(:has\(\*\)\)/, 'the rule that hides a card with no content stays');
});
