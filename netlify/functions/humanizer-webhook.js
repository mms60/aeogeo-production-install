'use strict';
// AI Content Humanizer - Stripe webhook.
//
// The only place paid access is granted. A checkout never grants access on its
// own: this endpoint verifies the Stripe signature, re-reads the subscription
// from Stripe, and then writes the entitlement through the Supabase RPCs from
// database/35-humanizer-weekly-free-gate.sql.
//
// Handles:
//   checkout.session.completed      -> grant the plan the reader bought
//   customer.subscription.updated   -> extend, or end access when it is dead
//   customer.subscription.deleted   -> revoke
//
// Every step is an upsert, so a retried or duplicated event changes nothing.

const crypto = require('node:crypto');
const {reply} = require('./lib/db');
const {stripe, verifyWebhook} = require('./lib/stripe');

const PRICES = {
  price_1UjU6WBIJX5f6Wmhvx4gAoLv: {plan: 'beginner', interval: 'month'},
  price_1UjU7FBIJX5f6WmhdFBk7B8C: {plan: 'beginner', interval: 'year'},
  price_1UjU8DBIJX5f6WmhJ3YLGgDy: {plan: 'professional', interval: 'month'},
  price_1UjU8fBIJX5f6Wmh6JB1Eu1G: {plan: 'professional', interval: 'year'},
};

// Statuses that keep access while the paid-through date is in the future.
const LIVE_STATUS = new Set(['active', 'trialing', 'past_due']);

const hashEmail = (email) =>
  crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

function supabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return {url: url.replace(/\/$/, ''), key};
}

async function rpc(name, body) {
  const sb = supabase();
  if (!sb) throw Object.assign(new Error('SUPABASE_NOT_CONFIGURED'), {status: 503});
  const res = await fetch(sb.url + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: {
      apikey: sb.key,
      Authorization: 'Bearer ' + sb.key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    console.error('Humanizer webhook RPC failed', name, res.status);
    throw Object.assign(new Error('SUPABASE_RPC_FAILED'), {status: 500});
  }
  return res;
}

async function applySubscription(subscription, emailHash) {
  const priceId = subscription?.items?.data?.[0]?.price?.id;
  let mapped = PRICES[priceId];
  if (!mapped) {
    // Test-mode prices differ from the live prices above. The checkout writes the
    // plan and interval into the subscription metadata, so read them from there.
    const metaPlan = String(subscription?.metadata?.plan || '').toLowerCase();
    const metaInterval = String(subscription?.metadata?.interval || '').toLowerCase();
    if ((metaPlan === 'beginner' || metaPlan === 'professional') && (metaInterval === 'month' || metaInterval === 'year')) {
      mapped = {plan: metaPlan, interval: metaInterval};
    }
  }
  if (!mapped) {
    console.error('Humanizer webhook saw an unknown price', String(priceId || 'none'));
    return {ignored: 'unknown_price'};
  }

  const status = String(subscription.status || '');
  if (!LIVE_STATUS.has(status)) {
    await rpc('humanizer_revoke_plan', {p_email_hash: emailHash});
    return {revoked: status};
  }

  // Newer Stripe API versions keep the period end on the subscription item.
  const periodEndSeconds =
    subscription.current_period_end || subscription?.items?.data?.[0]?.current_period_end;
  const periodEnd = periodEndSeconds ? new Date(periodEndSeconds * 1000).toISOString() : null;
  if (!periodEnd) {
    console.error('Humanizer webhook had no current_period_end');
    return {ignored: 'no_period_end'};
  }

  await rpc('humanizer_grant_plan', {
    p_email_hash: emailHash,
    p_plan: mapped.plan,
    p_interval: mapped.interval,
    p_customer: typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id || null,
    p_subscription: subscription.id || null,
    p_status: status,
    p_period_end: periodEnd,
  });
  return {granted: mapped.plan, interval: mapped.interval};
}

exports.handler = async event => {
  if (String(event.httpMethod || '').toUpperCase() !== 'POST') {
    return reply(405, {error: 'POST required'});
  }

  // The humanizer endpoint has its own signing secret. Do not share the secret
  // of the endpoint that serves the other products.
  const secret = process.env.STRIPE_HUMANIZER_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET_TEST;
  if (!secret) {
    console.error('Humanizer webhook has no signing secret');
    return reply(503, {error: 'Webhook is not configured.'});
  }

  const raw = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8');
  if (!verifyWebhook(raw, event.headers?.['stripe-signature'] || event.headers?.['Stripe-Signature'], secret)) {
    return reply(400, {error: 'Invalid webhook signature'});
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return reply(400, {error: 'Invalid event'});
  }
  if (typeof payload?.id !== 'string' || typeof payload?.type !== 'string') {
    return reply(400, {error: 'Invalid event'});
  }

  const object = payload.data?.object || {};

  try {
    if (payload.type === 'checkout.session.completed') {
      const email = object.customer_details?.email || object.customer_email;
      const subscriptionId = typeof object.subscription === 'string' ? object.subscription : object.subscription?.id;
      if (!email || !subscriptionId) return reply(200, {received: true, ignored: 'not_a_subscription'});

      // Re-read from Stripe: the session does not carry the price or period end.
      const subscription = await stripe('subscriptions/' + encodeURIComponent(subscriptionId));
      const result = await applySubscription(subscription, hashEmail(email));
      return reply(200, {received: true, ...result});
    }

    if (payload.type === 'customer.subscription.updated' || payload.type === 'customer.subscription.deleted') {
      const emailHash = object.metadata?.email_hash;
      if (!emailHash || String(emailHash).length < 32) {
        return reply(200, {received: true, ignored: 'no_email_hash'});
      }
      if (payload.type === 'customer.subscription.deleted') {
        await rpc('humanizer_revoke_plan', {p_email_hash: emailHash});
        return reply(200, {received: true, revoked: 'deleted'});
      }
      const result = await applySubscription(object, emailHash);
      return reply(200, {received: true, ...result});
    }

    return reply(200, {received: true, ignored: payload.type});
  } catch (error) {
    console.error('Humanizer webhook failed', payload.id, error?.code || error?.message || 'internal');
    return reply(Number(error?.status) === 503 ? 503 : 500, {
      error: 'Billing update could not finish. Stripe should retry.',
    });
  }
};

exports.PRICES = PRICES;
