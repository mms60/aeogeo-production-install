'use strict';
// Unit tests for the send-email edge function and the Stripe email bridge.
// No network, no database: every call is answered by a recording mock.

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {pathToFileURL} = require('node:url');

const CORE = pathToFileURL(path.join(__dirname, '../supabase/functions/send-email/core.js')).href;
const {describe, notifyStripeEvent} = require('../netlify/functions/lib/email-events');

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const ENV = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  RESEND_API_KEY: 're_test_key',
  EMAIL_FROM: 'Client Services <clientservices@send.aeogeosearch.com>',
  EMAIL_TO: 'owner@example.com'
};

const json = (status, body) => new Response(status === 204 ? null : JSON.stringify(body), {
  status,
  headers: {'Content-Type': 'application/json'}
});

function makeRequest(body, {headers = {}, method = 'POST'} = {}) {
  return new Request('https://project.supabase.co/functions/v1/send-email', {
    method,
    headers: {'Content-Type': 'application/json', ...headers},
    body: method === 'POST' ? JSON.stringify(body) : undefined
  });
}

function mock({rateRows = [], dayRows = [], duplicateRows = [], logInsert, logExisting, resendStatus = 200, user} = {}) {
  const calls = {resend: [], inserts: [], patches: [], contacts: []};
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (target.endsWith('/emails')) {
      calls.resend.push({body: JSON.parse(init.body), headers: init.headers});
      return resendStatus === 200
        ? json(200, {id: 're_msg_' + calls.resend.length})
        : json(resendStatus, {message: 'provider rejected the message'});
    }
    if (target.includes('/auth/v1/user')) {
      return user ? json(200, user) : json(401, {message: 'invalid token'});
    }
    if (target.includes('/rest/v1/email_log')) {
      if (method === 'POST') {
        const rows = logInsert === undefined
          ? [{id: 'log-1', status: 'sending', created_at: new Date(NOW).toISOString()}]
          : logInsert;
        calls.inserts.push(JSON.parse(init.body));
        return json(201, rows);
      }
      const privileged = ['service-role-key', 'sb_secret_test'].includes(init.headers?.apikey);
      if (method === 'GET' && !privileged) return json(401, {code: '42501', message: 'permission denied for table email_log'});
      if (method === 'PATCH') {
        calls.patches.push(JSON.parse(init.body));
        return json(204, null);
      }
      return json(200, logExisting === undefined
        ? [{id: 'log-1', status: 'sent', created_at: new Date(NOW).toISOString()}]
        : logExisting);
    }
    if (target.includes('/rest/v1/contact_submissions')) {
      if (method === 'POST') {
        calls.contacts.push(JSON.parse(init.body));
        return json(201, null);
      }
      const params = new URL(target).searchParams;
      if (params.has('ip_hash')) {
        // The short window and the daily window ask the same question about
        // different cut-off times, so the cut-off picks the answer.
        const since = Date.parse(String(params.get('created_at') || '').replace('gte.', ''));
        return json(200, NOW - since > 3600000 ? dayRows : rateRows);
      }
      if (params.has('email')) return json(200, duplicateRows);
      return json(200, []);
    }
    throw new Error('Unexpected fetch ' + target);
  };
  return {fetchImpl, calls};
}

async function handlerFor(options, env = ENV) {
  const {createHandler} = await import(CORE);
  const {fetchImpl, calls} = mock(options);
  const handler = createHandler({env, fetchImpl, now: () => NOW, randomUUID: () => '00000000-0000-4000-8000-000000000000'});
  return {handler, calls};
}

const contact = (overrides = {}) => ({
  kind: 'contact',
  name: 'Dana Reed',
  email: 'dana@example.com',
  phone: '469-555-0100',
  subject: 'Question about the audit',
  message: 'Please tell me how the audit handles a site with 400 pages.',
  company: '',
  elapsed: 8000,
  ...overrides
});

const ORIGIN = {origin: 'https://aeogeosearch.com'};

