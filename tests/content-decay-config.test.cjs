'use strict';

// Content Decay test mode must not run on the production site. CONTEXT is not
// available inside Netlify functions, so the guard reads the deploy origin that
// is available at runtime instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const {environment} = require('../netlify/functions/lib/content-decay-config');

const testMode = {CONTENT_DECAY_TEST_MODE: 'true'};

test('test mode is refused on the production site without CONTEXT', () => {
  for (const env of [
    {...testMode, URL: 'https://aeogeosearch.com'},
    {...testMode, URL: 'https://www.aeogeosearch.com'},
    {...testMode, URL: 'https://aeogeosearch.com.'},
    {...testMode, PUBLIC_SITE_URL: 'https://aeogeosearch.com'},
    {...testMode, URL: 'https://aeogeosearch-site.netlify.app'},
    {...testMode, PUBLIC_SITE_URL: 'https://aeogeosearch-site.netlify.app'},
    {...testMode, CONTEXT: 'deploy-preview', URL: 'https://aeogeosearch.com'}
  ]) {
    assert.throws(
      () => environment(env),
      error => error.code === 'CONTENT_DECAY_TEST_IN_PRODUCTION' && error.status === 503,
      JSON.stringify(env)
    );
  }
});

test('a branch or test deploy can still use test mode', () => {
  assert.equal(environment({
    ...testMode,
    URL: 'https://aeogeosearch.com',
    PUBLIC_SITE_URL: 'https://deploy-preview-12--aeo-test.netlify.app'
  }), 'test');

  assert.equal(environment({
    ...testMode,
    URL: 'https://aeogeosearch-test.netlify.app'
  }), 'test');
});

test('CONTEXT is not consulted in either direction', () => {
  assert.equal(environment({
    ...testMode,
    CONTEXT: 'production',
    PUBLIC_SITE_URL: 'https://deploy-preview-12--aeo-test.netlify.app'
  }), 'test');

  assert.throws(
    () => environment({
      ...testMode,
      CONTEXT: 'branch-deploy',
      PUBLIC_SITE_URL: 'https://aeogeosearch.com'
    }),
    error => error.code === 'CONTENT_DECAY_TEST_IN_PRODUCTION'
  );
});

test('without the test-mode flag the environment stays live', () => {
  assert.equal(environment({URL: 'https://aeogeosearch.com'}), 'live');
  assert.equal(environment({}), 'live');
});
