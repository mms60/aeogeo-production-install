'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  PRODUCT,
  PLANS,
  planFor,
  validateLocations,
  buildPacket,
} = require('../netlify/functions/lib/business-listing');
const { makeBusinessListingWebhook } = require('../netlify/functions/lib/business-listing-webhook');

const baseLocation = {
  name: 'Dallas Family Dental',
  website: 'dallasfamilydental.com',
  phone: '(214) 555-0123',
  email: 'hello@dallasfamilydental.com',
  address: '123 Main St, Suite 100',
  city: 'Dallas',
  state: 'TX',
  zip: '75201',
  country: 'United States',
  category: 'Dentist',
  hours: 'Mon-Fri 9am-5pm',
  description: 'Gentle family dentistry in Dallas.',
  services: 'Cleanings, Implants, Emergency care',
  facebookPage: '',
  linkedinPage: '',
};

test('the server catalog uses the live Stripe amounts and location caps', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(PLANS).map(([key, plan]) => [key, [plan.amount, plan.maxLocations]])),
    { beginner: [6700, 1], mid: [19700, 5], pro: [49700, 25] }
  );
  assert.equal(planFor('premium'), null);
});

test('locations are normalized, required fields are enforced, and tier caps hold', () => {
  const normal = validateLocations([baseLocation], PLANS.beginner);
  assert.equal(normal.error, undefined);
  assert.equal(normal.locations[0].website, 'https://dallasfamilydental.com/');
  assert.equal(normal.locations[0].name, 'Dallas Family Dental');

  assert.match(validateLocations([], PLANS.beginner).error, /at least one/i);
  assert.match(validateLocations([baseLocation, baseLocation], PLANS.beginner).error, /up to 1/i);
  assert.match(validateLocations([{ ...baseLocation, email: 'bad' }], PLANS.beginner).error, /valid business email/i);
  assert.match(validateLocations([{ ...baseLocation, website: 'javascript:alert(1)' }], PLANS.beginner).error, /valid website/i);
  assert.match(validateLocations([{ ...baseLocation, facebookPage: 'not a url' }], PLANS.beginner).error, /Facebook URL/i);
});

test('the paid packet contains all four platforms and the tier-specific work', () => {
  const beginner = validateLocations([baseLocation], PLANS.beginner).locations;
  const packet = buildPacket({
    tier: 'beginner',
    email: 'buyer@example.com',
    locations: beginner,
    orderId: '11111111-1111-4111-8111-111111111111',
    paidAt: '2026-12-06T00:00:00Z',
  });
  for (const text of ['BUSINESS LISTING BUILDER', 'Google Business Profile', 'Bing Places', 'Facebook Business Page', 'LinkedIn Company Page', 'Dallas Family Dental', 'Copy-paste assets', '12-photo checklist']) {
    assert.match(packet, new RegExp(text, 'i'), text);
  }
  assert.doesNotMatch(packet, /Mid-tier extras/);
  assert.doesNotMatch(packet, /undefined|null/i);

  const pro = buildPacket({
    tier: 'pro',
    email: 'buyer@example.com',
    locations: beginner,
    orderId: '11111111-1111-4111-8111-111111111111',
    paidAt: '2026-12-06T00:00:00Z',
  });
  for (const text of ['Mid-tier extras', 'Professional-tier extras', 'Staggered multi-location rollout', 'Quarterly audit template', '30-minute 1:1 onboarding call']) {
    assert.match(pro, new RegExp(text, 'i'), text);
  }
});

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = 'cs_test_webhook123';

function listingOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    buyer_email: 'buyer@example.com',
    tier: 'beginner',
    amount: 6700,
    currency: 'usd',
    status: 'pending',
    checkout_session_id: SESSION_ID,
    paid_at: null,
    ...overrides,
  };
}

function listingSession(overrides = {}) {
  return {
    id: SESSION_ID,
    object: 'checkout.session',
    livemode: false,
    status: 'complete',
    payment_status: 'paid',
    amount_total: 6700,
    currency: 'usd',
    client_reference_id: ORDER_ID,
    metadata: { product: PRODUCT, tier: 'beginner', order_id: ORDER_ID },
    ...overrides,
  };
}

function webhookHarness({ row = listingOrder(), session = listingSession(), intent = null } = {}) {
  const state = { row: { ...row }, session, intent, patches: [] };
  const db = async (path, options = {}) => {
    assert.match(path, /^business_listing_orders\?/);
    if ((options.method || 'GET') === 'GET') return state.row ? [{ ...state.row }] : [];
    if (options.method !== 'PATCH') throw new Error('Unexpected database method');
    if (path.includes('status=neq.refunded') && state.row.status === 'refunded') return [];
    if (path.includes('status=eq.pending') && state.row.status !== 'pending') return [];
    if (path.includes('status=in.(pending,paid,refunded)') && !['pending', 'paid', 'refunded'].includes(state.row.status)) return [];
    state.row = { ...state.row, ...options.body };
    state.patches.push(options.body);
    return [{ ...state.row }];
  };
  const stripe = async path => {
    if (path.startsWith('checkout/sessions/')) return { ...state.session };
    if (path.startsWith('payment_intents/')) {
      if (!state.intent) throw new Error('No payment intent fixture');
      return { ...state.intent };
    }
    throw new Error('Unexpected Stripe path: ' + path);
  };
  return { state, handle: makeBusinessListingWebhook({ db, stripe }) };
}

