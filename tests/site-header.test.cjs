'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{load}=require('cheerio');
const root=path.resolve(__dirname,'..'),read=n=>fs.readFileSync(path.join(root,n),'utf8'),template=read('templates/site-header.html');
const cleanPath=h=>(h||'').replace(/^https?:\/\/aeogeosearch\.com/,'');
function extractArray(s,marker){const start=s.indexOf(marker);if(start===-1)return null;const open=s.indexOf('[',start);let depth=0,inStr=false,esc=false;for(let i=open;i<s.length;i++){const c=s[i];if(inStr){if(esc){esc=false;continue;}if(c==='\\'){esc=true;continue;}if(c==='"')inStr=false;continue;}if(c==='"'){inStr=true;continue;}if(c==='['||c==='{')depth++;else if(c===']'||c==='}'){depth--;if(depth===0)return s.slice(open,i+1);}}return null;}
function siteNavigation(){const app=read('site/assets/app.js'),text=extractArray(app,'rh=');assert.ok(text,'Original website navigation found');const fix=items=>items.map(i=>{const o={label:i.label,path:cleanPath(i.path)};if(i.children)o.children=fix(i.children);return o;});return fix(JSON.parse(text.replace(/([\{,])(label|path|children):/g,'$1"$2":')));}
test('GEO header has the same labels, destinations and Free Audit Tools children as the actual website',()=>{const $=load(template),actual=[];$('.website-main-navigation').children().each((_,node)=>{const n=$(node);if(n.hasClass('website-mobile-consultation')||n.hasClass('website-workspace'))return;if(n.hasClass('website-resources'))actual.push({label:n.find('button').text().trim(),path:n.attr('data-navigation-path'),children:n.find('.website-resource-links a').map((_,a)=>({label:$(a).text(),path:cleanPath($(a).attr('href'))})).get()});else actual.push({label:n.text(),path:cleanPath(n.attr('href'))});});assert.deepEqual(actual,siteNavigation());assert.ok(!template.includes('Agency Pricing'));});
test('landing, account, login and callback share the corrected header without changing the standalone audit tool',()=>{const expected=load(template)('header').html(),headerCssHrefs=[];for(const n of ['site/geo-audit/index.html','site/account/index.html','site/login/index.html','site/auth/callback/index.html']){const $=load(read(n));assert.equal($('header[data-header-revision="site-header-v1"]').html(),expected,n);const headerCss=$('link[href^="/assets/site-header.css"]');assert.equal(headerCss.length,1,n);assert.match(headerCss.attr('href'),/^\/assets\/site-header\.css(?:\?v=[\w.-]+)?$/,n);headerCssHrefs.push(headerCss.attr('href'));const headerScript=$('script[src^="/assets/site-header.js"]');assert.equal(headerScript.length,1);assert.match(headerScript.attr('src'),/^\/assets\/site-header\.js(?:\?v=[\w.-]+)?$/,n);}assert.equal(new Set(headerCssHrefs).size,1,'shared header stylesheet version is consistent');const tool=read('site/geo-audit/run/index.html');assert.ok(tool.includes('data-header-revision="site-header-v1"'), 'audit tool ships the shared header');assert.ok(!tool.includes('scope-card-75'));assert.ok(!read('scripts/build-pages.py').includes('write_text'), 'page build must not overwrite committed HTML');});
test('header preserves website branding, consultation/contact actions and accessible independent navigation',()=>{const $=load(template);assert.equal($('.website-brand-name').text(),'AEO GEO Search');assert.equal($('.website-contact-icon[href="tel:+14699052836"]').length,1);assert.equal($('.website-contact-icon[href="/contact"]').length,1);assert.equal($('.website-consultation').text(),'Request a Consultation');assert.equal($('#site-services-toggle').attr('aria-controls'),'site-services-links');assert.equal($('#site-navigation-toggle').attr('aria-controls'),'site-navigation');assert.ok($('#site-services-links').attr('hidden')!==undefined);const workspace=$('.website-main-navigation>a.website-workspace');assert.equal(workspace.length,1);assert.equal(workspace.attr('href'),'/app/dashboard/');assert.ok(workspace.attr('hidden')!==undefined);assert.equal($('.website-main-navigation>a.website-signin').length,1);const js=read('site/assets/site-header.js');assert.ok(!js.includes('fetch('));assert.ok(!js.includes('supabase'));assert.match(js,/sb-\.\*-auth-token/);assert.match(js,/website-workspace/);assert.ok(!template.includes('\u2014'));});
// ---- One text size across the navigation bar -------------------------------
// The bar used to mix a 16px wordmark with 13px links, 14px dropdown items and a
// 14px consultation button. One shared !important rule now sets every item in the
// bar, and that single rule is the whole contract: if it stops covering an item,
// or another rule starts competing with it, the bar can drift to mixed sizes
// again. So assert the contract directly instead of re-implementing the cascade.
//
// Rules nested in @media are skipped on purpose: a smaller size on a phone is a
// deliberate breakpoint, not drift, and reading it as a competing declaration is
// how a cascade simulation ends up failing on a correct stylesheet.
const NAV_STYLESHEETS = [
  'site/assets/site.css',
  'site/assets/site-header.css',
  'site/assets/site-header-unify.css',
  'site/assets/typography-consistency.css'
];
// Nav TEXT items only. The two consultation links are CTAs: they are sized by
// the shared page-CTA rule in typography-consistency.css so the header button
// matches every other button on the site, and the test below pins that.
const NAV_ITEM_SELECTORS = [
  '.website-brand',
  '.website-brand-name',
  '.website-main-navigation>a:not(.website-mobile-consultation)',
  '.website-resources-toggle',
  '.website-resource-links a'
];

// Top-level rules only. An @media/@supports/@layer block is skipped whole, so
// none of its declarations can be mistaken for the base cascade.
function topLevelRules(source) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open === -1) break;
    const selector = css.slice(i, open).trim();
    let depth = 1;
    let end = open + 1;
    for (; end < css.length && depth; end++) {
      if (css[end] === '{') depth++;
      else if (css[end] === '}') depth--;
    }
    const body = css.slice(open + 1, end - 1);
    if (!selector.startsWith('@')) rules.push({selector, body});
    i = end;
  }
  return rules;
}

