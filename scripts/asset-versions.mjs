#!/usr/bin/env node
// Stamps a content hash into every local stylesheet and script URL in the site's
// HTML, so a changed asset can never be served from a stale CDN cache just
// because nobody remembered to bump a hand-written ?v= value.
//
//   node scripts/asset-versions.mjs            rewrite the URLs
//   node scripts/asset-versions.mjs --check    exit 1 if any URL is stale
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SITE = path.join(ROOT, 'site');
const HASH_LENGTH = 10;

const attributes = /((?<![\w-])(?:href|src)\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/g;

function unquote(value) {
  if (value.startsWith('"') || value.startsWith("'")) return value.slice(1, -1);
  return value;
}

// Every .html file under site/, so a new page cannot be forgotten.
async function htmlFiles(dir = SITE) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      found.push(...(await htmlFiles(full)));
    } else if (/\.html$/i.test(entry.name)) {
      found.push(full);
    }
  }
  return found.sort();
}

function localAssetPath(href, htmlPath) {
  const bare = href.split('#')[0].split('?')[0];
  if (!/\.(?:css|js)$/i.test(bare)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('//')) return null;
  const resolved = bare.startsWith('/')
    ? path.join(SITE, bare.slice(1))
    : path.resolve(path.dirname(htmlPath), bare);
  const relative = path.relative(SITE, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return resolved;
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
const hashes = new Map();
let pagesTouched = 0;
let urlsSeen = 0;

for (const htmlPath of await htmlFiles()) {
  const target = path.relative(SITE, htmlPath);
  const html = await readFile(htmlPath, 'utf8');
  let updated = html;

  for (const match of [...html.matchAll(attributes)]) {
    const [whole, prefix, token] = match;
    const raw = unquote(token);
    const assetPath = localAssetPath(raw, htmlPath);
    if (!assetPath) continue;
    urlsSeen += 1;
    if (!existsSync(assetPath) || !statSync(assetPath).isFile()) {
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

  if (updated !== html) {
    pagesTouched += 1;
    if (!check) await writeFile(htmlPath, updated);
  }
}

if (check) {
  if (stale.length) {
    console.error(`asset-versions: ${stale.length} asset URL(s) across ${pagesTouched} page(s) are out of date.`);
    for (const entry of stale) console.error(`  ${entry.target}: ${entry.from} -> ${entry.to}`);
    console.error('Run `npm run assets:version` and commit the result.');
    process.exit(1);
  }
  console.log(`asset-versions: ${urlsSeen} asset URL(s) across ${pagesTouched} page(s) match their file contents.`);
} else if (stale.length) {
  console.log(`asset-versions: updated ${stale.length} asset URL(s) across ${pagesTouched} page(s).`);
  for (const entry of stale) console.log(`  ${entry.target}: ${entry.from} -> ${entry.to}`);
} else {
  console.log(`asset-versions: ${urlsSeen} asset URL(s) already current.`);
}