test('the shared webhook records a paid order without the success page', async () => {
  const { state, handle } = webhookHarness();
  const session = listingSession();
  const result = await handle({
    id: 'evt_listing_paid',
    type: 'checkout.session.completed',
    livemode: false,
    created: 1765000000,
    data: { object: session },
  });
  assert.equal(result.paid, true);
  assert.equal(state.row.status, 'paid');
  assert.equal(state.row.checkout_session_id, SESSION_ID);
  assert.equal(state.row.paid_at, new Date(1765000000 * 1000).toISOString());
});

test('the webhook handles an async payment success and leaves an unpaid completion pending', async () => {
  const paid = webhookHarness();
  const paidResult = await paid.handle({
    id: 'evt_listing_async_paid',
    type: 'checkout.session.async_payment_succeeded',
    livemode: false,
    data: { object: listingSession() },
  });
  assert.equal(paidResult.paid, true);
  assert.equal(paid.state.row.status, 'paid');

  const unpaid = webhookHarness({ session: listingSession({ payment_status: 'unpaid' }) });
  const unpaidResult = await unpaid.handle({
    id: 'evt_listing_unpaid',
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: listingSession({ payment_status: 'unpaid' }) },
  });
  assert.equal(unpaidResult.ignored, 'unpaid');
  assert.equal(unpaid.state.row.status, 'pending');
});

test('an expired session cancels a pending order but never a paid one', async () => {
  const pending = webhookHarness({ session: listingSession({ status: 'expired', payment_status: 'unpaid' }) });
  const expired = await pending.handle({
    id: 'evt_listing_expired',
    type: 'checkout.session.expired',
    livemode: false,
    data: { object: listingSession({ status: 'expired', payment_status: 'unpaid' }) },
  });
  assert.equal(expired.cancelled, true);
  assert.equal(pending.state.row.status, 'cancelled');

  const paid = webhookHarness({ row: listingOrder({ status: 'paid', paid_at: '2025-12-06T00:00:00.000Z' }), session: listingSession({ status: 'expired', payment_status: 'unpaid' }) });
  const ignored = await paid.handle({
    id: 'evt_listing_expired_paid',
    type: 'checkout.session.expired',
    livemode: false,
    data: { object: listingSession({ status: 'expired', payment_status: 'unpaid' }) },
  });
  assert.equal(ignored.ignored, 'paid');
  assert.equal(paid.state.row.status, 'paid');
});

test('a refund marks the order refunded, including when metadata is only on the payment intent', async () => {
  const direct = webhookHarness({ row: listingOrder({ status: 'paid', paid_at: '2025-12-06T00:00:00.000Z' }) });
  const result = await direct.handle({
    id: 'evt_listing_refund',
    type: 'charge.refunded',
    livemode: false,
    data: { object: { object: 'charge', livemode: false, metadata: { product: PRODUCT, order_id: ORDER_ID } } },
  });
  assert.equal(result.refunded, true);
  assert.equal(direct.state.row.status, 'refunded');

  const fallback = webhookHarness({
    row: listingOrder({ status: 'paid', paid_at: '2025-12-06T00:00:00.000Z' }),
    intent: { id: 'pi_listing', livemode: false, metadata: { product: PRODUCT, order_id: ORDER_ID } },
  });
  const fallbackResult = await fallback.handle({
    id: 'evt_listing_refund_pi',
    type: 'charge.refunded',
    livemode: false,
    data: { object: { object: 'charge', livemode: false, metadata: {}, payment_intent: 'pi_listing' } },
  });
  assert.equal(fallbackResult.refunded, true);
  assert.equal(fallback.state.row.status, 'refunded');
});

test('the webhook ignores another product and does not revert a refund to paid', async () => {
  const other = webhookHarness();
  assert.equal(await other.handle({
    id: 'evt_other',
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: { id: 'cs_test_other', metadata: { product: 'content_decay' } } },
  }), null);

  const refunded = webhookHarness({ row: listingOrder({ status: 'refunded', paid_at: '2025-12-06T00:00:00.000Z' }) });
  const result = await refunded.handle({
    id: 'evt_listing_replay',
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: listingSession() },
  });
  assert.equal(result.ignored, 'refunded');
  assert.equal(refunded.state.row.status, 'refunded');
});
