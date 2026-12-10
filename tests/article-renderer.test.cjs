'use strict';

/**
 * Guards the hand-maintained article layer of site/assets/app.js.
 *
 * 1. Executes the real aeogeoStandaloneArticle renderer against fixtures, so a
 *    patch that breaks rendering, the quick-answer fallback, tables, takeaways
 *    or sources fails here instead of only in the browser.
 * 2. Mirrors the bundle article data against every prerendered
 *    site/resources/<anchor>/index.html page, so bundle-only edits cannot
 *    silently leave the crawlable copy stale.
 *
 * Run with: npm test (node --test tests/*.test.cjs)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const APP = fs.readFileSync(path.join(SITE, 'assets', 'app.js'), 'utf8');
const LEARN = fs.readFileSync(path.join(SITE, 'learn.html'), 'utf8');
const RESOURCES = fs.readFileSync(path.join(SITE, 'resources.html'), 'utf8');

function extractArray(source, marker) {
  const at = source.indexOf(marker);
  assert.notEqual(at, -1, `${marker} not found in app.js`);
  const start = source.indexOf('[', at);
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
    else if (c === '[') depth += 1;
    else if (c === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced array after ${marker}`);
}

function extractFunction(source, name) {
  const at = source.indexOf(`function ${name}`);
  assert.notEqual(at, -1, `${name} not found in app.js`);
  const header = source.slice(at).match(/^function\s+[\w$]+\s*\([^)]*\)\s*\{/);
  assert.ok(header, `${name} has no function body`);
  const start = at + header[0].length - 1;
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
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  throw new Error(`unbalanced function ${name}`);
}

function bundleArticles() {
  return new Function(`return ${extractArray(APP, 'Co=[')}`)();
}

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

const ARTICLES = bundleArticles();
const SEO_MAP = new Function(`return ${extractObject(APP, 'AEOGEO_SAFE_SEO={')}`)();

const DEFAULT_SOURCES_INTRO =
  'Every statistic on this page is drawn from the following publicly available research. Figures are cited with their publication dates because AI search trends move fast - verify before quoting in your own materials.';

const decode = value =>
  String(value)
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

const text = value =>
  decode(String(value).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

const escaped = value => JSON.stringify(value).slice(1, -1);
const contains = (haystack, value) => haystack.includes(escaped(value));
const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function render(article, { inBundle = true } = {}) {
  const fixture = JSON.stringify(article);
  const source = `
    const r = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    const Co = ${inBundle ? `[${fixture}]` : '[]'};
    const K = 'K';
    const Xt = 'Xt';
    const ET = 'ET';
    const ST = ['Source one', 'Source two'];
    const aeogeoArticleBottomCTA = 'CTA';
    const aeogeoContactLinkText = value => value;
    ${extractFunction(APP, 'aeogeoStandaloneArticle')}
    return aeogeoStandaloneArticle({ anchor: ${JSON.stringify(article.anchor)} });
  `;
  return new Function(source)();
}

const count = (haystack, needle) => haystack.split(needle).length - 1;

test('renderer renders a complete article, including answer, table, takeaways and sources', () => {
  const article = {
    anchor: 'renderer-full',
    article: 'Article 99',
    tags: ['Technical', '9 min read'],
    title: 'Renderer fixture',
    metaDescription: 'Fixture meta description',
    answer: 'Fixture quick answer',
    paras: ['<p>First paragraph.</p>', '<h2>Heading</h2>', '<p>Second paragraph.</p>'],
    table: { caption: 'Table', headers: ['A'], rows: [['B']] },
    takeaways: ['Takeaway one'],
    srcNote: 'Source note',
    sourcesIntro: 'Custom sources intro for this article',
  };

  const tree = render(article);
  assert.ok(tree, 'renderer returned nothing for a complete article');
  const flat = JSON.stringify(tree);

  assert.match(flat, /"description":"Fixture meta description"/, 'SEO description must use metaDescription');
  assert.equal(count(flat, 'Quick answer'), 1, 'quick answer block must render exactly once');
  assert.equal(count(flat, 'Key takeaways'), 1, 'takeaways block must render exactly once');
  assert.equal(count(flat, '"type":"ET"'), 1, 'table must render exactly once');
  assert.equal(count(flat, 'Sources & further reading'), 1, 'sources block must render for a sourced article');
  assert.ok(contains(flat, 'Custom sources intro for this article'), 'sourcesIntro must replace the shared intro');
  for (const para of article.paras) {
    assert.ok(contains(flat, para), `paragraph missing from render: ${para}`);
  }
  assert.ok(contains(flat, 'Takeaway one'), 'takeaway text missing from render');
  assert.ok(contains(flat, 'Source note'), 'source note missing from render');
});

test('renderer falls back to the answer for descriptions and honors hideSources', () => {
  const article = {
    anchor: 'renderer-minimal',
    article: 'Article 98',
    tags: ['AEO', '3 min read'],
    title: 'Minimal fixture',
    answer: 'Only an answer is available',
    paras: ['<p>Body copy.</p>'],
    hideSources: true,
  };

  const flat = JSON.stringify(render(article));
  assert.match(
    flat,
    /"description":"Only an answer is available"/,
    'description must fall back to answer when metaDescription is absent'
  );
  assert.equal(count(flat, 'Quick answer'), 1);
  assert.equal(count(flat, 'Key takeaways'), 0, 'no takeaways should render without data');
  assert.equal(count(flat, '"type":"ET"'), 0, 'no table should render without data');
  assert.equal(count(flat, 'Sources & further reading'), 0, 'hideSources must suppress the sources block');
});

test('renderer returns nothing for an anchor that is not in the bundle', () => {
  assert.equal(render({ anchor: 'not-a-real-article' }, { inBundle: false }), null);
});

test('every bundle article renders its own title, answer, paragraphs and takeaways', () => {
  assert.ok(ARTICLES.length >= 15, `expected the full article library, found ${ARTICLES.length}`);

  for (const article of ARTICLES) {
    const tree = render(article);
    assert.ok(tree, `${article.anchor}: renderer returned nothing`);
    const flat = JSON.stringify(tree);

    assert.ok(contains(flat, article.title), `${article.anchor}: title missing from render`);
    if (article.answer) assert.ok(contains(flat, article.answer), `${article.anchor}: answer missing from render`);
    for (const para of article.paras || []) {
      assert.ok(contains(flat, para), `${article.anchor}: paragraph missing from render`);
    }
    for (const takeaway of article.takeaways || []) {
      assert.ok(contains(flat, takeaway), `${article.anchor}: takeaway missing from render`);
    }
    assert.equal(
      count(flat, 'Sources & further reading'),
      article.hideSources ? 0 : 1,
      `${article.anchor}: sources block does not match hideSources`
    );
    assert.equal(
      count(flat, '"type":"ET"'),
      article.table ? 1 : 0,
      `${article.anchor}: table does not match bundle data`
    );
  }
});

test('each prerendered article page mirrors the bundle article', () => {
  const problems = [];

  for (const article of ARTICLES) {
    const label = article.anchor;
    const file = path.join(SITE, 'resources', article.anchor, 'index.html');
    if (!fs.existsSync(file)) {
      problems.push(`${label}: missing site/resources/${label}/index.html`);
      continue;
    }

    const html = fs.readFileSync(file, 'utf8');
    const url = `https://aeogeosearch.com/resources/${article.anchor}/`;
    const description = article.metaDescription || article.answer;
    // A shorter optional seoTitle keeps <title> inside search-result limits while
    // the H1 and the JSON-LD headline continue to use the full article.title.
    const expectedTitle = `${article.seoTitle || article.title} | AEO GEO Search`;
    const articleMatch = html.match(/<article\b[\s\S]*?<\/article>/);
    if (!articleMatch) {
      problems.push(`${label}: no <article> block`);
      continue;
    }
    const articleHtml = articleMatch[0];
    const bodyText = text(articleHtml);
    const pageText = text(html);
    // Compared without the sources block, which the renderer supplies itself.
    const sourcesAt = articleHtml.indexOf('data-aeogeo-sources');
    const pageBodyText = text(
      sourcesAt === -1 ? articleHtml : articleHtml.slice(0, articleHtml.lastIndexOf('<div', sourcesAt))
    );

    const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/);
    if (!titleMatch || text(titleMatch[1]) !== text(expectedTitle)) {
      problems.push(`${label}: <title> is "${text(titleMatch?.[1] || '')}", expected "${expectedTitle}"`);
    }

    const h1Match = articleHtml.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/);
    if (!h1Match || text(h1Match[1]) !== text(article.title)) {
      problems.push(`${label}: h1 is "${text(h1Match?.[1] || '')}", expected "${article.title}"`);
    }

    const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
    const metaContents = (attr, value) =>
      metaTags
        .filter(tag => new RegExp(`\\b${attr}=["']?${escapeRegExp(value)}["']?(?=[\\s>])`).test(tag))
        .map(tag => tag.match(/\bcontent=(?:"([^"]*)"|([^\s>]+))/))
        .filter(Boolean)
        .map(match => decode(match[1] ?? match[2]));

    const descriptions = metaContents('name', 'description');
    if (descriptions.length !== 1) {
      problems.push(`${label}: expected exactly one meta description, found ${descriptions.length}`);
    } else if (text(descriptions[0]) !== text(description)) {
      problems.push(`${label}: meta description is "${descriptions[0]}", expected "${description}"`);
    }

    for (const [attr, name] of [
      ['property', 'og:description'],
      ['name', 'twitter:description'],
    ]) {
      const values = metaContents(attr, name);
      if (values.length !== 1) {
        problems.push(`${label}: expected exactly one ${name}, found ${values.length}`);
      } else if (text(values[0]) !== text(description)) {
        problems.push(`${label}: ${name} is "${values[0]}", expected "${description}"`);
      }
    }

    const canonicalTag = html.match(/<link\b[^>]*rel=canonical[^>]*>/);
    const canonical = canonicalTag?.[0].match(/\bhref=(?:"([^"]*)"|([^\s>]+))/);
    const canonicalUrl = canonical ? decode(canonical[1] ?? canonical[2]) : '';
    if (canonicalUrl !== url) {
      problems.push(`${label}: canonical is "${canonicalUrl}", expected "${url}"`);
    }

    // The callout carries the label as a paragraph (the renderer's quickLabel)
    // and the answer as the next paragraph. Both the SPA and the pages use it.
    const quick = articleHtml.match(/<p\b[^>]*>\s*Quick answer(?:\s*:[^<]*)?\s*<\/p>\s*<p\b[^>]*>([\s\S]*?)<\/p>/i);
    if (article.answer) {
      if (!quick) {
        problems.push(`${label}: quick answer block is missing`);
      } else if (text(quick[1]) !== text(article.answer)) {
        problems.push(`${label}: quick answer is "${text(quick[1])}", expected "${article.answer}"`);
      }
    } else if (quick) {
      problems.push(`${label}: page has a quick answer but the bundle article has none`);
    }

    if (article.hideSources) {
      if (pageText.includes('Sources & further reading')) {
        problems.push(`${label}: page shows a sources section but the bundle article hides sources`);
      }
    } else {
      if (!pageText.includes('Sources & further reading')) {
        problems.push(`${label}: sources section is missing`);
      }
      const sourcesIntro = article.sourcesIntro || DEFAULT_SOURCES_INTRO;
      if (!pageText.includes(text(sourcesIntro))) {
        problems.push(`${label}: sources intro drift, expected "${sourcesIntro}"`);
      }
    }

    const paragraphs = (article.paras || []).map(text).filter(value => value.length > 40);
    for (const paragraph of paragraphs) {
      if (!bodyText.includes(paragraph)) {
        problems.push(`${label}: body copy drift, missing "${paragraph.slice(0, 80)}..."`);
        break;
      }
    }

    const headings = [...(article.paras || []).join(' ').matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)]
      .map(match => text(match[1]))
      .filter(Boolean);
    for (const heading of headings) {
      if (!bodyText.includes(heading)) {
        problems.push(`${label}: heading drift, missing "${heading}"`);
        break;
      }
    }

    // A record that merely summarizes its page passes every check above, because those
    // only look for bundle copy inside the page. Compare the body both ways instead.
    const tableText = article.table
      ? [article.table.caption, ...(article.table.headers || []), ...(article.table.rows || []).flat()]
          .filter(Boolean)
          .join(' ')
      : '';
    const bundleText = text(
      [article.answer || '', ...(article.paras || []), tableText, ...(article.takeaways || [])].join(' ')
    );
    const coverage = bundleText.length / pageBodyText.length;
    if (coverage < 0.8) {
      problems.push(
        `${label}: bundle body is ${Math.round(coverage * 100)}% of the page body (${bundleText.length} of ${pageBodyText.length} characters), so the record is a summary rather than the article`
      );
    }

    for (const takeaway of article.takeaways || []) {
      if (!bodyText.includes(text(takeaway))) {
        problems.push(`${label}: takeaway missing from page: "${text(takeaway).slice(0, 60)}"`);
        break;
      }
    }

    const ldBlocks = [...html.matchAll(/<script type=application\/ld\+json>([\s\S]*?)<\/script>/g)]
      .map(match => {
        try {
          return JSON.parse(match[1]);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const articleLd = ldBlocks.find(data => data['@type'] === 'Article');
    if (!articleLd) {
      problems.push(`${label}: Article JSON-LD is missing`);
    } else {
      if (text(articleLd.headline) !== text(article.title)) {
        problems.push(`${label}: JSON-LD headline is "${articleLd.headline}", expected "${article.title}"`);
      }
      if (text(articleLd.description) !== text(description)) {
        problems.push(`${label}: JSON-LD description is "${articleLd.description}", expected "${description}"`);
      }
      if (articleLd.url !== url) {
        problems.push(`${label}: JSON-LD url is "${articleLd.url}", expected "${url}"`);
      }
      if (articleLd.mainEntityOfPage !== url) {
        problems.push(`${label}: JSON-LD mainEntityOfPage is "${articleLd.mainEntityOfPage}", expected "${url}"`);
      }
    }
  }

  assert.deepEqual(problems, [], `Prerendered article drift:\n${problems.join('\n')}`);
});

test('the Learn and Resources pages link every bundle article and only real resource pages', () => {
  // Standalone guides are prerendered under site/resources/<anchor>/ without a
  // record in the client bundle, so a hub card may point at either kind. The
  // two hubs split the library, so an article needs a card on one of them.
  const PRERENDERED = new Set(
    fs.readdirSync(path.join(SITE, 'resources'), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(SITE, 'resources', entry.name, 'index.html')))
      .map(entry => entry.name)
  );
  const linked = new Set(
    [...LEARN.matchAll(/href=\/resources\/([a-z0-9-]+)\//g),
    ...RESOURCES.matchAll(/href=\/resources\/([a-z0-9-]+)\//g)].map(match => match[1])
  );
  const problems = [];

  for (const article of ARTICLES) {
    if (!linked.has(article.anchor)) problems.push(`${article.anchor}: no Learn or Resources card link`);
  }
  for (const anchor of linked) {
    if (!ARTICLES.some(article => article.anchor === anchor) && !PRERENDERED.has(anchor)) {
      problems.push(`${anchor}: a hub card points at a resource page that does not exist`);
    }
  }

  assert.deepEqual(problems, [], `Hub page drift:\n${problems.join('\n')}`);
});

test('every bundle article has a client route with record driven SEO', () => {
  // The SPA route table, limited to the standalone article element, so a route
  // added by hand without an anchor or with the wrong one is caught here.
  const ROUTE = /path:"(\/resources\/[^"]+)",element:r\.jsx\(aeogeoStandaloneArticle,\{anchor:"([a-z0-9-]+)"\}\)/g;
  const routes = [...APP.matchAll(ROUTE)].map(match => ({ path: match[1], anchor: match[2] }));
  const paths = new Set();
  const problems = [];

  for (const route of routes) {
    if (paths.has(route.path)) problems.push(`${route.path}: duplicate client route`);
    paths.add(route.path);
    if (!ARTICLES.some(article => article.anchor === route.anchor && `/resources/${article.anchor}/` === route.path)) {
      problems.push(`${route.path}: anchor "${route.anchor}" does not match a bundle article`);
    }
  }

  for (const article of ARTICLES) {
    const path = `/resources/${article.anchor}/`;
    if (!paths.has(path)) problems.push(`${article.anchor}: missing client route ${path}`);
    if (Object.prototype.hasOwnProperty.call(SEO_MAP, path.replace(/\/$/, ''))) {
      problems.push(`${path}: the record is authoritative, so an article path must not have an AEOGEO_SAFE_SEO entry`);
    }

    // What the article component actually hands the metadata component, not what
    // the SEO map says: title is seoTitle (or title) plus the site suffix, and the
    // description is metaDescription (or answer).
    const meta = metaFrom(article);
    const expectedTitle = `${article.seoTitle || article.title} | AEO GEO Search`;
    const expectedDescription = article.metaDescription || article.answer;
    if (meta.length !== 1) {
      problems.push(`${article.anchor}: article component produced ${meta.length} metadata blocks, expected 1`);
    } else {
      if (meta[0].title !== expectedTitle) {
        problems.push(`${article.anchor}: SPA title "${meta[0].title}" does not match "${expectedTitle}"`);
      }
      if (meta[0].description !== expectedDescription) {
        problems.push(`${article.anchor}: SPA description "${meta[0].description}" does not match the record`);
      }
      if (meta[0].path !== path) {
        problems.push(`${article.anchor}: metadata path "${meta[0].path}" does not match ${path}`);
      }
    }
  }

  // The map is for standalone pages only. An article key, even one that matches
  // the record today, can go stale and override the record's title, description
  // or schema again.
  for (const key of Object.keys(SEO_MAP)) {
    if (key.startsWith('/resources/')) {
      problems.push(`${key}: article paths must not have an AEOGEO_SAFE_SEO entry`);
    }
  }

  assert.ok(routes.length >= 15, `expected at least 15 article routes, found ${routes.length}`);
  assert.deepEqual(problems, [], `Article route or SEO drift:\n${problems.join('\n')}`);
});

function metaFrom(article) {
  const found = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.type === 'Xt') found.push(node.props);
    if (node.props) walk(node.props.children);
  };
  walk(render(article));
  return found;
}

function jsonLdFrom(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const child of node) jsonLdFrom(child, found);
    return found;
  }
  if (node.type === 'script' && node.props && node.props.type === 'application/ld+json') {
    found.push(node.props.dangerouslySetInnerHTML && node.props.dangerouslySetInnerHTML.__html);
  }
  if (node.props) jsonLdFrom(node.props.children, found);
  return found;
}

test('client article JSON-LD comes from the record, not the SEO map', () => {
  const problems = [];

  for (const article of ARTICLES) {
    const scripts = jsonLdFrom(render(article));
    const schemas = scripts.map(script => {
      try {
        return JSON.parse(script);
      } catch {
        return null;
      }
    });
    if (schemas.includes(null)) {
      problems.push(`${article.anchor}: client JSON-LD is not valid JSON`);
      continue;
    }

    const schema = schemas.find(data => data['@type'] === 'Article');
    if (!schema) {
      problems.push(`${article.anchor}: client Article JSON-LD is missing`);
      continue;
    }

    const url = `https://aeogeosearch.com/resources/${article.anchor}/`;
    const description = article.metaDescription || article.answer;
    if (schema['@type'] !== 'Article') problems.push(`${article.anchor}: client JSON-LD type is "${schema['@type']}", expected Article`);
    if (schema.headline !== article.title) problems.push(`${article.anchor}: client JSON-LD headline "${schema.headline}" does not match the record`);
    if (schema.description !== description) problems.push(`${article.anchor}: client JSON-LD description does not match the record`);
    if (schema.url !== url) problems.push(`${article.anchor}: client JSON-LD url "${schema.url}" does not match ${url}`);
    if (schema.mainEntityOfPage !== url) problems.push(`${article.anchor}: client JSON-LD mainEntityOfPage does not match ${url}`);
    if (!schema.author || schema.author.name !== 'Michelle S.') problems.push(`${article.anchor}: client JSON-LD author is not the record author`);
  }

  assert.deepEqual(problems, [], `Client article JSON-LD drift:\n${problems.join('\n')}`);
});

test('client article breadcrumb matches the prerendered page', () => {
  const problems = [];
  const normalize = elements => elements.map(({ position, name, item }) => ({ position, name, item }));

  for (const article of ARTICLES) {
    if (typeof article.breadcrumb !== 'string' || !article.breadcrumb.trim()) {
      problems.push(`${article.anchor}: bundle record has no breadcrumb label`);
      continue;
    }

    const url = `https://aeogeosearch.com/resources/${article.anchor}/`;
    const expected = normalize([
      { position: 1, name: 'Home', item: 'https://aeogeosearch.com/' },
      { position: 2, name: 'Resources', item: 'https://aeogeosearch.com/resources' },
      { position: 3, name: article.breadcrumb, item: url },
    ]);

    const schemas = jsonLdFrom(render(article)).map(script => {
      try {
        return JSON.parse(script);
      } catch {
        return null;
      }
    });
    const client = schemas
      .filter(Boolean)
      .flatMap(data => data['@graph'] || [data])
      .find(data => data['@type'] === 'BreadcrumbList');

    const html = fs.readFileSync(path.join(SITE, 'resources', article.anchor, 'index.html'), 'utf8');
    const page = [...html.matchAll(/<script\b[^>]*type=application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)]
      .map(match => {
        try {
          return JSON.parse(match[1]);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .flatMap(data => data['@graph'] || [data])
      .find(data => data['@type'] === 'BreadcrumbList');

    if (!client) {
      problems.push(`${article.anchor}: client breadcrumb JSON-LD is missing`);
    } else if (JSON.stringify(normalize(client.itemListElement || [])) !== JSON.stringify(expected)) {
      problems.push(`${article.anchor}: client breadcrumb does not match the record and route`);
    }

    if (!page) {
      problems.push(`${article.anchor}: prerendered breadcrumb JSON-LD is missing`);
    } else if (JSON.stringify(normalize(page.itemListElement || [])) !== JSON.stringify(expected)) {
      problems.push(`${article.anchor}: prerendered breadcrumb does not match the record`);
    }
  }

  assert.deepEqual(problems, [], `Article breadcrumb drift:\n${problems.join('\n')}`);
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isSiteUrl = value => typeof value === 'string' && /^https:\/\/aeogeosearch\.com\//.test(value);

function jsonLdNodesFromHtml(html) {
  return [...html.matchAll(/<script\b[^>]*type=application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => {
      try {
        return JSON.parse(match[1]);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .flatMap(data => (data['@graph'] || [data]).map(node => ({ ...node, '@context': node['@context'] || data['@context'] })));
}

function jsonLdNodesFromRender(article) {
  return jsonLdFrom(render(article))
    .map(script => {
      try {
        return JSON.parse(script);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .flatMap(data => (data['@graph'] || [data]).map(node => ({ ...node, '@context': node['@context'] || data['@context'] })));
}

// Schema.org plus Google's required properties for Article and BreadcrumbList:
// types, absolute URLs, ISO 8601 dates, a named author and a publisher whose
// name and logo can be resolved, and a three-level breadcrumb in position order.
function validateArticleNode(node, expected, documentNodes, problems, label) {
  const require = (condition, message) => {
    if (!condition) problems.push(`${label}: ${message}`);
  };

  require(node['@context'] === 'https://schema.org', 'Article @context must be https://schema.org');
  require(node['@type'] === 'Article', `Article @type must be Article, got "${node['@type']}"`);
  require(typeof node.headline === 'string' && node.headline.trim() === expected.title, 'Article headline must match the record title');
  require(node.description === expected.description, 'Article description must match the record description');
  require(node.url === expected.url, `Article url must be ${expected.url}`);
  const mainEntity = typeof node.mainEntityOfPage === 'string' ? node.mainEntityOfPage : node.mainEntityOfPage && node.mainEntityOfPage['@id'];
  require(mainEntity === expected.url, 'Article mainEntityOfPage must point at the article URL');

  const image = node.image;
  const imageUrl = typeof image === 'string' ? image : image && image.url;
  require(isSiteUrl(imageUrl), 'Article image must be an absolute site URL');
  if (image && typeof image === 'object') {
    require(image['@type'] === 'ImageObject', 'Article image must be an ImageObject or URL');
  }

  const author = node.author;
  require(author && author['@type'] === 'Person', 'Article author must be a Person');
  require(author && typeof author.name === 'string' && author.name.trim(), 'Article author must have a name');

  const publisher = node.publisher;
  if (publisher && publisher['@id'] && !publisher.name) {
    const organization = documentNodes.find(candidate => candidate['@id'] === publisher['@id']);
    require(organization, `Article publisher @id ${publisher['@id']} must resolve to a node in the same document`);
    if (organization) {
      require(typeof organization.name === 'string' && organization.name.trim(), 'publisher Organization must have a name');
      require(organization.logo, 'publisher Organization must have a logo');
    }
  } else {
    require(publisher && publisher['@type'] === 'Organization', 'Article publisher must be an Organization or an @id reference');
    require(publisher && typeof publisher.name === 'string' && publisher.name.trim(), 'Article publisher must have a name');
    const logo = publisher && publisher.logo;
    require(logo && (typeof logo === 'string' ? isSiteUrl(logo) : isSiteUrl(logo.url)), 'Article publisher must have a logo URL');
  }

  require(ISO_DATE.test(node.datePublished || ''), 'Article datePublished must be an ISO 8601 date');
  require(ISO_DATE.test(node.dateModified || ''), 'Article dateModified must be an ISO 8601 date');
  if (ISO_DATE.test(node.datePublished || '') && ISO_DATE.test(node.dateModified || '')) {
    require(node.dateModified >= node.datePublished, 'Article dateModified must not be before datePublished');
  }
}

function validateBreadcrumbNode(node, expected, problems, label) {
  const require = (condition, message) => {
    if (!condition) problems.push(`${label}: ${message}`);
  };

  require(node['@context'] === 'https://schema.org', 'BreadcrumbList @context must be https://schema.org');
  require(node['@type'] === 'BreadcrumbList', 'BreadcrumbList @type must be BreadcrumbList');
  const items = node.itemListElement;
  require(Array.isArray(items) && items.length === 3, 'BreadcrumbList must have three levels');
  if (!Array.isArray(items)) return;

  items.forEach((item, index) => {
    require(item['@type'] === 'ListItem', `breadcrumb level ${index + 1} must be a ListItem`);
    require(item.position === index + 1, `breadcrumb level ${index + 1} position must be ${index + 1}`);
    require(typeof item.name === 'string' && item.name.trim(), `breadcrumb level ${index + 1} must have a name`);
    require(isSiteUrl(item.item), `breadcrumb level ${index + 1} must have an absolute site URL`);
  });

  const last = items[2] || {};
  require(last.name === expected.crumb, 'breadcrumb last name must match the record label');
  require(last.item === expected.url, 'breadcrumb last item must be the article URL');
}

test('article JSON-LD meets Schema.org requirements on pages and in the SPA', () => {
  const problems = [];

  for (const article of ARTICLES) {
    const label = article.anchor;
    const url = `https://aeogeosearch.com/resources/${article.anchor}/`;
    const expected = {
      title: article.title,
      description: article.metaDescription || article.answer,
      url,
      crumb: article.breadcrumb,
    };

    const pageNodes = jsonLdNodesFromHtml(
      fs.readFileSync(path.join(SITE, 'resources', article.anchor, 'index.html'), 'utf8')
    );
    const pageArticle = pageNodes.find(node => node['@type'] === 'Article');
    const pageBreadcrumb = pageNodes.find(node => node['@type'] === 'BreadcrumbList');
    if (!pageArticle) problems.push(`${label} page: Article JSON-LD is missing`);
    else validateArticleNode(pageArticle, expected, pageNodes, problems, `${label} page`);
    if (!pageBreadcrumb) problems.push(`${label} page: BreadcrumbList JSON-LD is missing`);
    else validateBreadcrumbNode(pageBreadcrumb, expected, problems, `${label} page`);

    const spaNodes = jsonLdNodesFromRender(article);
    const spaArticle = spaNodes.find(node => node['@type'] === 'Article');
    const spaBreadcrumb = spaNodes.find(node => node['@type'] === 'BreadcrumbList');
    if (!spaArticle) problems.push(`${label} SPA: Article JSON-LD is missing`);
    else validateArticleNode(spaArticle, expected, spaNodes, problems, `${label} SPA`);
    if (!spaBreadcrumb) problems.push(`${label} SPA: BreadcrumbList JSON-LD is missing`);
    else validateBreadcrumbNode(spaBreadcrumb, expected, problems, `${label} SPA`);

    if (pageArticle && spaArticle) {
      if (spaArticle.datePublished !== pageArticle.datePublished) {
        problems.push(`${label}: SPA datePublished must match the page`);
      }
      if (spaArticle.dateModified !== pageArticle.dateModified) {
        problems.push(`${label}: SPA dateModified must match the page`);
      }
      const pageImage = typeof pageArticle.image === 'string' ? pageArticle.image : pageArticle.image && pageArticle.image.url;
      const spaImage = typeof spaArticle.image === 'string' ? spaArticle.image : spaArticle.image && spaArticle.image.url;
      if (spaImage !== pageImage) problems.push(`${label}: SPA Article image must match the page`);
    }
  }

  assert.deepEqual(problems, [], `Article structured data drift:\n${problems.join('\n')}`);
});