test('the contact form sends to the business inbox with the visitor as reply-to', async () => {
  const {handler, calls} = await handlerFor({});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 202);
  assert.equal(calls.resend.length, 1);
  const sent = calls.resend[0];
  assert.deepEqual(sent.body.to, ['owner@example.com']);
  assert.deepEqual(sent.body.reply_to, ['dana@example.com']);
  assert.match(sent.body.subject, /Question about the audit/);
  assert.match(sent.body.html, /Dana Reed/);
  assert.match(sent.body.html, /400 pages/);
  assert.equal(sent.headers['Idempotency-Key'].startsWith('contact:'), true);
  assert.equal(calls.inserts.length, 1);
  assert.equal(calls.inserts[0].kind, 'contact');
  assert.equal(calls.patches[0].status, 'sent');
  assert.equal(calls.contacts.length, 1, 'the submission is stored for rate limiting and audit');
  assert.equal(calls.contacts[0].email, 'dana@example.com');
  assert.match(calls.contacts[0].ip_hash, /^[0-9a-f]{64}$/);
});

test('the contact form rejects a bad address, a short message and a too-fast submit', async () => {
  const {handler, calls} = await handlerFor({});
  for (const body of [
    contact({email: 'not-an-email'}),
    contact({message: 'too short'}),
    contact({name: ''})
  ]) {
    const response = await handler(makeRequest(body, {headers: ORIGIN}));
    assert.equal(response.status, 400);
  }
  const fast = await handler(makeRequest(contact({elapsed: 200}), {headers: ORIGIN}));
  assert.equal(fast.status, 400);
  assert.match(JSON.parse(await fast.text()).error, /take a moment/);
  assert.equal(calls.resend.length, 0);
});

test('a filled honeypot is ignored silently and sends nothing', async () => {
  const {handler, calls} = await handlerFor({});
  const response = await handler(makeRequest(contact({company: 'spam-bot'}), {headers: ORIGIN}));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(await response.text()), {ok: true, ignored: true});
  assert.equal(calls.resend.length, 0);
});

test('one connection cannot flood the contact form', async () => {
  const rows = Array.from({length: 5}, (_, index) => ({id: 'row-' + index}));
  const {handler, calls} = await handlerFor({rateRows: rows});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 429);
  assert.match(JSON.parse(await response.text()).error, /Too many messages/);
  assert.equal(calls.resend.length, 0);
  const day = Array.from({length: 20}, (_, index) => ({id: 'day-' + index}));
  const daily = await handlerFor({rateRows: [], dayRows: day});
  assert.equal((await daily.handler(makeRequest(contact(), {headers: ORIGIN}))).status, 429);
  assert.equal(daily.calls.resend.length, 0);
});

test('a double click does not send the same message twice', async () => {
  const {handler, calls} = await handlerFor({duplicateRows: [{id: 'existing'}]});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(await response.text()), {ok: true, duplicate: true});
  assert.equal(calls.resend.length, 0);
});

test('a repeated idempotency key is answered as a duplicate, not resent', async () => {
  const {handler, calls} = await handlerFor({logInsert: [], logExisting: [{id: 'log-9', status: 'sent', created_at: new Date(NOW).toISOString()}]});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 202);
  assert.equal(JSON.parse(await response.text()).duplicate, true);
  assert.equal(calls.resend.length, 0);
});

test('a provider failure is reported and recorded as failed', async () => {
  const {handler, calls} = await handlerFor({resendStatus: 422});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 502);
  const body = JSON.parse(await response.text());
  assert.equal(body.code, 'email_provider');
  assert.equal(calls.patches.at(-1).status, 'failed');
});

test('a failed row can be claimed again so a retry is possible', async () => {
  const {handler, calls} = await handlerFor({
    logInsert: [],
    logExisting: [{id: 'log-retry', status: 'failed', created_at: new Date(NOW - 900000).toISOString()}]
  });
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 202);
  assert.equal(calls.resend.length, 1);
  assert.equal(calls.patches[0].status, 'sending');
});

