'use strict';
// Guest purchase for the audit plans.
//
// A buyer does not sign in to pay. The browser sends a plan, a billing interval
// and an email address. The account is created from that email, so the paid
// plan has an account to land on, and the buyer sets a password later from the
// account page. Stripe collects the card; the existing billing sync grants the
// plan from the verified invoice, never from the return page.
//
// The database helpers and the Stripe helpers are injected, so the whole flow
// runs in tests without a network call.

const crypto = require('node:crypto');
const {PLANS, priceID, priceLookupKey, billingReady} = require('./plans');
const {resolveSellablePrice} = require('./price-resolution');
const {reply} = require('./db');

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ORIGINS = new Set(['https://aeogeosearch.com', 'https://www.aeogeosearch.com']);
const fail = (status, message) => Object.assign(new Error(message), {status});
// A small per-instance limit stops a script from making accounts in a loop. It
// is not a claim of platform-wide rate limiting.
const WINDOW_MS = 10 * 60 * 1000;
const LIMIT = 6;

function createGuestPlanCheckout({
  db,
  stripe,
  env = process.env,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  uuid = () => crypto.randomUUID(),
  mode = () => require('./stripe-credential').stripeKeyMode(env),
  siteOrigin = () => {
    let url;
    try { url = new URL(env.PUBLIC_SITE_URL || env.URL || ''); } catch { throw fail(503, 'The checkout address is not configured.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw fail(503, 'The checkout address requires review.');
    return url.origin;
  }
} = {}) {
  const attempts = new Map();
  const rpc = (name, body) => db('rpc/geo_checkout_' + name, {method: 'POST', body});

  function clientIP(event) {
    return String(event?.headers?.['x-nf-client-connection-ip'] || event?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  }

  function throttled(ip) {
    if (!ip) return false;
    const at = now();
    const list = (attempts.get(ip) || []).filter(t => at - t < WINDOW_MS);
    if (list.length >= LIMIT) { attempts.set(ip, list); return true; }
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

  function authConnection() {
    const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
    const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
    if (!url || !key) throw fail(503, 'Checkout is not configured right now. No payment was taken.');
    return {url, headers: {apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'}};
  }

  // Supabase has no by-email user lookup. The admin list accepts an
  // undocumented filter, so the result is matched exactly before it is used.
  async function findUser(email) {
    const {url, headers} = authConnection();
    const response = await fetchImpl(url + '/auth/v1/admin/users?filter=' + encodeURIComponent(email) + '&per_page=50', {headers, signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw fail(503, 'The account service could not be reached. No payment was taken.');
    const body = await response.json().catch(() => null);
    return (body?.users || []).find(user => String(user?.email || '').toLowerCase() === email) || null;
  }

  async function createUser(email) {
    const {url, headers} = authConnection();
    const response = await fetchImpl(url + '/auth/v1/admin/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({email, email_confirm: true, user_metadata: {signup: 'guest_plan_checkout'}}),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      const user = await response.json().catch(() => null);
      if (UUID.test(String(user?.id || ''))) return user;
    }
    // An account may already exist, including one made elsewhere. Use it rather
    // than block a purchase or create a second account for the same address.
    const existing = await findUser(email);
    if (existing) return existing;
    throw fail(503, 'The account could not be prepared. No payment was taken.');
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

    let lock = null;
    let userId = null;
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
      const existingUser = await findUser(email);
      const user = existingUser || await createUser(email);
      if (!UUID.test(String(user?.id || ''))) throw fail(503, 'The account could not be prepared. No payment was taken.');
      userId = user.id;

      lock = uuid();
      const claim = await rpc('claim', {p_user: userId, p_lock: lock, p_plan: plan, p_interval: interval, p_live: live});
      if (!claim?.allowed) {
        throw fail(409, claim?.reason === 'mode_changed'
          ? 'Payment mode is being reviewed. Please contact us and no payment will be taken.'
          : 'Another checkout is already open for this email. Finish that one first.');
      }

      try {
        const [paid] = await db('geo_subscriptions?user_id=eq.' + userId + '&select=subscription_id,paid_through');
        if (paid?.subscription_id && Date.parse(paid.paid_through || '') > now()) {
          throw fail(409, 'This email already has a paid plan. Sign in to manage billing, or use another email.');
        }

        const price = await resolveSellablePrice({stripe, plan, interval, PLANS, priceID, priceLookupKey, live: () => live});

        let customer = claim.customer_id;
        if (!customer) {
          const created = await stripe('customers', {
            method: 'POST',
            data: {email, 'metadata[user_id]': userId},
            idempotency: 'geo-guest-customer-' + (live ? 'live-' : 'test-') + userId
          });
          customer = created.id;
          if (!await rpc('customer', {p_user: userId, p_lock: lock, p_customer: customer})) throw fail(409, 'Checkout ownership changed. Please try again.');
        }

        const subscriptions = await stripe('subscriptions?customer=' + encodeURIComponent(customer) + '&status=all&limit=100');
        if (subscriptions.has_more || (subscriptions.data || []).some(sub => !['canceled', 'incomplete_expired'].includes(sub.status))) {
          throw fail(409, 'This email has a subscription or a payment in progress. Sign in to manage billing, or use another email.');
        }

        const base = siteOrigin();
        const session = await stripe('checkout/sessions', {
          method: 'POST',
          data: {
            mode: 'subscription',
            customer,
            'payment_method_types[0]': 'card',
            'line_items[0][price]': price,
            'line_items[0][quantity]': 1,
            client_reference_id: userId,
            'subscription_data[metadata][user_id]': userId,
            'subscription_data[metadata][plan]': plan,
            'subscription_data[metadata][interval]': interval,
            'metadata[user_id]': userId,
            'metadata[plan]': plan,
            'metadata[interval]': interval,
            'metadata[source]': 'guest_plan_checkout',
            success_url: base + '/account/?checkout=success',
            cancel_url: base + '/geo-audit/#plans',
            allow_promotion_codes: false
          },
          idempotency: 'geo-guest-checkout-' + userId + '-' + claim.attempt_id
        });

        const url = new URL(session.url);
        if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.username || url.password) {
          throw fail(503, 'Unexpected checkout destination. No payment was taken.');
        }
        if (!Number.isSafeInteger(session.expires_at)) throw fail(503, 'Checkout expiry could not be verified. No payment was taken.');
        if (!await rpc('bind', {p_user: userId, p_lock: lock, p_session: session.id, p_url: url.href, p_expires: new Date(session.expires_at * 1000).toISOString()})) {
          throw fail(409, 'Checkout ownership changed. Please try again.');
        }
        return reply(200, {url: url.href, newAccount: !existingUser});
      } finally {
        try { await rpc('release', {p_user: userId, p_lock: lock}); } catch { /* the short lease expires on its own */ }
      }
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 503;
      if (status >= 500) console.error('Guest plan checkout failed', status, error?.code || 'checkout_error');
      return reply(status, {error: status >= 500 ? 'Checkout could not open. No payment was taken. Please try again, or call (469) 905-2836.' : error.message});
    }
  }

  return {handler};
}

function configuredGuestPlanCheckout() {
  const {db} = require('./db');
  const {stripe} = require('./stripe');
  return createGuestPlanCheckout({db, stripe});
}

module.exports = {createGuestPlanCheckout, configuredGuestPlanCheckout};
