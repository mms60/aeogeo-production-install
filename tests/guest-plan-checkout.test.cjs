'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {createGuestPlanCheckout} = require('../netlify/functions/lib/guest-plan-checkout');

const UID = '9db3f346-8fd2-4b6b-9750-1713dcde92b0';
const ENV = {
  PUBLIC_SITE_URL: 'https://aeogeosearch.com',
  SUPABASE_URL: 'https://demo.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  BILLING_ENABLED: 'true',
  BILLING_REVIEW_COMPLETE: 'true',
  PLAN_LIMITS_APPROVED: 'true',
  ADVANCED_PLANS_READY: 'true',
  LIVE_PAYMENTS_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_live_test123',
  STRIPE_PRICE_STARTER_MONTH: 'price_starter_month',
  STRIPE_PRICE_STARTER_YEAR: 'price_starter_year'
};
const KEYS = Object.keys(ENV);
const event = body => ({
  httpMethod: 'POST',
  headers: {origin: 'https://aeogeosearch.com', 'content-type': 'application/json'},
  body: JSON.stringify(body)
});

function harness({existingUser = null} = {}) {
  const calls = [];
  const db = async (path, options = {}) => {
    calls.push({kind: 'db', path, options});
    if (path.startsWith('geo_plan_catalog')) return [{approved: true}];
    if (path.startsWith('geo_subscriptions')) return [];
    if (path === 'rpc/geo_checkout_claim') return {allowed: true, attempt_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', customer_id: null, plan: options.body.p_plan};
    if (path.startsWith('rpc/geo_checkout_')) return true;
    return null;
  };
  const stripe = async (path, options = {}) => {
    calls.push({kind: 'stripe', path, options});
    if (path.startsWith('prices/')) return {id: ENV.STRIPE_PRICE_STARTER_MONTH, active: true, currency: 'usd', unit_amount: 4900, livemode: true, product: 'prod_starter', recurring: {interval: 'month', interval_count: 1}};
    if (path === 'products/prod_starter') return {id: 'prod_starter', active: true};
    if (path === 'customers') return {id: 'cus_guest'};
    if (path.startsWith('subscriptions?customer=')) return {has_more: false, data: []};
    if (path === 'checkout/sessions') return {id: 'cs_guest', url: 'https://checkout.stripe.com/c/pay/cs_guest', expires_at: Math.floor(Date.now() / 1000) + 3600, status: 'open'};
    throw new Error('unexpected stripe path ' + path);
  };
  const fetchImpl = async (url, init = {}) => {
    calls.push({kind: 'fetch', url, init});
    const json = (status, body) => ({ok: status < 400, status, json: async () => body});
    if (url.includes('/auth/v1/admin/users?')) return json(200, {users: existingUser ? [existingUser] : []});
    if (url.endsWith('/auth/v1/admin/users') && init.method === 'POST') return json(200, {id: UID, email: JSON.parse(init.body).email});
    return json(500, {});
  };
  const checkout = createGuestPlanCheckout({
    db, stripe, fetchImpl, env: ENV, mode: () => 'live',
    now: () => Date.parse('2026-12-11T00:00:00Z'),
    uuid: (() => { let n = 0; return () => 'bbbbbbb' + (++n) + '-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; })()
  });
  return {checkout, calls};
}

test('a guest buyer gets a Stripe session without signing in', async () => {
  const previous = {};
  for (const key of KEYS) { previous[key] = process.env[key]; process.env[key] = ENV[key]; }
  try {
    const {checkout, calls} = harness();
    const result = await checkout.handler(event({plan: 'starter', interval: 'month', email: 'Buyer@Example.com'}));
    assert.equal(result.statusCode, 200);
    const body = JSON.parse(result.body);
    assert.equal(body.url, 'https://checkout.stripe.com/c/pay/cs_guest');
    assert.equal(body.newAccount, true);

    const created = calls.find(c => c.kind === 'fetch' && c.init.method === 'POST');
    assert.equal(JSON.parse(created.init.body).email, 'buyer@example.com');
    const session = calls.filter(c => c.kind === 'stripe' && c.path === 'checkout/sessions').pop();
    assert.equal(session.options.data.mode, 'subscription');
    assert.equal(session.options.data['line_items[0][price]'], 'price_starter_month');
    assert.equal(session.options.data['subscription_data[metadata][user_id]'], UID);
    assert.equal(session.options.data['subscription_data[metadata][plan]'], 'starter');
    assert.equal(session.options.data.success_url, 'https://aeogeosearch.com/account/?checkout=success');
    assert.equal(session.options.data.cancel_url, 'https://aeogeosearch.com/geo-audit/#plans');
    assert.ok(calls.some(c => c.path === 'rpc/geo_checkout_bind'));
    assert.ok(calls.some(c => c.path === 'rpc/geo_checkout_release'));
  } finally {
    for (const key of KEYS) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test('an existing email reuses the account and is not created twice', async () => {
  const previous = {};
  for (const key of KEYS) { previous[key] = process.env[key]; process.env[key] = ENV[key]; }
  try {
    const {checkout, calls} = harness({existingUser: {id: UID, email: 'buyer@example.com', email_confirmed_at: '2026-01-01T00:00:00Z'}});
    const result = await checkout.handler(event({plan: 'starter', interval: 'month', email: 'buyer@example.com'}));
    assert.equal(result.statusCode, 200);
    assert.equal(JSON.parse(result.body).newAccount, false);
    assert.equal(calls.filter(c => c.kind === 'fetch' && c.init.method === 'POST').length, 0);
    const session = calls.filter(c => c.kind === 'stripe' && c.path === 'checkout/sessions').pop();
    assert.equal(session.options.data['subscription_data[metadata][user_id]'], UID);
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