test('an unconfigured service answers 503 instead of pretending to send', async () => {
  const {handler, calls} = await handlerFor({}, {...ENV, RESEND_API_KEY: ''});
  const response = await handler(makeRequest(contact(), {headers: ORIGIN}));
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(await response.text()).code, 'email_configuration');
  assert.equal(calls.resend.length, 0);
});

test('the welcome email needs a signed-in, confirmed customer', async () => {
  const anonymous = await handlerFor({});
  const noToken = await anonymous.handler(makeRequest({kind: 'welcome'}, {headers: ORIGIN}));
  assert.equal(noToken.status, 401);

  const unconfirmed = await handlerFor({user: {id: 'user-1', email: 'new@example.com'}});
  const blocked = await unconfirmed.handler(makeRequest({kind: 'welcome'}, {headers: {...ORIGIN, authorization: 'Bearer user-token'}}));
  assert.equal(blocked.status, 403);

  const confirmed = await handlerFor({user: {id: 'user-1', email: 'new@example.com', email_confirmed_at: '2026-12-09T11:00:00Z'}});
  const ok = await confirmed.handler(makeRequest({kind: 'welcome'}, {headers: {...ORIGIN, authorization: 'Bearer user-token'}}));
  assert.equal(ok.status, 202);
  assert.equal(confirmed.calls.resend.length, 1);
  assert.deepEqual(confirmed.calls.inserts[0].idempotency_key, 'welcome:user-1');
  assert.deepEqual(confirmed.calls.resend[0].body.to, ['new@example.com']);
});

test('customer email kinds are server-only and refuse a browser token', async () => {
  const {handler, calls} = await handlerFor({});
  const payload = {kind: 'payment_succeeded', to: 'buyer@example.com', idempotencyKey: 'stripe:evt_1:payment_succeeded', data: {amount: 9900, currency: 'usd'}};
  const forbidden = await handler(makeRequest(payload, {headers: {...ORIGIN, authorization: 'Bearer user-token'}}));
  assert.equal(forbidden.status, 401);
  assert.equal(calls.resend.length, 0);

  const allowed = await handler(makeRequest(payload, {headers: {...ORIGIN, authorization: 'Bearer ' + ENV.SUPABASE_SERVICE_ROLE_KEY}}));
  assert.equal(allowed.status, 202);
  assert.equal(calls.resend.length, 1);
  assert.match(calls.resend[0].body.subject, /Payment received/);
  assert.match(calls.resend[0].body.html, /\$99\.00/);
});

test('a secret key that can read the private tables is accepted for server kinds', async () => {
  const {handler, calls} = await handlerFor({});
  const payload = {kind: 'notification', to: 'buyer@example.com', idempotencyKey: 'notice:evt_2', subject: 'Account notice', data: {message: 'Your report is ready.'}};
  const response = await handler(makeRequest(payload, {headers: {authorization: 'Bearer sb_secret_test'}}));
  assert.equal(response.status, 202);
  assert.equal(calls.resend.length, 1);
  assert.match(calls.resend[0].body.html, /Your report is ready/);
});

test('an email kind cannot run without an idempotency key', async () => {
  const {handler, calls} = await handlerFor({});
  const response = await handler(makeRequest(
    {kind: 'notification', to: 'buyer@example.com', data: {message: 'Hello'}},
    {headers: {authorization: 'Bearer ' + ENV.SUPABASE_SERVICE_ROLE_KEY}}
  ));
  assert.equal(response.status, 400);
  assert.equal(calls.resend.length, 0);
});

test('CORS allows the live site only', async () => {
  const {createHandler} = await import(CORE);
  const handler = createHandler({env: ENV, fetchImpl: mock({}).fetchImpl, now: () => NOW});
  const preflight = await handler(makeRequest(null, {method: 'OPTIONS', headers: ORIGIN}));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://aeogeosearch.com');
  const foreign = await handler(makeRequest(contact(), {headers: {origin: 'https://evil.example'}}));
  assert.equal(foreign.status, 403);
  const unknownKind = await handler(makeRequest({kind: 'newsletter'}, {headers: ORIGIN}));
  assert.equal(unknownKind.status, 400);
  const notPost = await handler(makeRequest(null, {method: 'GET'}));
  assert.equal(notPost.status, 405);
});

