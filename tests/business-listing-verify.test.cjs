'use strict';
// The paid return page is the buyer's fastest path to the packet. These tests
// run the real handler with Stripe and the database stubbed, so they prove the
// packet is built from the saved order and only released for a paid session.

const {test} = require('node:test');
const assert = require('node:assert/strict');

const ORDER = '11111111-1111-4111-8111-111111111111';
const SESSION = 'cs_test_verify123456';

function stub(request, exports) {
  const path = require.resolve(request);
  require.cache[path] = {id: path, filename: path, loaded: true, exports};
}

const state = {session: null, order: null, patches: [], orderReads: 0};

stub('../netlify/functions/lib/stripe', {stripe: async () => state.session});
stub('../netlify/functions/lib/db', {
  db: async (path, options = {}) => {
    if (path.startsWith('business_listing_orders?id=eq.')) {
      if ((options.method || 'GET') === 'PATCH') {
        state.patches.push({path, body: options.body});
        return null;
      }
      state.orderReads += 1;
      return state.order ? [{...state.order}] : [];
    }
    throw new Error('Unexpected database path: ' + path);
  }
});

const verify = require('../netlify/functions/business-listing-verify');

function session(overrides = {}) {
  return {
    id: SESSION,
    object: 'checkout.session',
    status: 'complete',
    payment_status: 'paid',
    livemode: false,
    currency: 'usd',
    amount_total: 19700,
    client_reference_id: ORDER,
    metadata: {product: 'business-listing-builder', tier: 'mid', order_id: ORDER},
    ...overrides
  };
}

function order(overrides = {}) {
  return {
    id: ORDER,
    buyer_email: 'buyer@example.com',
    tier: 'mid',
    amount: 19700,
    currency: 'usd',
    status: 'pending',
    checkout_session_id: SESSION,
    paid_at: null,
    locations: [
      {
        name: 'Dallas Family Dental', website: 'https://dallasfamilydental.com/',
        phone: '(214) 555-0123', email: 'hello@dallasfamilydental.com',
        address: '123 Main St', city: 'Dallas', state: 'TX', zip: '75201',
        country: 'United States', category: 'Dentist', hours: 'Mon-Fri 9am-5pm',
        description: 'Gentle family dentistry in Dallas.', services: 'Cleanings, Implants',
        facebookPage: '', linkedinPage: ''
      },
      {
        name: 'Plano Family Dental', website: 'https://planofamilydental.com/',
        phone: '(972) 555-0140', email: 'hello@planofamilydental.com',
        address: '9 Elm St', city: 'Plano', state: 'TX', zip: '75024',
        country: 'United States', category: 'Dentist', hours: 'Mon-Fri 8am-4pm',
        description: '', services: 'Cleanings', facebookPage: '', linkedinPage: ''
      }
    ],
    ...overrides
  };
}

function event(id = SESSION) {
  return {httpMethod: 'GET', queryStringParameters: {session_id: id}};
}

module.exports = {};

test('a paid session returns the built packet and marks the order paid', async () => {
  state.session = session();
  state.order = order();
  state.patches = [];
  state.orderReads = 0;

  const response = await verify.handler(event());
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 200);
  assert.equal(body.paid, true);
  assert.equal(body.tier, 'mid');
  assert.equal(body.order_id, ORDER);
  for (const text of ['BUSINESS LISTING BUILDER', 'Dallas Family Dental', 'Plano Family Dental',
    'Google Business Profile', 'Bing Places', 'Facebook Business Page', 'LinkedIn Company Page',
    'Mid-tier extras', '12-photo checklist']) {
    assert.match(body.packet, new RegExp(text, 'i'), text);
  }
  assert.match(body.packet, /Prepared for: buyer@example\.com/);
  assert.doesNotMatch(body.packet, /undefined|null/);
  assert.equal(state.patches.length, 1);
  assert.equal(state.patches[0].body.status, 'paid');
  assert.match(state.patches[0].path, /status=neq\.refunded/, 'a refund must win a race');
});

test('an unpaid session gets no packet', async () => {
  state.session = session({payment_status: 'unpaid', status: 'open'});
  state.order = order();
  state.patches = [];
  state.orderReads = 0;

  const response = await verify.handler(event());
  const body = JSON.parse(response.body);

  assert.equal(response.statusCode, 402);
  assert.equal(body.paid, false);
  assert.equal(state.orderReads, 0);
});

test('a refunded order is refused', async () => {
  state.session = session();
  state.order = order({status: 'refunded', paid_at: '2026-12-01T00:00:00Z'});

  const response = await verify.handler(event());
  assert.equal(response.statusCode, 403);
  assert.equal(JSON.parse(response.body).code, 'BL_ORDER_INACTIVE');
});

test('a receipt for another product, price or order is refused', async () => {
  state.order = order();

  state.session = session({metadata: {product: 'other', tier: 'mid', order_id: ORDER}});
  assert.equal((await verify.handler(event())).statusCode, 403);

  state.session = session({amount_total: 6700});
  assert.equal((await verify.handler(event())).statusCode, 403);

  state.session = session({client_reference_id: '22222222-2222-4222-8222-222222222222'});
  assert.equal((await verify.handler(event())).statusCode, 403);

  state.session = session({id: 'cs_test_other123456'});
  const mismatch = await verify.handler(event('cs_test_other123456'));
  assert.equal(mismatch.statusCode, 403);
  assert.equal(JSON.parse(mismatch.body).code, 'BL_MISMATCH');
});

test('a bad session id is refused before Stripe is called', async () => {
  state.session = session();
  const response = await verify.handler(event('not-a-session'));
  assert.equal(response.statusCode, 400);
});
