#!/usr/bin/env node
'use strict';

// An internal link with a #fragment jumps nowhere when the target page has no
// element with that id or named anchor. This check reads every page, resolves
// each internal #fragment link to the page it points at (the same page, another
// page, or a JSON-LD url), and fails the build when the anchor is missing.

const fs = require('node:fs');
const path = require('node:path');

const SITE_ROOT = path.join(__dirname, '..', 'site');
const ROOT = path.join(__dirname, '..');
const SITE_HOST = /^https?:\/\/(?:www\.)?aeogeosearch\.com(?=\/|$)/i;

// Link values only: no CSS colours, no bare text that happens to contain a #.
// A JSON-LD "url" is a link; a JSON-LD "@id" is the name of a schema node, not
// a place a visitor can jump to, so it is not checked.
const LINK_VALUES = [
  /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
  /"url"\s*:\s*"([^"]+)"/gi,
];

// The pages are minified, so an attribute value can be quoted or bare.
const ATTRIBUTE = '\\s*=\\s*(?:"([^"]+)"|\'([^\']+)\'|([^\\s>"\']+))';

function pages() {
  const found = [];
  const walk = directory => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'assets' || entry.name === 'images') continue;
        walk(file);
      } else if (entry.name.endsWith('.html')) {
        found.push(file);
      }
    }
  };
  walk(SITE_ROOT);
  return found;
}

function label(file) {
  return path.relative(ROOT, file) || file;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function anchorSet(file) {
  const html = fs.readFileSync(file, 'utf8');
  const anchors = new Set();
  const id = new RegExp(`\\sid${ATTRIBUTE}`, 'g');
  const name = new RegExp(`<a\\b[^>]*\\sname${ATTRIBUTE}`, 'gi');
  for (const match of html.matchAll(id)) anchors.add(match[1] || match[2] || match[3]);
  for (const match of html.matchAll(name)) anchors.add(match[1] || match[2] || match[3]);
  return anchors;
}

// /pricing -> site/pricing.html or site/pricing/index.html; /quiz/ -> its index.
function pageFileFor(pathname) {
  const clean = pathname.replace(/\/+$/, '');
  const candidates = clean
    ? /\.html$/i.test(clean)
      ? [path.join(SITE_ROOT, clean)]
      : [path.join(SITE_ROOT, `${clean}.html`), path.join(SITE_ROOT, clean, 'index.html')]
    : [path.join(SITE_ROOT, 'index.html')];
  return candidates.find(file => fs.existsSync(file) && fs.statSync(file).isFile()) || null;
}

function isInternal(value) {
  const url = value.trim();
  if (!url || url.startsWith('#')) return true;
  if (/^(mailto|tel|javascript|data|blob):/i.test(url)) return false;
  if (/^\/\//.test(url)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return SITE_HOST.test(url);
  return true;
}

// Returns {file, fragment} for an internal #fragment link, or null. file is the
// page it points at, or null when that page is not built into site/.
function fragmentTarget(value, fromFile) {
  if (!isInternal(value)) return null;
  let url = value.trim();
  const host = url.match(SITE_HOST);
  if (host) url = url.slice(host[0].length) || '/';
  const hash = url.indexOf('#');
  if (hash === -1) return null;
  const fragment = decodeURIComponent(url.slice(hash + 1));
  if (!fragment) return null;
  const pathname = url.slice(0, hash).split('?')[0];
  if (pathname === '') return { file: fromFile, fragment };
  if (pathname.startsWith('/')) return { file: pageFileFor(pathname), fragment };
  const base = path.dirname(path.relative(SITE_ROOT, fromFile)).split(path.sep).join('/');
  return { file: pageFileFor(`${base === '.' ? '' : `/${base}`}/${pathname}`), fragment };
}

function main() {
  const files = pages();
  const anchorsByPage = new Map();
  const anchorsOf = file => {
    if (!anchorsByPage.has(file)) anchorsByPage.set(file, anchorSet(file));
    return anchorsByPage.get(file);
  };

  const dead = [];
  const unchecked = [];
  let links = 0;
  let nodeIds = 0;

  for (const file of files) {
    const html = fs.readFileSync(file, 'utf8');
    const seen = new Set();
    for (const [patternIndex, pattern] of LINK_VALUES.entries()) {
      for (const match of html.matchAll(pattern)) {
        const value = match[1] ?? match[2] ?? match[3];
        if (!value || !value.includes('#')) continue;
        const target = fragmentTarget(value, file);
        if (!target) continue;
        const key = `${match.index}:${value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links += 1;
        if (!target.file) {
          unchecked.push(`${label(file)}:${lineOf(html, match.index)} ${value.trim()}`);
          continue;
        }
        // A JSON-LD url that points back at its own page names a schema node,
        // not a jump a visitor can make: the article renderer adds the heading
        // ids in the browser. Those are counted, not checked.
        if (patternIndex === 1 && target.file === file) {
          nodeIds += 1;
          continue;
        }
        if (anchorsOf(target.file).has(target.fragment)) continue;
        dead.push(
          `${label(file)}:${lineOf(html, match.index)} ${value.trim()} -> ${label(target.file)} has no #${target.fragment}`
        );
      }
    }
  }

  if (dead.length) {
    throw new Error(
      `${dead.length} anchor link(s) point at an anchor that does not exist on the target page:\n  ${dead.join('\n  ')}`
    );
  }

  const skipped = unchecked.length
    ? `; ${unchecked.length} link(s) skipped because the target page is not in site/`
    : '';
  const nodes = nodeIds ? `; ${nodeIds} JSON-LD self reference(s) counted, not checked` : '';
  console.log(`Page fragments OK: ${links} anchor links resolve across ${files.length} pages${nodes}${skipped}`);
}

try {
  main();
} catch (error) {
  console.error(`Page fragment check failed: ${error.message}`);
  process.exitCode = 1;
}
