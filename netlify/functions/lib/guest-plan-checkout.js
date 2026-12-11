'use strict';
// Guest purchase for the audit plans.
//
// A buyer does not sign in to pay. The browser sends a plan, a billing interval
// and an email address. This endpoint opens Stripe Checkout and nothing else:
// no account is created here. A script can post any number of emails and the
// only cost is a Stripe customer and an unpaid session.
//
// The account is created after Stripe confirms the payment, in
// lib/guest-plan-grant.js, from the email Stripe verified. The existing billing
// sync then grants the plan from the paid invoice.

const crypto = require('node:crypto');
const {PLANS, priceID, priceLookupKey, billingReady} = require('./plans');
const {resolveSellablePrice} = require('./price-resolution');
const {reply} = require('./db');

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const ALLOWED_ORIGINS = new Set(['https://aeogeosearch.com', 'https://www.aeogeosearch.com']);
const fail = (status, message) => Object.assign(new Error(message), {status});

function emailHash(email) {
  return crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
}

function createGuestPlanCheckout({
  db,
  stripe,
  env = process.env,
  now = () => Date.now(),
  mode = () => require('./stripe-credential').stripeKeyMode(env),
  siteOrigin = () => {
    let url;
    try { url = new URL(env.PUBLIC_SITE_URL || env.URL || ''); } catch { throw fail(503, 'The checkout address is not configured.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw fail(503, 'The checkout address requires review.');
    return url.origin;
  }
} = {}) {
  const attempts = new Map();

  // The per-instance list is only a first stop. The real limit against account
  // creation is that no account exists until Stripe confirms a payment.
  function clientIP(event) {
    return String(event?.headers?.['x-nf-client-connection-ip'] || event?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  }

  function throttled(ip) {
    if (!ip) return false;
    const at = now();
    const list = (attempts.get(ip) || []).filter(t => at - t < 10 * 60 * 1000);
    if (list.length >= 6) { attempts.set(ip, list); return true; }
    list.push(at);
    attempts.set(ip, list);
    return false;
  }

  function originOf(event) {
    const origin = String(event?.headers?.origin || event?.headers?.Origin || '');
    if (!origin) return siteOrigin();
    const allowed = new Set([...ALLOWED_ORIGINS, siteOrigin()]);
    if (!allowed.has(origin)) throw fail(403, 'This page may not start a checkout.');
    return origin;
  }

  async function isPaid(customerId) {
    const list = await stripe('subscriptions?customer=' + encodeURIComponent(customerId) + '&status=all&limit=100');
    if (list.has_more) throw fail(503, 'This email has many billing records and needs a manual check. Please call (469) 905-2836.');
    return (list.data || []).some(sub => !['canceled', 'incomplete_expired'].includes(sub.status));
  }

  // The same email always maps to the same Stripe customer, because the
  // idempotency key comes from the email. A repeat attempt cannot fan out into
  // a pile of customers for one address.
  async function customerFor(email, live) {
    const found = await stripe('customers?email=' + encodeURIComponent(email) + '&limit=10');
    for (const customer of (found?.data || [])) {
      if (customer?.id && customer.livemode === live && await isPaid(customer.id)) {
        throw fail(409, 'This email already has a plan or a payment in progress. Sign in to manage billing, or use another email.');
      }
    }
    const existing = (found?.data || []).find(customer => customer?.id && customer.livemode === live);
    if (existing) return existing.id;
    const created = await stripe('customers', {
      method: 'POST',
      data: {email, 'metadata[source]': 'guest_plan_checkout'},
      idempotency: 'geo-guest-customer-' + (live ? 'live-' : 'test-') + emailHash(email)
    });
    if (!created?.id) throw fail(503, 'The billing customer could not be prepared. No payment was taken.');
    return created.id;
  }

  async function handler(event) {
    if (event.httpMethod === 'OPTIONS') {
      return {statusCode: 204, headers: {'Access-Control-Allow-Origin': originOf(event), 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type'}, body: ''};
    }
    if (event.httpMethod !== 'POST') return reply(405, {error: 'POST required'});

    let body;
    try {
      body = JSON.parse(Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8').toString('utf8'));
    } catch {
      return reply(400, {error: 'Send a JSON body with plan, interval and email.'});
    }

    try {
      originOf(event);
      if (throttled(clientIP(event))) return reply(429, {error: 'Too many checkout attempts. Wait a few minutes and try again.'});

      const plan = String(body?.plan || '').toLowerCase();
      if (!PLANS[plan]) return reply(400, {error: 'Choose a plan to continue.'});
      const interval = body?.interval === 'month' ? 'month' : body?.interval === 'year' ? 'year' : '';
      if (!interval) return reply(400, {error: 'Choose monthly or yearly billing.'});
      const email = String(body?.email || '').trim().toLowerCase();
      if (!EMAIL.test(email) || email.length > 254) return reply(400, {error: 'Enter the email address for your receipt.'});

      const blocked = billingReady(plan, email);
      if (blocked) return reply(503, {error: blocked});
      const [catalog] = await db('geo_plan_catalog?id=eq.' + plan + '&select=approved');
      if (!catalog?.approved) return reply(503, {error: 'This plan is not open for purchase yet. No payment was taken.'});

      const live = mode() === 'live';
      const price = await resolveSellablePrice({stripe, plan, interval, PLANS, priceID, priceLookupKey, live: () => live});
      const customer = await customerFor(email, live);
      const base = siteOrigin();
      const session = await stripe('checkout/sessions', {
        method: 'POST',
        data: {
          mode: 'subscription',
          customer,
          'payment_method_types[0]': 'card',
          'line_items[0][price]': price,
          'line_items[0][quantity]': 1,
          'metadata[source]': 'guest_plan_checkout',
          'metadata[plan]': plan,
          'metadata[interval]': interval,
          'metadata[guest_email]': email,
          'subscription_data[metadata][plan]': plan,
          'subscription_data[metadata][interval]': interval,
          success_url: base + '/account/?checkout=success',
          cancel_url: base + '/geo-audit/#plans',
          allow_promotion_codes: false
        },
        idempotency: 'geo-guest-session-' + sessionKey(customer, plan, interval, now())
      });

      const url = new URL(session.url);
      if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.username || url.password) {
        throw fail(503, 'Unexpected checkout destination. No payment was taken.');
      }
      return reply(200, {url: url.href});
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 503;
      if (status >= 500) console.error('Guest plan checkout failed', status, error?.code || 'checkout_error');
      return reply(status, {error: status >= 500 ? 'Checkout could not open. No payment was taken. Please try again, or call (469) 905-2836.' : error.message});
    }
  }

  // Same customer, plan and interval inside one minute reuses the open session,
  // so a double click cannot make two sessions.
  function sessionKey(customer, plan, interval, at) {
    return customer + ':' + plan + ':' + interval + ':' + Math.floor(at / 60000);
  }

  return {handler};
}

function configuredGuestPlanCheckout() {
  const {db} = require('./db');
  const {stripe} = require('./stripe');
  return createGuestPlanCheckout({db, stripe});
}

module.exports = {createGuestPlanCheckout, configuredGuestPlanCheckout};
