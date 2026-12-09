#!/usr/bin/env node
// Builds the single-file bundle that Supabase Edge Functions receives.
//
// The deploy API takes one file. The readable source stays split over core.js
// (all the logic, also used by the Node tests) and index.ts (the Deno entry
// point). This script joins them into bundle.ts, and --check fails when the
// bundle no longer matches its sources.
//
//   node scripts/build-email-function.mjs
//   node scripts/build-email-function.mjs --check
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'supabase/functions/send-email');
const BUNDLE = path.join(DIR, 'bundle.ts');

export function render() {
  const core = readFileSync(path.join(DIR, 'core.js'), 'utf8')
    .replace(/^export /gm, '');
  const entry = readFileSync(path.join(DIR, 'index.ts'), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace(/^\/\/.*$/gm, line => line)
    .trim();
  return [
    '// GENERATED FILE — do not edit by hand.',
    '// Source: supabase/functions/send-email/core.js + index.ts',
    '// Rebuild with: node scripts/build-email-function.mjs',
    '',
    core.trim(),
    '',
    entry,
    ''
  ].join('\n');
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const wanted = render();
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(BUNDLE, 'utf8'); } catch { /* missing is stale */ }
    if (current !== wanted) {
      console.error('email function bundle is stale: run npm run email:bundle');
      process.exit(1);
    }
    console.log('email function bundle is current');
  } else {
    writeFileSync(BUNDLE, wanted);
    console.log('email function bundle written:', path.relative(ROOT, BUNDLE));
  }
}
