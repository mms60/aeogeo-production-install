#!/usr/bin/env node
'use strict';

// A link such as /pricing#monthly-ai-search jumps nowhere when the target page
// has no element with that id. The same is true for /services#<anchor> and for
// the Offer URLs inside JSON-LD, which search engines read as links too. This
// check fails the build when a /pricing#... or /services#... fragment points at
// an anchor that does not exist on the target page.

const fs = require('node:fs');
const path = require('node:path');

const SITE_ROOT = path.join(__dirname, '..', 'site');

// The pages that this check guards, and the file that serves each one.
const TARGETS = {
  '/pricing': path.join(SITE_ROOT, 'pricing.html'),
  '/services': path.join(SITE_ROOT, 'services.html'),
};

const FRAGMENT_LINK = /\/(pricing|services)\/?#([A-Za-z0-9_.:-]+)/g;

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
  return path.relative(path.join(__dirname, '..'), file) || file;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Ids and named anchors, read from the raw HTML so that elements inside
// templates and scripts cannot hide a live anchor. The pages are minified, so
// an attribute value can be quoted or bare (id=managed).
const ATTRIBUTE = '\\s*=\\s*(?:"([^"]+)"|\'([^\']+)\'|([^\\s>"\']+))';

function anchorsOf(file) {
  const html = fs.readFileSync(file, 'utf8');
  const anchors = new Set();
  const id = new RegExp(`\\sid${ATTRIBUTE}`, 'g');
  const name = new RegExp(`<a\\b[^>]*\\sname${ATTRIBUTE}`, 'gi');
  for (const match of html.matchAll(id)) anchors.add(match[1] || match[2] || match[3]);
  for (const match of html.matchAll(name)) anchors.add(match[1] || match[2] || match[3]);
  return anchors;
}

function main() {
  const targets = {};
  for (const [route, file] of Object.entries(TARGETS)) {
    if (!fs.existsSync(file)) {
      throw new Error(`${route} has no page at ${label(file)}`);
    }
    targets[route] = anchorsOf(file);
  }

  const dead = [];
  let links = 0;

  for (const file of pages()) {
    const html = fs.readFileSync(file, 'utf8');
    for (const match of html.matchAll(FRAGMENT_LINK)) {
      const route = `/${match[1]}`;
      const fragment = match[2];
      const anchors = targets[route];
      if (!anchors) continue;
      links += 1;
      if (anchors.has(fragment)) continue;
      dead.push(`${label(file)}:${lineOf(html, match.index)} ${route}#${fragment}`);
    }
  }

  if (dead.length) {
    throw new Error(
      `${dead.length} link(s) point at an anchor that does not exist on the target page:\n  ${dead.join('\n  ')}`
    );
  }

  const summary = Object.entries(targets)
    .map(([route, anchors]) => `${route} (${anchors.size} anchors)`)
    .join(', ');
  console.log(`Page fragments OK: ${links} links resolve, ${summary}`);
}

try {
  main();
} catch (error) {
  console.error(`Page fragment check failed: ${error.message}`);
  process.exitCode = 1;
}
