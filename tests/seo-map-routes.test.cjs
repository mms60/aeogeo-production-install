'use strict';

/**
 * Guards the standalone page map in site/assets/app.js.
 *
 * A key that no longer has a page (or never had one) silently does nothing, and
 * a typo like /what-is-aeo vs /what-is-aeom is invisible in the browser. Every
 * key must resolve to a static HTML page or a route the client router serves.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const APP = fs.readFileSync(path.join(SITE, 'assets', 'app.js'), 'utf8');

function extractObject(source, marker) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `${marker} not found in app.js`);
  const start = source.indexOf('{', at);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced object after ${marker}`);
}

const SEO_MAP = new Function(`return ${extractObject(APP, 'AEOGEO_SAFE_SEO={')}`)();

function htmlFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return htmlFiles(full);
    return entry.isFile() && entry.name.endsWith('.html') ? [full] : [];
  });
}

function servedStaticRoutes() {
  const routes = new Set();
  for (const file of htmlFiles(SITE)) {
    const relative = path.relative(SITE, file).split(path.sep).join('/');
    if (relative === 'index.html') {
      routes.add('/');
    } else if (relative.endsWith('/index.html')) {
      routes.add(`/${relative.slice(0, -'/index.html'.length)}`);
    } else {
      routes.add(`/${relative.replace(/\.html$/, '')}`);
    }
  }
  return routes;
}

function servedClientRoutes() {
  // Route table entries are written as path:"/...",element:r.jsx(...).
  return new Set([...APP.matchAll(/path:"(\/[^"]*)",element:/g)].map(match => match[1]));
}

function normalizeRoute(route) {
  return route !== '/' && route.endsWith('/') ? route.slice(0, -1) : route;
}

test('every AEOGEO_SAFE_SEO key points at a route the site serves', () => {
  const staticRoutes = servedStaticRoutes();
  const clientRoutes = servedClientRoutes();
  const keys = Object.keys(SEO_MAP);
  const missing = keys.filter(key => {
    const route = normalizeRoute(key);
    return !staticRoutes.has(route) && !clientRoutes.has(route);
  });

  assert.ok(keys.length > 0, 'AEOGEO_SAFE_SEO should not be empty');
  assert.deepEqual(
    missing,
    [],
    `AEOGEO_SAFE_SEO keys with no page or client route:\n${missing.join('\n')}`
  );
});
