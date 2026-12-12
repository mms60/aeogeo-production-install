'use strict';

// Two simultaneous checkout calls with the same attempt id race the unique
// (user_id, attempt_id) insert. The loser must reuse the winner's row (and any
// session already on it) instead of surfacing the generic 503.

const test = require('node:test');
const assert = require('node:assert/strict');
const {createCompetitorIntelligence, PRICE_IDS} = require('../netlify/functions/lib/competitor-intelligence');

const USER = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
const CHECKOUT_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = 'cs_test_race_session';
const SESSION_URL = 'https://checkout.stripe.com/c/pay/' + SESSION_ID;

function setup(winner) {
  const state = {posts: 0, patches: [], sessionCreates: [], attempt: null};
  const db = async (path, opts = {}) => {
    const [table, query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    if (table === 'geo_competitor_checkouts') {
      if (opts.method === 'POST') {
        state.posts += 1;
        // The concurrent request commits its row first, then this insert fails
        // the unique constraint.
        state.attempt = winner;
        throw Object.assign(new Error('duplicate key value violates unique constraint "geo_competitor_checkouts_user_id_attempt_id_key"'), {code: '23505'});
      }
      if (opts.method === 'PATCH') {
        state.patches.push({id: String(params.get('id') || '').replace(/^eq\./, ''), body: opts.body});
        Object.assign(state.attempt, opts.body);
        return [];
      }
      if (params.get('attempt_id') || params.get('id')) {
        return state.attempt ? [{...state.attempt}] : [];
      }
      return [];
    }
    if (table === 'geo_competitor_entitlements') return [];
    throw new Error('Unexpected database path: ' + path);
  };
  const stripe = async (path, opts = {}) => {
    if (path.startsWith('prices/')) {
      return {
        id: PRICE_IDS.single, active: true, livemode: false, currency: 'usd',
        unit_amount: 2600, billing_scheme: 'per_unit', transform_quantity: null,
        custom_unit_amount: null, type: 'one_time'
      };
    }
    if (path === 'checkout/sessions' && opts.method === 'POST') {
      state.sessionCreates.push(opts.idempotency);
      return {id: SESSION_ID, livemode: false, url: SESSION_URL};
    }
    if (path === 'checkout/sessions/' + SESSION_ID) {
      return {id: SESSION_ID, status: 'open', url: SESSION_URL};
    }
    throw new Error('Unexpected Stripe path: ' + path);
  };
  const service = createCompetitorIntelligence({
    env: {
      CONTEXT: 'dev',
      COMPETITOR_ALLOW_TEST_IN_SANDBOX: 'true',
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
      PUBLIC_SITE_URL: 'https://aegeosearch-test.netlify.app'
    },
    stripe,
    db,
    authUser: async () => ({id: USER, email: 'owner@example.test'}),
    credential: () => ({mode: 'test', key: 'sk_test_fake'}),
    portalConfiguration: async () => {},
    normalURL: value => new URL(value),
    now: () => Date.parse('2026-11-30T20:00:00Z')
  });
  return {service, state};
}

function checkout(service) {
  return service.handler({
    httpMethod: 'POST',
    queryStringParameters: {action: 'checkout'},
    headers: {},
    body: JSON.stringify({plan: 'single', attemptId: ATTEMPT, targetUrl: 'https://client.example/'})
  });
}

const winnerRow = (overrides = {}) => ({
  id: CHECKOUT_ID,
  user_id: USER,
  attempt_id: ATTEMPT,
  plan: 'single',
  price_id: PRICE_IDS.single,
  amount: 2600,
  target_url: 'https://client.example',
  livemode: false,
  state: 'open',
  session_id: null,
  checkout_url: null,
  created_at: '2026-11-30T20:00:00Z',
  ...overrides
});

test('a checkout that loses the attempt-id race reuses the winner session', async () => {
  const {service, state} = setup(winnerRow({session_id: SESSION_ID, checkout_url: SESSION_URL}));
  const response = await checkout(service);

  assert.equal(response.statusCode, 200, 'the loser is not a 503');
  const body = JSON.parse(response.body);
  assert.equal(body.url, SESSION_URL);
  assert.equal(body.checkoutId, CHECKOUT_ID);
  assert.equal(state.posts, 1, 'one insert was attempted');
  assert.deepEqual(state.sessionCreates, [], 'the open session is reused, not recreated');
  assert.deepEqual(state.patches, [], 'the winner owns the session write');
});

test('a checkout that loses the race before the session exists finishes through Stripe idempotency', async () => {
  const {service, state} = setup(winnerRow());
  const response = await checkout(service);

  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.url, SESSION_URL);
  assert.equal(body.checkoutId, CHECKOUT_ID);
  assert.deepEqual(state.sessionCreates, ['competitor-checkout-v1:' + CHECKOUT_ID],
    'both requests share the winner row, so Stripe idempotency returns one session');
  assert.equal(state.patches.length, 1);
  assert.equal(state.patches[0].id, CHECKOUT_ID);
  assert.equal(state.patches[0].body.session_id, SESSION_ID);
});