function navFontRules() {
  const rules = [];
  for (const file of NAV_STYLESHEETS) {
    for (const rule of topLevelRules(read(file))) {
      if (!NAV_ITEM_SELECTORS.some(item => coversItem(rule.selector, item))) continue;
      const declared = [...rule.body.matchAll(/font-size\s*:\s*([^;}]+)/g)].map(match => match[1].trim());
      if (declared.length) rules.push({file, selector: rule.selector, value: declared.at(-1)});
    }
  }
  return rules;
}

// A rule covers an item when one of its selectors ends with that item's own
// selector, so covering a container is not the same as covering its links.
const squash = selector => selector.replace(/\s+/g, '');
const coversItem = (selectorList, item) =>
  selectorList.split(',').some(part => squash(part).endsWith(squash(item)));

test('every text item in the navigation bar resolves to the same font size', () => {
  // The stylesheets can keep naming a class the template no longer uses, and then
  // every selector check below passes while the rule applies to nothing. Assert
  // each item selector still finds an element in the header first.
  const $ = load(template);
  const dead = NAV_ITEM_SELECTORS.filter(selector => $(selector).length === 0);
  assert.deepEqual(dead, [],
    'every navigation item selector must match an element in templates/site-header.html, unmatched: '
    + dead.join(', '));

  const rules = navFontRules();
  const shared = rules.filter(rule => /!important/.test(rule.value));

  assert.equal(shared.length, 1,
    'exactly one shared !important rule must set the navigation size, or the bar can drift again; found '
    + shared.length + (shared.length ? ': ' + shared.map(rule => rule.file + ' ' + rule.value).join(', ') : ''));

  const [rule] = shared;
  const size = rule.value.replace(/!important/, '').trim();
  assert.match(size, /^\d+(?:\.\d+)?(?:px|rem|em)$/,
    'the shared navigation size must be one fixed value, found: ' + rule.value);

  const missing = NAV_ITEM_SELECTORS.filter(item => !coversItem(rule.selector, item));
  assert.deepEqual(missing, [],
    'the shared rule must cover every navigation item, or the uncovered item falls back to its own size; missing: '
    + missing.join(', '));
});

