#!/usr/bin/env node
// Stamps a content hash into every local stylesheet URL in the HTML it is
// pointed at, so a changed sheet can never be served from a stale CDN cache
// just because nobody remembered to bump a hand-written ?v= value.
//
//   node scripts/asset-versions.mjs            rewrite the URLs
//   node scripts/asset-versions.mjs --check    exit 1 if any URL is stale
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SITE = path.join(ROOT, 'site');
const TARGETS = ['index.html'];
const HASH_LENGTH = 10;

const attributes = /(href\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/g;

function unquote(value) {
  if (value.startsWith('"') || value.startsWith("'")) return value.slice(1, -1);
  return value;
}

function localAssetPath(href) {
  const bare = href.split('#')[0].split('?')[0];
  if (!/\.css$/i.test(bare)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('//')) return null;
  const relative = bare.startsWith('/') ? bare.slice(1) : bare;
  return path.join(SITE, relative);
}

function withHash(href, hash) {
  const [beforeHash, fragment = ''] = href.split('#');
  const [base, query = ''] = beforeHash.split('?');
  const kept = query
    .split('&')
    .filter(Boolean)
    .filter(pair => !pair.startsWith('v='));
  kept.unshift(`v=${hash}`);
  return `${base}?${kept.join('&')}${fragment ? `#${fragment}` : ''}`;
}

async function contentHash(file) {
  const bytes = await readFile(file);
  return createHash('sha256').update(bytes).digest('hex').slice(0, HASH_LENGTH);
}

const check = process.argv.includes('--check');
const stale = [];

for (const target of TARGETS) {
  const htmlPath = path.join(SITE, target);
  const html = await readFile(htmlPath, 'utf8');
  const hashes = new Map();
  let updated = html;

  const matches = [...html.matchAll(attributes)];
  for (const match of matches) {
    const [whole, prefix, token] = match;
    const raw = unquote(token);
    const assetPath = localAssetPath(raw);
    if (!assetPath) continue;
    if (!existsSync(assetPath)) {
      console.warn(`asset-versions: ${target} references missing file ${raw}`);
      continue;
    }
    if (!hashes.has(assetPath)) hashes.set(assetPath, await contentHash(assetPath));
    const stamped = withHash(raw, hashes.get(assetPath));
    if (stamped === raw) continue;
    stale.push({ target, from: raw, to: stamped });
    const quote = token.startsWith('"') || token.startsWith("'") ? token[0] : '';
    updated = updated.replace(whole, `${prefix}${quote}${stamped}${quote}`);
  }

  if (!check && updated !== html) await writeFile(htmlPath, updated);
}

if (check) {
  if (stale.length) {
    console.error('asset-versions: stylesheet URLs are out of date.');
    for (const entry of stale) console.error(`  ${entry.target}: ${entry.from} -> ${entry.to}`);
    console.error('Run `npm run assets:version` and commit the result.');
    process.exit(1);
  }
  console.log('asset-versions: stylesheet URLs match their file contents.');
} else if (stale.length) {
  console.log(`asset-versions: updated ${stale.length} stylesheet URL(s).`);
  for (const entry of stale) console.log(`  ${entry.target}: ${entry.from} -> ${entry.to}`);
} else {
  console.log('asset-versions: stylesheet URLs already current.');
}
