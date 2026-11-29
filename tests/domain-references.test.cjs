'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GENERATED_ROOTS = ['artifacts/'];
const SELF = path.relative(ROOT, __filename).split(path.sep).join('/');
const FORBIDDEN = [
  'aegeosearch.com',
  'geoaeosearch',
  'aeogeosearch.netlify.app'
];

function trackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
  return output.split('\0').filter(Boolean);
}

function isGenerated(relative) {
  return GENERATED_ROOTS.some(prefix =>
    relative === prefix.slice(0, -1) || relative.startsWith(prefix)
  );
}

function findForbiddenReferences() {
  const hits = [];
  for (const relative of trackedFiles()) {
    if (relative === SELF || isGenerated(relative)) continue;

    const absolute = path.join(ROOT, relative);
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const buffer = fs.readFileSync(absolute);
    if (buffer.includes(0)) continue;

    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].toLowerCase();
      for (const forbidden of FORBIDDEN) {
        if (line.includes(forbidden)) {
          hits.push(`${relative}:${index + 1}: ${forbidden}`);
        }
      }
    }
  }
  return hits;
}

test('old site domains and misspellings do not appear outside generated artifacts', () => {
  const hits = findForbiddenReferences();
  assert.equal(
    hits.length,
    0,
    `Remove these obsolete domain references:\n${hits.join('\n')}`
  );
});