test('Stripe events map to one customer email each, keyed per event', () => {
  const paid = describe({
    id: 'evt_paid',
    type: 'checkout.session.completed',
    data: {object: {id: 'cs_1', payment_status: 'paid', amount_total: 4900, currency: 'usd', customer_details: {email: 'Buyer@Example.com'}, metadata: {product: 'geo_audit'}}}
  });
  assert.equal(paid.kind, 'payment_succeeded');
  assert.equal(paid.to, 'buyer@example.com');
  assert.equal(paid.idempotencyKey, 'stripe:evt_paid:payment_succeeded');
  assert.equal(paid.data.amount, 4900);

  const unpaid = describe({id: 'evt_unpaid', type: 'checkout.session.completed', data: {object: {payment_status: 'unpaid', customer_details: {email: 'buyer@example.com'}}}});
  assert.equal(unpaid.skip, 'payment_not_paid');

  const failed = describe({id: 'evt_fail', type: 'invoice.payment_failed', data: {object: {id: 'in_1', attempt_count: 2, amount_due: 2900, currency: 'usd', customer_email: 'buyer@example.com', next_payment_attempt: 1797000000}}});
  assert.equal(failed.kind, 'payment_failed');
  assert.equal(failed.idempotencyKey, 'stripe:evt_fail:payment_failed:attempt2');

  const started = describe({id: 'evt_sub', type: 'customer.subscription.created', data: {object: {id: 'sub_1', status: 'active', customer_email: 'buyer@example.com', current_period_end: 1797000000, metadata: {plan: 'starter'}}}});
  assert.equal(started.kind, 'subscription_started');

  const canceled = describe({id: 'evt_del', type: 'customer.subscription.deleted', data: {object: {id: 'sub_1', status: 'canceled', customer_email: 'buyer@example.com'}}});
  assert.equal(canceled.kind, 'subscription_canceled');

  const scheduled = describe({id: 'evt_upd', type: 'customer.subscription.updated', data: {object: {id: 'sub_1', status: 'active', cancel_at_period_end: true, current_period_end: 1797000000, customer_email: 'buyer@example.com'}}});
  assert.equal(scheduled.kind, 'notification');

  const noEmail = describe({id: 'evt_x', type: 'customer.subscription.deleted', data: {object: {id: 'sub_1'}}});
  assert.equal(noEmail.skip, 'no_customer_email');
});

