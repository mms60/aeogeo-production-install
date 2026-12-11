'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {createGuestPlanCheckout} = require('../netlify/functions/lib/guest-plan-checkout');

const ENV = {
  PUBLIC_SITE_URL: 'https://aeogeosearch.com',
  BILLING_ENABLED: 'true',
  BILLING_REVIEW_COMPLETE: 'true',
  PLAN_LIMITS_APPROVED: 'true',
  ADVANCED_PLANS_READY: 'true',
  LIVE_PAYMENTS_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_live_test123',
  STRIPE_PRICE_STARTER_MONTH: 'price_starter_month'
};
const KEYS = Object.keys(ENV);
const event = body => ({
  httpMethod: 'POST',
  headers: {origin: 'https://aeogeosearch.com', 'content-type': 'application/json'},
  body: JSON.stringify(body)
});

function harness({customers = [], subscriptions = [], live = true} = {}) {
  const calls = [];
  const db = async path => {
    calls.push({kind: 'db', path});
    if (path.startsWith('geo_plan_catalog')) return [{approved: true}];
    return null;
  };
  const stripe = async (path, options = {}) => {
    calls.push({kind: 'stripe', path, options});
    if (path.startsWith('prices/')) return {id: ENV.STRIPE_PRICE_STARTER_MONTH, active: true, currency: 'usd', unit_amount: 4900, livemode: live, product: 'prod_starter', recurring: {interval: 'month', interval_count: 1}};
    if (path === 'products/prod_starter') return {id: 'prod_starter', active: true};
    if (path.startsWith('customers?email=')) return {data: customers};
    if (path === 'customers') return {id: 'cus_guest', livemode: live};
    if (path.startsWith('subscriptions?customer=')) return {has_more: false, data: subscriptions};
    if (path === 'checkout/sessions') return {id: 'cs_guest', url: 'https://checkout.stripe.com/c/pay/cs_guest', expires_at: Math.floor(Date.now() / 1000) + 3600, status: 'open'};
    throw new Error('unexpected stripe path ' + path);
  };
  const checkout = createGuestPlanCheckout({
    db, stripe, env: ENV, mode: () => (live ? 'live' : 'test'),
    now: () => Date.parse('2026-12-11T00:00:00Z'),
    siteOrigin: () => 'https://aeogeosearch.com'
  });
  return {checkout, calls};
}

test('a guest buyer gets a Stripe session without an account', async () => {
  const previous = {};
  for (const key of KEYS) { previous[key] = process.env[key]; process.env[key] = ENV[key]; }
  try {
    const {checkout, calls} = harness();
    const result = await checkout.handler(event({plan: 'starter', interval: 'month', email: 'Buyer@Example.com'}));
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body).url, 'https://checkout.stripe.com/c/pay/cs_guest');

    const session = calls.filter(c => c.kind === 'stripe' && c.path === 'checkout/sessions').pop();
    assert.equal(session.options.data.mode, 'subscription');
    assert.equal(session.options.data['line_items[0][price]'], 'price_starter_month');
    assert.equal(session.options.data['metadata[source]'], 'guest_plan_checkout');
    assert.equal(session.options.data['metadata[guest_email]'], 'buyer@example.com');
    assert.equal(session.options.data['metadata[user_id]'], undefined);
    assert.equal(session.options.data['subscription_data[metadata][user_id]'], undefined);
    // No account is created, so the form cannot be used to make users.
    assert.equal(calls.filter(c => c.path.startsWith('rpc/')).length, 0);
  } finally {
    for (const key of KEYS) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('an email with a paid subscription cannot start a second one', async () => {
  const previous = {};
  for (const key of KEYS) { previous[key] = process.env[key]; process.env[key] = ENV[key]; }
  try {
    const {checkout, calls} = harness({
      customers: [{id: 'cus_existing', livemode: true, email: 'buyer@example.com'}],
      subscriptions: [{id: 'sub_existing', status: 'active'}]
    });
    const result = await checkout.handler(event({plan: 'starter', interval: 'month', email: 'buyer@example.com'}));
    assert.equal(result.statusCode, 409);
    assert.match(JSON.parse(result.body).error, /already has a plan/);
    assert.equal(calls.filter(c => c.kind === 'stripe' && c.path === 'checkout/sessions').length, 0);
  } finally {
    for (const key of KEYS) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('the guest form rejects a bad email and an unknown plan', async () => {
  const previous = {};
  for (const key of KEYS) { previous[key] = process.env[key]; process.env[key] = ENV[key]; }
  try {
    const {checkout, calls} = harness();
    const badEmail = await checkout.handler(event({plan: 'starter', interval: 'month', email: 'not-an-email'}));
    assert.equal(badEmail.statusCode, 400);
    const badPlan = await checkout.handler(event({plan: 'gold', interval: 'month', email: 'buyer@example.com'}));
    assert.equal(badPlan.statusCode, 400);
    assert.equal(calls.filter(c => c.kind === 'stripe').length, 0);
  } finally {
    for (const key of KEYS) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});
