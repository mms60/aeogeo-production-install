'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {createGuestPlanGrant} = require('../netlify/functions/lib/guest-plan-grant');

const UID = '9db3f346-8fd2-4b6b-9750-1713dcde92b0';
const ENV = {
  SUPABASE_URL: 'https://demo.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  STRIPE_SECRET_KEY: 'sk_live_test123'
};

function paidEvent(overrides = {}) {
  return {
    id: 'evt_guest_paid',
    type: 'checkout.session.completed',
    livemode: true,
    data: {
      object: {
        id: 'cs_guest',
        payment_status: 'paid',
        mode: 'subscription',
        livemode: true,
        customer: 'cus_guest',
        subscription: 'sub_guest',
        customer_details: {email: 'Buyer@Example.com'},
        metadata: {source: 'guest_plan_checkout', plan: 'starter', interval: 'month', guest_email: 'buyer@example.com'},
        ...overrides
      }
    }
  };
}

function harness({existingUser = null, subscription = {}, users = []} = {}) {
  const calls = [];
  const db = async (path, options = {}) => { calls.push({kind: 'db', path, options}); return null; };
  const stripe = async (path, options = {}) => {
    calls.push({kind: 'stripe', path, options});
    if (path === 'subscriptions/sub_guest') {
      if (options.method === 'POST') return {id: 'sub_guest'};
      return {id: 'sub_guest', customer: 'cus_guest', livemode: true, metadata: {}, ...subscription};
    }
    throw new Error('unexpected stripe path ' + path);
  };
  const fetchImpl = async (url, init = {}) => {
    calls.push({kind: 'fetch', url, init});
    const json = (status, body) => ({ok: status < 400, status, json: async () => body});
    if (url.includes('/auth/v1/admin/users?')) return json(200, {users: existingUser ? [existingUser] : users});
    if (url.endsWith('/auth/v1/admin/users') && init.method === 'POST') return json(200, {id: UID});
    return json(500, {});
  };
  const grant = createGuestPlanGrant({db, stripe, fetchImpl, env: ENV, mode: () => 'live'});
  return {grant, calls};
}

test('a paid guest plan creates the account and links the subscription', async () => {
  const {grant, calls} = harness();
  const result = await grant.handle(paidEvent());
  assert.equal(result.linked, true);
  assert.equal(result.userId, UID);
  assert.equal(result.newAccount, true);

  const created = calls.find(c => c.kind === 'fetch' && c.init?.method === 'POST');
  assert.equal(JSON.parse(created.init.body).email, 'buyer@example.com');

  const patch = calls.find(c => c.kind === 'stripe' && c.options?.method === 'POST');
  assert.equal(patch.path, 'subscriptions/sub_guest');
  assert.equal(patch.options.data['metadata[user_id]'], UID);

  const row = calls.find(c => c.kind === 'db');
  assert.match(row.path, /^geo_checkout_sessions\?on_conflict=user_id$/);
  assert.equal(row.options.body.user_id, UID);
  assert.equal(row.options.body.customer_id, 'cus_guest');
  assert.equal(row.options.body.livemode, true);
  assert.equal(row.options.body.plan, 'starter');
});

test('an unpaid session creates nothing', async () => {
  const {grant, calls} = harness();
  assert.equal(await grant.handle(paidEvent({payment_status: 'unpaid'})), null);
  assert.equal(await grant.handle(paidEvent({metadata: {source: 'something_else'}})), null);
  assert.equal(calls.length, 0);
});

test('an existing account is reused, not created twice', async () => {
  const {grant, calls} = harness({existingUser: {id: UID, email: 'buyer@example.com'}});
  const result = await grant.handle(paidEvent());
  assert.equal(result.newAccount, false);
  assert.equal(calls.filter(c => c.kind === 'fetch' && c.init?.method === 'POST').length, 0);
  assert.ok(calls.some(c => c.kind === 'db'));
});

test('a subscription already linked to the account is not patched again', async () => {
  const {grant, calls} = harness({existingUser: {id: UID, email: 'buyer@example.com'}, subscription: {metadata: {user_id: UID}}});
  const result = await grant.handle(paidEvent());
  assert.equal(result.linked, true);
  assert.equal(calls.filter(c => c.kind === 'stripe' && c.options?.method === 'POST').length, 0);
  assert.ok(calls.some(c => c.kind === 'db'));
});

test('a subscription for another customer is refused', async () => {
  const {grant} = harness({subscription: {customer: 'cus_other'}});
  await assert.rejects(() => grant.handle(paidEvent()), /does not belong/);
});
