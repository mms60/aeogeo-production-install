'use strict';
// AI Content Humanizer - the grant and revoke logic for paid plans.
//
// This file holds no endpoint of its own. The site's one live Stripe endpoint
// (/stripe-webhook) verifies the signature with the site secret and then offers
// every event to this handler, the same way it offers events to the other
// products. One endpoint and one signing secret cover the whole site.
//
// Handles:
//   checkout.session.completed      -> grant the plan the reader bought
//   customer.subscription.updated   -> extend, or end access when it is dead
//   customer.subscription.deleted   -> revoke
//
// Every step is an upsert, so a retried or duplicated event changes nothing.
// The handler returns false for an event that belongs to another product, so
// the rest of the chain still runs.

const crypto = require('node:crypto');
const {stripe} = require('./stripe');

const PRODUCT = 'humanizer';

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

// A store that is not set up says nothing about the event's other products, so
// the shared endpoint skips this product instead of failing the whole event.
function storeMissing() {
  return Object.assign(new Error('Humanizer billing store is not configured'), {
    code: 'backend_configuration',
    status: 503,
  });
}

async function rpc(name, body) {
  const sb = supabase();
  if (!sb) throw storeMissing();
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
    console.error('Humanizer grant RPC failed', name, res.status);
    throw Object.assign(new Error('SUPABASE_RPC_FAILED'), {status: 500});
  }
  return res;
}

async function applySubscription(subscription, emailHash) {
  const priceId = subscription?.items?.data?.[0]?.price?.id;
  let mapped = PRICES[priceId];
  if (!mapped) {
    // A price the table does not know: the checkout writes the plan and the
    // interval into the subscription metadata, so read them from there.
    const metaPlan = String(subscription?.metadata?.plan || '').toLowerCase();
    const metaInterval = String(subscription?.metadata?.interval || '').toLowerCase();
    if ((metaPlan === 'beginner' || metaPlan === 'professional') && (metaInterval === 'month' || metaInterval === 'year')) {
      mapped = {plan: metaPlan, interval: metaInterval};
    }
  }
  if (!mapped) {
    console.error('Humanizer grant saw an unknown price', String(priceId || 'none'));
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
    console.error('Humanizer grant had no current_period_end');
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

const isHumanizerObject = (object) => object?.metadata?.product === PRODUCT;

// Called with an event the shared endpoint has already verified. Returns false
// when the event is for another product.
async function handleHumanizerWebhook(event) {
  const type = String(event?.type || '');
  const object = event?.data?.object || {};

  if (type === 'checkout.session.completed') {
    if (!isHumanizerObject(object)) return false;
    const email = object.customer_details?.email || object.customer_email;
    const subscriptionId = typeof object.subscription === 'string' ? object.subscription : object.subscription?.id;
    if (!email || !subscriptionId) return {ignored: 'not_a_subscription'};
    // Re-read from Stripe: the session does not carry the price or period end.
    const subscription = await stripe('subscriptions/' + encodeURIComponent(subscriptionId));
    return applySubscription(subscription, hashEmail(email));
  }

  if (type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
    if (!isHumanizerObject(object)) return false;
    const emailHash = object.metadata?.email_hash;
    if (!emailHash || String(emailHash).length < 32) return {ignored: 'no_email_hash'};
    if (type === 'customer.subscription.deleted') {
      await rpc('humanizer_revoke_plan', {p_email_hash: emailHash});
      return {revoked: 'deleted'};
    }
    return applySubscription(object, emailHash);
  }

  return false;
}

module.exports = {
  PRODUCT,
  PRICES,
  handleHumanizerWebhook,
};
