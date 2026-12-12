'use strict';

// The shared Stripe endpoint routes Competitor Intelligence events first. A
// deliberate refusal there (a refunded charge that cannot prove the invoice, a
// livemode mismatch, an ownership mismatch) is terminal: the handler must
// acknowledge it so Stripe stops retrying, while transient server errors must
// still surface as 500 so Stripe retries them.

const test = require('node:test');
const assert = require('node:assert/strict');

const state = {
  competitorWebhook: async () => false,
  competitorCalls: [],
  billingCalls: []
};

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
    webhook: async event => {
      state.competitorCalls.push(event);
      return state.competitorWebhook(event);
    }
  })
});
for (const [name, factory] of [
  ['content-service', 'configuredContentService'],
  ['guest-service-checkout', 'configuredGuestServiceCheckout'],
  ['service-checkout', 'configuredServiceCheckout']
]) {
  stub('../netlify/functions/lib/' + name, {
    [factory]: () => ({webhook: async () => false})
  });
}
stub('../netlify/functions/lib/entity-purchases', {handleWebhook: async () => false});
stub('../netlify/functions/lib/studio-link', {handleStudioWebhook: async () => false});
stub('../netlify/functions/lib/content-decay-purchases', {handleWebhook: async () => false});
// Main routes more products through this endpoint than the feature branch did.
// Each one must answer false so the event still falls through to billing sync.
stub('../netlify/functions/lib/business-listing-webhook', {
  configuredBusinessListingWebhook: () => async () => false
});
stub('../netlify/functions/lib/humanizer-webhook', {handleHumanizerWebhook: async () => false});
stub('../netlify/functions/lib/guest-plan-grant', {
  configuredGuestPlanGrant: () => ({handle: async () => false})
});

const {handler} = require('../netlify/functions/stripe-webhook');

function reset(competitorWebhook) {
  state.competitorWebhook = competitorWebhook;
  state.competitorCalls = [];
  state.billingCalls = [];
  // Leave the live Stripe key unset so the Content Decay branch stays out of the way.
  delete process.env.STRIPE_SECRET_KEY;
}

const failure = (status, message) => Object.assign(new Error(message), {status});

const event = () => ({
  id: 'evt_competitor_refusal1',
  type: 'checkout.session.completed',
  livemode: true,
  data: {object: {metadata: {product: 'competitor_intelligence'}}}
});

function call(payload) {
  return handler({
    httpMethod: 'POST',
    headers: {'stripe-signature': 'test'},
    body: JSON.stringify(payload)
  });
}

test('a rejected competitor event is acknowledged instead of returned as a 500', async () => {
  reset(async () => { throw failure(409, 'The refunded charge does not prove the invoice that granted this plan.'); });
  const response = await call(event());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {received: true, competitorRefused: true});
  assert.equal(state.competitorCalls.length, 1);
  assert.equal(state.billingCalls.length, 0, 'a refused competitor event never reaches billing sync');
});

test('a payment-required competitor refusal is acknowledged too', async () => {
  reset(async () => { throw failure(402, 'The subscription payment has not settled.'); });
  const response = await call(event());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {received: true, competitorRefused: true});
});

test('a competitor server error still returns 500 so Stripe retries', async () => {
  // Not a configuration failure: main treats a missing store or config as a skip
  // so the other products still run. This is a real server error.
  reset(async () => { throw failure(500, 'The competitor crawl stopped before it finished.'); });
  const response = await call(event());
  assert.equal(response.statusCode, 500);
  assert.match(JSON.parse(response.body).error, /Stripe should retry/);
  assert.equal(state.billingCalls.length, 0);
});

test('an untyped competitor failure still returns 500', async () => {
  reset(async () => { throw new Error('socket hang up'); });
  const response = await call(event());
  assert.equal(response.statusCode, 500);
});

test('an unhandled competitor event still falls through to the other handlers', async () => {
  reset(async () => false);
  const response = await call(event());
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {received: true, ignored: true});
  assert.equal(state.billingCalls.length, 1);
});