test('a humanizer purchase gets a receipt, and a cancellation gets its own notice', async () => {
  const sends = [];
  const fetchImpl = async (url, init) => {
    sends.push(JSON.parse(init.body));
    return json(202, {ok: true});
  };
  const tags = {product: 'humanizer', plan: 'beginner', interval: 'month', email_hash: 'a'.repeat(64)};
  const paid = {id: 'evt_hz_paid', type: 'checkout.session.completed', data: {object: {id: 'cs_hz', payment_status: 'paid', amount_total: 1899, currency: 'usd', customer_details: {email: 'buyer@example.com'}, metadata: tags}}};

  const receipt = describe(paid);
  assert.equal(receipt.kind, 'humanizer_receipt');
  assert.equal(receipt.to, 'buyer@example.com');
  assert.equal(receipt.idempotencyKey, 'stripe:evt_hz_paid:humanizer_receipt');
  assert.equal(receipt.data.description, 'AI Content Humanizer, Beginner plan, billed monthly');
  assert.equal(receipt.data.plan, 'Beginner plan');
  assert.match(receipt.data.perks, /20,000 words a month/);

  const sent = await notifyStripeEvent(paid, {env: ENV, fetchImpl});
  assert.equal(sent.sent, true);
  assert.equal(sends.length, 1);

  const {handler, calls} = await handlerFor({});
  const rendered = await handler(makeRequest(sends[0], {headers: {authorization: 'Bearer ' + ENV.SUPABASE_SERVICE_ROLE_KEY}}));
  assert.equal(rendered.status, 202);
  const mail = calls.resend[0].body;
  assert.match(mail.subject, /receipt/i);
  assert.match(mail.html, /Beginner plan/);
  assert.match(mail.html, /20,000 words a month/);
  assert.match(mail.html, /\$18\.99/);

  const yearly = describe({id: 'evt_hz_year', type: 'checkout.session.completed', data: {object: {id: 'cs_hz_year', payment_status: 'paid', amount_total: 30229, currency: 'usd', customer_details: {email: 'yearbuyer@example.com'}, metadata: {product: 'humanizer', plan: 'professional', interval: 'year'}}}});
  assert.equal(yearly.data.description, 'AI Content Humanizer, Professional plan, billed yearly');
  assert.match(yearly.data.perks, /60,000 words a month/);

  // A cancellation is a subscription event. It names the customer id, not the
  // address, so the bridge asks Stripe for the address before it sends.
  const cancelEvent = {id: 'evt_hz_cancel', type: 'customer.subscription.updated', data: {object: {id: 'sub_hz', status: 'active', cancel_at_period_end: true, current_period_end: 1797000000, customer: 'cus_hz', metadata: tags}}};
  const noAddress = describe(cancelEvent);
  assert.equal(noAddress.skip, 'no_customer_email');
  assert.equal(noAddress.customer, 'cus_hz');

  const looked = [];
  const canceled = await notifyStripeEvent(cancelEvent, {
    env: ENV,
    fetchImpl,
    lookupCustomerEmail: async id => { looked.push(id); return 'buyer@example.com'; }
  });
  assert.deepEqual(looked, ['cus_hz']);
  assert.equal(canceled.sent, true);
  assert.equal(canceled.kind, 'humanizer_canceled');
  const cancelSend = sends[sends.length - 1];
  assert.equal(cancelSend.to, 'buyer@example.com');
  assert.equal(cancelSend.data.plan, 'Beginner plan');
  assert.equal(cancelSend.data.accessUntil, '2026-12-11');
  assert.match(cancelSend.idempotencyKey, /^stripe:evt_hz_cancel:humanizer_canceled:/);

  const {handler: cancelHandler, calls: cancelCalls} = await handlerFor({});
  const cancelRendered = await cancelHandler(makeRequest(cancelSend, {headers: {authorization: 'Bearer ' + ENV.SUPABASE_SERVICE_ROLE_KEY}}));
  assert.equal(cancelRendered.status, 202);
  const cancelMail = cancelCalls.resend[0].body;
  assert.match(cancelMail.subject, /will end on 2026-12-11/);
  assert.match(cancelMail.html, /Beginner plan/);
  assert.match(cancelMail.html, /2026-12-11/);
  assert.match(cancelMail.html, /one text each week for free/);

  // Newer Stripe API versions put the period end on items[0], not on the
  // subscription. The notice and the key must use it when the top-level field
  // is absent, as humanizer-webhook.js already does for the grant.
  const itemCancel = {id: 'evt_hz_cancel_items', type: 'customer.subscription.updated', data: {object: {id: 'sub_hz_items', status: 'active', cancel_at_period_end: true, customer: 'cus_hz', metadata: tags, items: {data: [{id: 'si_hz', current_period_end: 1800000000}]}}}};
  const itemCanceled = await notifyStripeEvent(itemCancel, {
    env: ENV,
    fetchImpl,
    lookupCustomerEmail: async () => 'buyer@example.com'
  });
  assert.equal(itemCanceled.sent, true);
  assert.equal(itemCanceled.kind, 'humanizer_canceled');
  const itemSend = sends[sends.length - 1];
  assert.equal(itemSend.data.accessUntil, '2027-01-15');
  assert.equal(itemSend.idempotencyKey, 'stripe:evt_hz_cancel_items:humanizer_canceled:2027-01-15');

  const {handler: itemHandler, calls: itemCalls} = await handlerFor({});
  const itemRendered = await itemHandler(makeRequest(itemSend, {headers: {authorization: 'Bearer ' + ENV.SUPABASE_SERVICE_ROLE_KEY}}));
  assert.equal(itemRendered.status, 202);
  assert.match(itemCalls.resend[0].body.subject, /will end on 2027-01-15/);

  const quiet = [
    {id: 'evt_hz_upd', type: 'customer.subscription.updated', data: {object: {id: 'sub_hz', status: 'active', metadata: tags}}},
    {id: 'evt_hz_del', type: 'customer.subscription.deleted', data: {object: {id: 'sub_hz', metadata: tags}}},
    {id: 'evt_hz_inv', type: 'invoice.paid', data: {object: {id: 'in_hz', customer_email: 'buyer@example.com', subscription_details: {metadata: tags}}}},
    {id: 'evt_hz_unpaid', type: 'checkout.session.completed', data: {object: {id: 'cs_hz_unpaid', payment_status: 'unpaid', metadata: tags}}},
    {id: 'evt_hz_nomail', type: 'checkout.session.completed', data: {object: {id: 'cs_hz_nomail', payment_status: 'paid', metadata: tags}}}
  ];
  const beforeQuiet = sends.length;
  for (const event of quiet) {
    const result = await notifyStripeEvent(event, {env: ENV, fetchImpl});
    assert.equal(result.sent, false, event.id);
  }
  assert.equal(sends.length, beforeQuiet);
});

