#!/usr/bin/env node
'use strict';

// Repoint the published browser assets at a separate Supabase TEST project.
//
// This is a no-op unless TEST_DEPLOY=1 and the test project's public credentials
// are present, so the live site's build is unchanged: production never sets
// TEST_DEPLOY, and a stray test variable alone cannot repoint production.
//
// Only public values are written (the project URL, the publishable key and the
// legacy anon key). Server secrets stay in Netlify environment variables.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const PRODUCTION = {
  url: 'https://ftwohoenimegsmtliqgz.supabase.co',
  publishable: 'sb_publishable_0T08Pe4A0ZvoHD5CXrd1iA_BvUyVxAO',
  anon: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ0d29ob2VuaW1lZ3NtdGxpcWd6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMxNTE1NzAsImV4cCI6MjEwODcyNzU3MH0.Bnlrqk16aMvjccnGolNtdO23JJX_JbeMP68WC2miHVc'
};
const TEXT_FILE = /\.(?:js|mjs|html|json|txt|xml)$/i;

function fail(message) {
  console.error('apply-test-supabase-config: ' + message);
  process.exit(1);
}

function testOrigin(value) {
  let parsed;
  try {
    parsed = new URL(String(value || '').trim());
  } catch {
    fail('TEST_SUPABASE_URL must be an https origin such as https://abcdefgh.supabase.co');
  }
  const clean = parsed.origin.replace(/\/$/, '');
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    fail('TEST_SUPABASE_URL must be a bare https origin; got ' + clean);
  }
  if (clean === PRODUCTION.url) fail('TEST_SUPABASE_URL points at the production Supabase project.');
  return clean;
}

function walk(directory) {
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.isFile() && TEXT_FILE.test(entry.name)) found.push(full);
  }
  return found;
}

function countOccurrences(text, needle) {
  return needle ? text.split(needle).length - 1 : 0;
}

function main() {
  if (process.env.TEST_DEPLOY !== '1') {
    console.log('apply-test-supabase-config: TEST_DEPLOY is not 1; production assets left unchanged.');
    return;
  }

  const url = testOrigin(process.env.TEST_SUPABASE_URL);
  const publishable = String(process.env.TEST_SUPABASE_PUBLISHABLE_KEY || '').trim();
  const anon = String(process.env.TEST_SUPABASE_ANON_KEY || '').trim() || publishable;
  if (!publishable) fail('TEST_SUPABASE_PUBLISHABLE_KEY is required when TEST_DEPLOY=1.');
  if (publishable === PRODUCTION.publishable) fail('TEST_SUPABASE_PUBLISHABLE_KEY is the production publishable key.');
  if (anon === PRODUCTION.anon) fail('TEST_SUPABASE_ANON_KEY is the production anon key.');

  const replacements = [
    [PRODUCTION.url, url],
    [PRODUCTION.publishable, publishable],
    [PRODUCTION.anon, anon]
  ];

  let files = 0;
  let edits = 0;
  for (const file of walk(SITE)) {
    const before = fs.readFileSync(file, 'utf8');
    let after = before;
    for (const [from, to] of replacements) after = after.split(from).join(to);
    if (after === before) continue;
    edits += replacements.reduce((total, [from]) => total + countOccurrences(before, from), 0);
    fs.writeFileSync(file, after);
    files += 1;
  }

  const remaining = walk(SITE).reduce(
    (total, file) => total + countOccurrences(fs.readFileSync(file, 'utf8'), PRODUCTION.url),
    0
  );
  if (remaining) fail(remaining + ' production Supabase URL occurrence(s) are still in site/.');

  if (!files) {
    const configured = walk(SITE).some(file => fs.readFileSync(file, 'utf8').includes(url));
    if (configured) {
      console.log('apply-test-supabase-config: site/ is already pointed at ' + url + '; nothing to change.');
      return;
    }
    fail('no production Supabase references were found in site/; check the asset list before deploying.');
  }
  console.log('apply-test-supabase-config: repointed ' + edits + ' reference(s) in ' + files + ' file(s) to ' + url + '.');
}

main();
