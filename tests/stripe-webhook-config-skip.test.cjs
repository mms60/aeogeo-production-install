'use strict';

// The shared Stripe endpoint calls one handler per product in a row. A product
// whose backing store or configuration is missing must not strand the events
// that billing sync, another product or a later deployment needs: the handler
// is skipped, the rest of the chain runs, and the response is 200. A handler
// that fails while processing still returns 500 so Stripe retries.
//
// The distinction matters because 200 is the one answer Stripe never retries.
// lib/db.js reports every database failure as 503/backend_database, so the guard
// may only skip when the error carries evidence that something is missing — not
// on the status alone. A bare 503, a timeout or an upstream 5xx must still fail.

const test = require('node:test');
const assert = require('node:assert/strict');

const state = {competitorError: null, billingCalls: []};

function stub(request, exports) {
  const path = require.resolve(request);
  require.cache[path] = {id: path, filename: path, loaded: true, exports};
}

const reply = (statusCode, body) => ({statusCode, body: JSON.stringify(body)});

stub('../netlify/functions/lib/db', {
  reply,
  db: async () => { throw new Error('The dispatcher must not query the database.'); },
  user: async () => null
});
stub('../netlify/functions/lib/stripe', {verifyWebhook: () => true});
stub('../netlify/functions/lib/billing-sync', {
  configuredBillingSync: () => ({
    event: async event => {
      state.billingCalls.push(event);
      return {ignored: true};
    }
  })
});

stub('../netlify/functions/lib/competitor-intelligence', {
  configuredCompetitorIntelligence: () => ({
    webhook: async () => {
      if (state.competitorError) throw state.competitorError;
      return false;
    }
  })
});
for (const [name, factory] of [
  ['content-service', 'configuredContentService'],
  ['guest-service-checkout', 'configuredGuestServiceCheckout'],
  ['service-checkout', 'configuredServiceCheckout']
]) {
  stub('../netlify/functions/lib/' + name, {[factory]: () => ({webhook: async () => false})});
}
// The shared endpoint also asks the business listing handler first; it is not
// the subject of this test, so it answers "not mine" without touching a store.
stub('../netlify/functions/lib/business-listing-webhook', {
  configuredBusinessListingWebhook: () => async () => false
});
stub('../netlify/functions/lib/entity-purchases', {handleWebhook: async () => false});
stub('../netlify/functions/lib/studio-link', {handleStudioWebhook: async () => false});
stub('../netlify/functions/lib/content-decay-purchases', {handleWebhook: async () => false});

const {handler} = require('../netlify/functions/stripe-webhook');

// Exactly what lib/db.js throws for the 404/PGRST205 a deployment gets before
// the competitor migrations are applied: the public shape is unchanged, and the
// upstream evidence is attached alongside it.
function missingCompetitorStore() {
  return Object.assign(
    new Error('The audit database could not complete this request. Please retry or contact the website owner. Your saved reports have not been removed.'),
    {
      status: 503,
      code: 'backend_database',
      upstreamStatus: 404,
      upstreamCode: 'PGRST205',
      upstreamMessage: "Could not find the table 'public.geo_competitor_entitlements' in the schema cache"
    }
  );
}

// The same public shape with no missing-object evidence: an outage, a timeout or
// an upstream error. Stripe must retry these, so they may never be skipped.
function databaseFailure(upstreamStatus, upstreamMessage) {
  return Object.assign(
    new Error('The audit database could not complete this request. Please retry or contact the website owner. Your saved reports have not been removed.'),
    {status: 503, code: 'backend_database', upstreamStatus, upstreamMessage}
  );
}

const testModeCheckout = (product = 'competitor_intelligence') => ({
  id: 'evt_1UhXyQBIJX5f6Wmhix7CtQ9b',
  type: 'checkout.session.completed',
  livemode: false,
  data: {object: {id: 'cs_test_123', payment_status: 'paid', metadata: {product}}}
});

function call(event) {
  return handler({
    httpMethod: 'POST',
    headers: {'stripe-signature': 'test'},
    body: JSON.stringify(event)
  });
}

function reset(competitorError = null) {
  state.competitorError = competitorError;
  state.billingCalls = [];
}

test('a test-mode checkout still reaches billing sync when the competitor store is absent', async () => {
  reset(missingCompetitorStore());
  const response = await call(testModeCheckout());
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.received, true);
  assert.deepEqual(body.skipped, ['competitor_intelligence']);
  assert.equal(state.billingCalls.length, 1, 'billing sync must still receive the event');
  assert.equal(state.billingCalls[0].id, 'evt_1UhXyQBIJX5f6Wmhix7CtQ9b');
});

test('a raw PGRST205 from a missing table is skipped the same way', async () => {
  reset(Object.assign(new Error('Could not find the table in the schema cache'), {code: 'PGRST205'}));
  const response = await call(testModeCheckout());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body).skipped, ['competitor_intelligence']);
  assert.equal(state.billingCalls.length, 1);
});

test('a bare backend_database 503 is a real failure, not a missing store', async () => {
  reset(Object.assign(
    new Error('The audit database could not complete this request. Please retry or contact the website owner. Your saved reports have not been removed.'),
    {status: 503, code: 'backend_database'}
  ));
  const response = await call(testModeCheckout());
  assert.equal(response.statusCode, 500, 'a status alone must not turn a database failure into a 200');
  assert.equal(state.billingCalls.length, 0);
});

test('a database outage still fails so Stripe retries the event', async () => {
  reset(databaseFailure(503, 'upstream connect error or disconnect/reset before headers'));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
  reset(databaseFailure(504, 'upstream request timeout'));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
  reset(Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'}));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
  assert.equal(state.billingCalls.length, 0, 'an outage must never be reported as handled');
});

test('a 404 that names a missing relation is skipped, a 404 for a row is not', async () => {
  reset(Object.assign(
    new Error('The audit database could not complete this request.'),
    {status: 503, code: 'backend_database', upstreamStatus: 404, upstreamMessage: `relation "public.geo_competitor_reports" does not exist`}
  ));
  assert.equal((await call(testModeCheckout())).statusCode, 200);
  reset(Object.assign(
    new Error('The audit database could not complete this request.'),
    {status: 503, code: 'backend_database', upstreamStatus: 404, upstreamMessage: 'Not found'}
  ));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
});

test('a handler error while processing still fails so Stripe retries', async () => {
  reset(Object.assign(new Error('Stripe webhook livemode mismatch.'), {status: 409}));
  const response = await call(testModeCheckout());
  assert.equal(response.statusCode, 500);
  assert.equal(state.billingCalls.length, 0, 'a real failure must not be reported as handled');
});

test('a 404 or 503 that does not name its configuration still fails', async () => {
  reset(Object.assign(new Error('Stripe checkout session could not be verified.'), {status: 503}));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
  reset(Object.assign(new Error('That scan was not found.'), {status: 404, code: 'CONTENT_DECAY_SCAN_NOT_FOUND'}));
  assert.equal((await call(testModeCheckout())).statusCode, 500);
  assert.equal(state.billingCalls.length, 0, 'only configuration failures may be skipped');
});

test('an unrelated event is untouched when every product handler answers false', async () => {
  reset(null);
  const response = await call(testModeCheckout('audit'));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {received: true, ignored: true});
  assert.equal(state.billingCalls.length, 1);
});