test('the Stripe bridge posts to the edge function with the service credential', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url: String(url), init});
    return json(202, {ok: true});
  };
  const result = await notifyStripeEvent({
    id: 'evt_paid',
    type: 'checkout.session.completed',
    data: {object: {payment_status: 'paid', amount_total: 4900, currency: 'usd', customer_details: {email: 'buyer@example.com'}}}
  }, {env: {SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-key'}, fetchImpl});
  assert.deepEqual(result, {kind: 'payment_succeeded', sent: true, duplicate: false});
  assert.equal(calls[0].url, 'https://project.supabase.co/functions/v1/send-email');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer service-key');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.kind, 'payment_succeeded');
  assert.equal(body.to, 'buyer@example.com');
  assert.equal(body.idempotencyKey, 'stripe:evt_paid:payment_succeeded');
});

test('the Stripe bridge never throws when the email service is down', async () => {
  const offline = await notifyStripeEvent({
    id: 'evt_paid',
    type: 'invoice.paid',
    data: {object: {customer_email: 'buyer@example.com', amount_paid: 100, currency: 'usd'}}
  }, {env: {SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k'}, fetchImpl: async () => { throw new Error('offline'); }});
  assert.equal(offline.sent, false);
  assert.match(offline.reason, /email_unreachable/);

  const unauthorized = await notifyStripeEvent({
    id: 'evt_paid',
    type: 'invoice.paid',
    data: {object: {customer_email: 'buyer@example.com', amount_paid: 100, currency: 'usd'}}
  }, {env: {SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k'}, fetchImpl: async () => json(401, {error: 'no'})});
  assert.equal(unauthorized.sent, false);
  assert.equal(unauthorized.reason, 'email_http_401');

  const unset = await notifyStripeEvent({id: 'evt', type: 'invoice.paid', data: {object: {}}}, {env: {}});
  assert.equal(unset.sent, false);
});

test('the deployable edge function bundle matches its sources', async () => {
  const {render} = await import('../scripts/build-email-function.mjs');
  const bundled = fs.readFileSync(path.join(__dirname, '../supabase/functions/send-email/bundle.ts'), 'utf8');
  assert.equal(bundled, render(), 'run npm run email:bundle after editing core.js or index.ts');
  assert.match(bundled, /Deno\.serve\(handler\)/);
  assert.ok(!/^import /m.test(bundled), 'the deployed bundle must not import a sibling file');
});

test('the live Stripe webhook calls the email bridge after signature verification', () => {
  const source = fs.readFileSync(path.join(__dirname, '../netlify/functions/stripe-webhook.js'), 'utf8');
  const verify = source.indexOf('verifyWebhook(');
  const bridge = source.indexOf('notifyStripeEvent(');
  assert.ok(verify > -1 && bridge > verify, 'the email bridge must run after the signature check');
  assert.ok(source.indexOf('require(\'./lib/email-events\')') > -1);
});
