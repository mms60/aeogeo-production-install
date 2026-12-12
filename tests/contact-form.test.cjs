'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');

const siteDir = path.join(__dirname, '..', 'site');
const homepage = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');

test('the homepage hands the free audit to the self-serve tool, not a lead form', () => {
  const $ = load(homepage);

  assert.equal(
    $('form[data-netlify]').length,
    0,
    'the homepage must not collect audit requests for a manual review nobody has committed to',
  );

  const audit = $('#audit');
  assert.equal(audit.length, 1, 'the audit section must stay on the homepage');
  assert.equal(
    audit.find('a[href="/geo-audit/run/"]').length,
    1,
    'the audit section must link to the tool that produces the report',
  );
  assert.ok(!/business day/i.test(audit.text()), 'the section must not promise a manual review window');

  const pillars = audit
    .find('.ed-scorecard h3')
    .map((i, el) => $(el).text().trim())
    .get();
  assert.deepEqual(pillars, [
    'Content Quality, 35% of the score',
    'AI Readiness, 30% of the score',
    'Technical Foundation, 15% of the score',
    'Authority and Trust, 20% of the score',
  ]);
});

test('the contact page loads the email script once and keeps a live status region', () => {
  const $ = load(fs.readFileSync(path.join(siteDir, 'contact.html'), 'utf8'));
  assert.equal($('script[src^="/assets/contact-form.js"]').length, 1, 'the contact script must load as its own element');
  assert.equal($('#contact-form input[name="subject"]').length, 1, 'the form must carry a subject field');
  const status = $('#contact-status');
  assert.equal(status.length, 1);
  assert.equal(status.attr('role'), 'status');
  assert.equal(status.attr('aria-live'), 'polite');
  assert.notEqual(status.attr('hidden'), undefined, 'the status region starts hidden');
});

test('every page that still posts to Netlify keeps its honeypot and form name', () => {
  const pages = fs
    .readdirSync(siteDir)
    .filter((name) => name.endsWith('.html'))
    .filter((name) => fs.readFileSync(path.join(siteDir, name), 'utf8').includes('data-netlify'));

  assert.ok(pages.length > 0, 'the contact page must keep a Netlify form');

  for (const name of pages) {
    const $ = load(fs.readFileSync(path.join(siteDir, name), 'utf8'));
    const form = $('form[data-netlify]').first();
    assert.ok(form.length, `${name}: data-netlify must sit on a form`);
    assert.ok(form.find('input[name="bot-field"]').length >= 1, `${name}: honeypot input missing`);
    assert.ok(form.find('input[name="form-name"]').length >= 1, `${name}: form-name input missing`);
  }
});
