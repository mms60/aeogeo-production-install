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

function pageFile(key) {
  if (key === '/') return path.join(SITE, 'index.html');
  const relative = key.replace(/^\//, '');
  const flat = path.join(SITE, `${relative}.html`);
  if (fs.existsSync(flat)) return flat;
  const nested = path.join(SITE, relative, 'index.html');
  return fs.existsSync(nested) ? nested : null;
}

const decodeText = value =>
  String(value)
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

function titleOf(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? decodeText(match[1]) : null;
}

function descriptionOf(html) {
  const tag = (html.match(/<meta\b[^>]*\bname=["']?description["']?[^>]*>/i) || [])[0];
  if (!tag) return null;
  const content = tag.match(/\bcontent=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return content ? decodeText(content[1] ?? content[2] ?? content[3]) : null;
}

test('every AEOGEO_SAFE_SEO key points at a served route with matching page metadata', () => {
  const staticRoutes = servedStaticRoutes();
  const clientRoutes = servedClientRoutes();
  const keys = Object.keys(SEO_MAP);
  const missing = keys.filter(key => {
    const route = normalizeRoute(key);
    return !staticRoutes.has(route) && !clientRoutes.has(route);
  });
  const metadata = [];

  for (const key of keys) {
    const file = pageFile(key);
    if (!file) {
      metadata.push(`${key}: no static page to compare title and description against`);
      continue;
    }
    const html = fs.readFileSync(file, 'utf8');
    const title = titleOf(html);
    const description = descriptionOf(html);
    if (title !== SEO_MAP[key].title) {
      metadata.push(`${key}: map title "${SEO_MAP[key].title}" does not match page title "${title}"`);
    }
    if (description !== SEO_MAP[key].description) {
      metadata.push(`${key}: map description "${SEO_MAP[key].description}" does not match page description "${description}"`);
    }
  }

  assert.ok(keys.length > 0, 'AEOGEO_SAFE_SEO should not be empty');
  assert.deepEqual(
    missing,
    [],
    `AEOGEO_SAFE_SEO keys with no page or client route:\n${missing.join('\n')}`
  );
  assert.deepEqual(
    metadata,
    [],
    `AEOGEO_SAFE_SEO metadata that drifted from its page:\n${metadata.join('\n')}`
  );
});

test('routes that render their own JSON-LD opt out of the map schema injection', () => {
  for (const route of ['/resources', '/learn']) {
    assert.equal(
      SEO_MAP[route].injectSchema,
      false,
      `${route} renders its own CollectionPage and BreadcrumbList, so the map graph must not be injected again`
    );
  }
  assert.match(
    APP,
    /injectSchema===false\?null:seo\?\.schema/,
    'the metadata component must honour injectSchema when it decides what JSON-LD to add'
  );
});
