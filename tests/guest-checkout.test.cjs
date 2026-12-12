'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createGuestAccount} = require('../netlify/functions/lib/guest-account');
const {createGuestSigninLink} = require('../netlify/functions/guest-signin-link');

const USER = '11111111-1111-4111-8111-111111111111';
const env = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role',
  PUBLIC_SITE_URL: 'https://aeogeosearch.com'
};

function response(status, body) {
  return {ok: status >= 200 && status < 300, status, json: async () => body};
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({url, options});
    return handler(url, options, calls.length);
  };
  return {fetchImpl, calls};
}

test('an existing email reuses its account', async () => {
  const {fetchImpl, calls} = fakeFetch(() => response(200, {users: [{id: USER, email: 'buyer@example.com'}]}));
  const account = createGuestAccount({env, fetchImpl});

  const found = await account.ensureUser('Buyer@Example.com');

  assert.deepEqual(found, {id: USER, email: 'buyer@example.com', created: false});
  assert.equal(calls.length, 1, 'no create request is made');
  assert.match(calls[0].url, /\/auth\/v1\/admin\/users\?filter=buyer%40example\.com/);
});

test('a new email makes a confirmed account with no password', async () => {
  const {fetchImpl, calls} = fakeFetch((url, options) => {
    if (options.method === 'POST') return response(201, {id: USER, email: 'new@example.com'});
    return response(200, {users: []});
  });
  const account = createGuestAccount({env, fetchImpl});

  const made = await account.ensureUser('new@example.com');

  assert.deepEqual(made, {id: USER, email: 'new@example.com', created: true});
  const create = calls.find(call => call.options.method === 'POST');
  const body = JSON.parse(create.options.body);
  assert.equal(body.email, 'new@example.com');
  assert.equal(body.email_confirm, true);
  assert.equal(body.password, undefined, 'no password is set before payment');
});

test('a create race falls back to the account that now exists', async () => {
  let lists = 0;
  const {fetchImpl} = fakeFetch((url, options) => {
    if (options.method === 'POST') return response(500, {});
    lists += 1;
    return response(200, {users: lists === 1 ? [] : [{id: USER, email: 'race@example.com'}]});
  });
  const account = createGuestAccount({env, fetchImpl});

  const found = await account.ensureUser('race@example.com');
  assert.equal(found.id, USER);
  assert.equal(found.created, false);
});

test('a bad email is refused before any request', async () => {
  const {fetchImpl, calls} = fakeFetch(() => response(200, {users: []}));
  const account = createGuestAccount({env, fetchImpl});

  await assert.rejects(account.ensureUser('not-an-email'), err => err.status === 400);
  await assert.rejects(account.sendPasswordLink(''), err => err.status === 400);
  assert.equal(calls.length, 0);
});

test('the set-password email goes through Supabase recovery with a safe next page', async () => {
  const {fetchImpl, calls} = fakeFetch(() => response(200, {}));
  const account = createGuestAccount({env, fetchImpl});

  await account.sendPasswordLink('buyer@example.com', '/content-decay/');

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/auth\/v1\/recover\?redirect_to=/);
  assert.match(decodeURIComponent(calls[0].url), /redirect_to=https:\/\/aeogeosearch\.com\/auth\/callback\/\?recovery=1&next=%2Fcontent-decay%2F/);
  assert.deepEqual(JSON.parse(calls[0].options.body), {email: 'buyer@example.com'});
});

function claimsFetch({tableMissing = false} = {}) {
  let claims = 0;
  return fakeFetch((url, options = {}) => {
    if (url.includes('/rest/v1/guest_signin_links?')) {
      if (options.method === 'DELETE') return response(204, null);
      claims += 1;
      if (tableMissing) return response(404, {code: 'PGRST205'});
      return response(201, claims === 1 ? [{session_id: 'cs_test_123'}] : []);
    }
    if (url.includes('/auth/v1/recover')) return response(200, {});
    return response(200, {});
  });
}

test('the webhook and the return page send one email between them', async () => {
  const {fetchImpl, calls} = claimsFetch();
  const account = createGuestAccount({env, fetchImpl});

  const first = await account.sendPaidLink({sessionId: 'cs_test_123', email: 'buyer@example.com', nextPath: '/content-decay/', source: 'webhook'});
  const second = await account.sendPaidLink({sessionId: 'cs_test_123', email: 'buyer@example.com', nextPath: '/content-decay/', source: 'return_page'});

  assert.deepEqual(first, {sent: true, duplicate: false});
  assert.deepEqual(second, {sent: false, duplicate: true});
  assert.equal(calls.filter(call => call.url.includes('/auth/v1/recover')).length, 1, 'only one mail');
});

