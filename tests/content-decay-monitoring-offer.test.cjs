'use strict';

// The conversion step for the Content Decay row: a paid $49 report is offered
// the Starter monitoring plan. These tests cover the decision rules and the HTTP
// route that the report page calls; the checkout itself remains the shared,
// separately tested plan checkout.

const test = require('node:test');
const assert = require('node:assert/strict');

const USER = '11111111-1111-4111-8111-111111111111';
const PURCHASE = '44444444-4444-4444-8444-444444444444';

const {monitoringOffer} = require('../netlify/functions/lib/content-decay-monitoring-offer');

const now = new Date('2026-11-29T12:00:00Z');

test('a buyer without a subscription is eligible and gets the Starter plan terms', () => {
  const offer = monitoringOffer({purchase: {id: PURCHASE}, subscription: null, now});
  assert.equal(offer.purchased, true);
  assert.equal(offer.eligible, true);
  assert.equal(offer.active, false);
  assert.deepEqual(offer.plan, {
    id: 'starter',
    name: 'Starter',
    monthly: 4900,
    monthlyPages: 300,
    scansPerMonth: 2,
    domains: 1
  });
  assert.equal(offer.interval, 'month');
});

test('an active subscription reads as active and an expired one does not', () => {
  const active = monitoringOffer({
    purchase: {id: PURCHASE},
    subscription: {subscription_id: 'sub_1', paid_through: '2026-12-29T00:00:00Z'},
    now
  });
  assert.equal(active.active, true);

  const expired = monitoringOffer({
    purchase: {id: PURCHASE},
    subscription: {subscription_id: 'sub_1', paid_through: '2026-11-01T00:00:00Z'},
    now
  });
  assert.equal(expired.active, false);

  // A subscription row with no readable end still blocks a second checkout.
  const unknown = monitoringOffer({purchase: {id: PURCHASE}, subscription: {subscription_id: 'sub_1'}, now});
  assert.equal(unknown.active, true);
});

test('an account with no paid report is not offered the subscription', () => {
  const offer = monitoringOffer({purchase: null, subscription: {subscription_id: 'sub_1', paid_through: '2026-12-29T00:00:00Z'}, now});
  assert.equal(offer.purchased, false);
  assert.equal(offer.eligible, false);
  assert.equal(offer.active, true);
});

// GET action=monitoring runs the real handler with the database, auth, config and
// purchase modules stubbed, so routing and the owner-scoped queries are covered
// without a network or a Stripe key.
const state = {};

function reset(overrides = {}) {
  Object.assign(state, {
    session: {id: USER, email: 'buyer@example.com'},
    authError: null,
    purchases: [{id: PURCHASE}],
    subscriptions: [],
    calls: []
  }, overrides);
}

async function user() {
  if (state.authError) throw state.authError;
  return state.session;
}

async function db(path) {
  state.calls.push(path);
  if (path.startsWith('content_decay_purchases')) return state.purchases;
  if (path.startsWith('geo_subscriptions')) return state.subscriptions;
  throw new Error('Unexpected database path: ' + path);
}

const reply = (statusCode, body) => ({
  statusCode,
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify(body)
});

const dbPath = require.resolve('../netlify/functions/lib/db');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    db,
    user,
    reply,
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    signature() {},
    verifySignature() {}
  }
};

// Not used by this route, but imported by the API module.
const purchasesPath = require.resolve('../netlify/functions/lib/content-decay-purchases');
require.cache[purchasesPath] = {
  id: purchasesPath,
  filename: purchasesPath,
  loaded: true,
  exports: {}
};
const configPath = require.resolve('../netlify/functions/lib/content-decay-config');
require.cache[configPath] = {
  id: configPath,
  filename: configPath,
  loaded: true,
  exports: {environment: () => 'test', signingSecret: () => 'x'.repeat(32), freePageLimit: () => 10}
};

const {handler} = require('../netlify/functions/content-decay-api');
const event = () => ({httpMethod: 'GET', queryStringParameters: {action: 'monitoring'}, headers: {}});

test('the monitoring route offers Starter to the signed-in report buyer', async () => {
  reset();
  const response = await handler(event());
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.purchased, true);
  assert.equal(body.eligible, true);
  assert.equal(body.active, false);
  assert.equal(body.plan.monthly, 4900);

  const purchaseQuery = state.calls.find(path => path.startsWith('content_decay_purchases'));
  assert.ok(purchaseQuery, 'the buyer purchase is read');
  assert.match(purchaseQuery, /user_id=eq\.11111111-1111-4111-8111-111111111111/);
  assert.match(purchaseQuery, /status=eq\.paid/);
  const subscriptionQuery = state.calls.find(path => path.startsWith('geo_subscriptions'));
  assert.match(subscriptionQuery, /user_id=eq\.11111111-1111-4111-8111-111111111111/);
});

test('an active subscription is reported so the page does not offer a second one', async () => {
  reset({subscriptions: [{subscription_id: 'sub_1', plan: 'starter', paid_through: '2099-01-01T00:00:00Z'}]});
  const body = JSON.parse((await handler(event())).body);
  assert.equal(body.active, true);
  assert.equal(body.purchased, true);
});

test('an account without a paid report gets no offer', async () => {
  reset({purchases: []});
  const response = await handler(event());
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.purchased, false);
  assert.equal(body.eligible, false);
});

test('the monitoring route requires a signed-in account', async () => {
  reset({authError: Object.assign(new Error('Please sign in.'), {status: 401, code: 'SIGN_IN_REQUIRED'})});
  const response = await handler(event());
  assert.equal(response.statusCode, 401);
  assert.equal(state.calls.length, 0, 'no database read before authentication');
});