// ---- Header CTA equals the page CTAs ---------------------------------------
// The header consultation links are buttons, not nav text. They are sized by the
// same shared rule as every page CTA (48px bar, 14px bold label, 13x24 padding), and
// site-header.css must not re-declare their size with !important, which is how
// the header button previously ended up smaller than the rest of the site.
const CTA_SELECTOR = '.website-consultation';
const MOBILE_CTA_SELECTOR = '.website-mobile-consultation';

test('the header consultation buttons take the shared page-CTA size, not a nav size', () => {
  const $ = load(template);
  for (const selector of [CTA_SELECTOR, MOBILE_CTA_SELECTOR]) {
    assert.equal($(selector).length, 1, selector + ' must exist in templates/site-header.html once');
  }

  const rules = [];
  for (const file of NAV_STYLESHEETS) {
    for (const rule of topLevelRules(read(file))) {
      if (!coversItem(rule.selector, CTA_SELECTOR)) continue;
      const declarations = ['font-size', 'min-height', 'padding', 'border-radius']
        .filter(property => new RegExp(property + '\\s*:').test(rule.body));
      if (declarations.length) rules.push({file, selector: rule.selector, declarations, important: /!important/.test(rule.body)});
    }
  }

  const overrides = rules.filter(rule => rule.file.endsWith('site-header.css') && rule.important);
  assert.deepEqual(overrides, [],
    'site-header.css must not re-size the header CTA with !important; let the shared CTA rule own it: '
    + overrides.map(rule => rule.selector).join(', '));

  const shared = rules.filter(rule => rule.file.endsWith('typography-consistency.css') && rule.important && rule.declarations.includes('font-size'));
  assert.equal(shared.length, 1,
    'exactly one !important rule must set the header CTA size; found ' + shared.length
    + (shared.length ? ': ' + shared.map(rule => rule.file + ' ' + rule.selector).join(', ') : ''));

  assert.ok(coversItem(shared[0].selector, CTA_SELECTOR),
    'the shared CTA rule must cover the desktop header consultation button');
  assert.ok(shared[0].selector.includes(MOBILE_CTA_SELECTOR),
    'the same header CTA rule must cover the mobile-menu consultation button');

  // The shared CTA rule sets display:inline-flex!important, so the mobile-menu
  // CTA needs an explicit visibility pin per breakpoint or it leaks into the
  // desktop bar and overflows the header.
  const headerCss = read('site/assets/site-header.css');
  assert.match(headerCss,
    /@media\(min-width:1024px\)\{html body header \.website-main-navigation>a\.website-mobile-consultation\{display:none!important\}\}/,
    'the mobile-menu consultation must stay out of the desktop bar');
  assert.match(headerCss,
    /@media\(max-width:1023px\)\{html body header \.website-main-navigation>a\.website-mobile-consultation\{display:block!important\}\}/,
    'the mobile-menu consultation must still show inside the opened mobile menu');

  // The shared CTA values, so the header button cannot drift back to nav scale.
  assert.match(shared[0].file, /typography-consistency\.css$/);
  const ctaBody = topLevelRules(read('site/assets/typography-consistency.css'))
    .find(rule => coversItem(rule.selector, CTA_SELECTOR)).body;
  assert.match(ctaBody, /font-size\s*:\s*14px\s*!important/);
  assert.match(ctaBody, /min-height\s*:\s*48px\s*!important/);
  assert.match(ctaBody, /padding\s*:\s*13px 24px\s*!important/);

  // Neither header CTA may be governed by the site-wide CTA selector, because
  // that rule declares display:inline-flex!important and would lift the menu CTA
  // into the desktop bar (and the desktop CTA onto phones). The header CTA rule
  // therefore must not declare display at all.
  assert.ok(!/display\s*:/.test(ctaBody),
    'the header CTA rule must not set display: the navigation owns CTA visibility');
  for (const file of NAV_STYLESHEETS) {
    for (const rule of topLevelRules(read(file))) {
      if (!/^html body :is\(a,button\):is\(/.test(rule.selector)) continue;
      assert.ok(!coversItem(rule.selector, CTA_SELECTOR) && !coversItem(rule.selector, MOBILE_CTA_SELECTOR),
        'the site-wide CTA rule must not include the header consultation links: ' + file);
    }
  }
});