test('a failed send releases the claim so the next caller can send', async () => {
  const {fetchImpl, calls} = fakeFetch((url, options = {}) => {
    if (url.includes('/rest/v1/guest_signin_links?') && options.method === 'DELETE') return response(204, null);
    if (url.includes('/rest/v1/guest_signin_links?')) return response(201, [{session_id: 'cs_test_123'}]);
    if (url.includes('/auth/v1/recover')) return response(500, {});
    return response(200, {});
  });
  const account = createGuestAccount({env, fetchImpl});

  await assert.rejects(
    account.sendPaidLink({sessionId: 'cs_test_123', email: 'buyer@example.com'}),
    error => error.status === 503
  );
  assert.equal(calls.some(call => call.options.method === 'DELETE'), true, 'the claim is removed');
});

test('a missing claim table still sends one email', async () => {
  const {fetchImpl, calls} = claimsFetch({tableMissing: true});
  const account = createGuestAccount({env, fetchImpl});

  const result = await account.sendPaidLink({sessionId: 'cs_test_123', email: 'buyer@example.com'});
  assert.deepEqual(result, {sent: true, duplicate: false});
  assert.equal(calls.filter(call => call.url.includes('/auth/v1/recover')).length, 1);
});

test('a paid content-decay session sends the link in one call', async () => {
  const sent = [];
  const link = createGuestSigninLink({
    stripe: async () => ({
      status: 'complete', payment_status: 'paid',
      metadata: {product: 'content_decay'},
      customer_details: {email: 'buyer@example.com'}
    }),
    account: {sendPaidLink: async args => { sent.push(args); return {sent: true, duplicate: false}; }}
  });

  const result = await link.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'cs_test_123'})});

  assert.equal(result.statusCode, 200);
  assert.deepEqual(sent, [{sessionId: 'cs_test_123', email: 'buyer@example.com', nextPath: '/content-decay/?credit=1&session_id=cs_test_123', source: 'return_page'}]);
});

test('a paid content-decay session carries its scan into the email link', async () => {
  const sent = [];
  const scan = '22222222-2222-4222-8222-222222222222';
  const link = createGuestSigninLink({
    stripe: async () => ({
      status: 'complete', payment_status: 'paid',
      metadata: {product: 'content_decay', scan_id: scan},
      customer_details: {email: 'buyer@example.com'}
    }),
    account: {sendPaidLink: async args => { sent.push(args); return {sent: true, duplicate: false}; }}
  });

  const result = await link.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'cs_test_123'})});

  assert.equal(result.statusCode, 200);
  assert.deepEqual(sent, [{
    sessionId: 'cs_test_123',
    email: 'buyer@example.com',
    nextPath: '/content-decay/?credit=1&scan=' + scan + '&session_id=cs_test_123',
    source: 'return_page'
  }]);
});

test('a paid competitor session sends the link to the workspace', async () => {
  const sent = [];
  const link = createGuestSigninLink({
    stripe: async () => ({
      status: 'complete', payment_status: 'paid',
      metadata: {purchase_kind: 'aeogeo_competitor_v1'},
      customer_details: {email: 'buyer@example.com'}
    }),
    account: {sendPaidLink: async args => { sent.push(args); return {sent: true, duplicate: false}; }}
  });

  const result = await link.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'cs_test_123'})});
  assert.equal(result.statusCode, 200);
  assert.deepEqual(sent, [{sessionId: 'cs_test_123', email: 'buyer@example.com', nextPath: '/competitor-intelligence/#workspace', source: 'return_page'}]);
});

test('an unpaid session sends nothing', async () => {
  const link = createGuestSigninLink({
    stripe: async () => ({status: 'open', payment_status: 'unpaid', metadata: {product: 'content_decay'}}),
    account: {sendPaidLink: async () => { throw new Error('must not send'); }}
  });

  const result = await link.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'cs_test_123'})});
  assert.equal(result.statusCode, 409);
});

test('another product and a bad session id are refused', async () => {
  const other = createGuestSigninLink({
    stripe: async () => ({status: 'complete', payment_status: 'paid', metadata: {product: 'content_service'}}),
    account: {sendPaidLink: async () => { throw new Error('must not send'); }}
  });
  assert.equal((await other.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'cs_test_123'})})).statusCode, 403);

  const bad = createGuestSigninLink({
    stripe: async () => { throw new Error('must not call'); },
    account: {sendPaidLink: async () => { throw new Error('must not send'); }}
  });
  assert.equal((await bad.handler({httpMethod: 'POST', body: JSON.stringify({sessionId: 'not-a-session'})})).statusCode, 400);
});
