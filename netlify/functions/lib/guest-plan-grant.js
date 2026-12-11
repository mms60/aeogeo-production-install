'use strict';
// Link a paid guest plan to an account.
//
// The guest checkout endpoint never creates an account. This handler runs only
// after Stripe signs a paid checkout event, so a script that posts emails can
// make customers and unpaid sessions, but not accounts. The account is found or
// created from the email Stripe collected, the subscription gets the account
// id, and the ownership row is written. The billing sync then grants the plan
// from the paid invoice in the same webhook request.

const crypto = require('node:crypto');

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE = 'guest_plan_checkout';
const fail = (status, message) => Object.assign(new Error(message), {status});

function createGuestPlanGrant({
  db,
  stripe,
  env = process.env,
  fetchImpl = (...args) => fetch(...args),
  mode = () => require('./stripe-credential').stripeKeyMode(env)
} = {}) {
  function authConnection() {
    const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
    const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
    if (!url || !key) throw fail(503, 'The account service is not configured. The plan cannot be linked yet.');
    return {url, headers: {apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'}};
  }

  async function findUser(email) {
    const {url, headers} = authConnection();
    const response = await fetchImpl(url + '/auth/v1/admin/users?filter=' + encodeURIComponent(email) + '&per_page=50', {headers, signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw fail(503, 'The account service could not be reached. Stripe will retry.');
    const body = await response.json().catch(() => null);
    return (body?.users || []).find(user => String(user?.email || '').toLowerCase() === email) || null;
  }

  async function ensureUser(email) {
    const existing = await findUser(email);
    if (existing) return {id: existing.id, created: false};
    const {url, headers} = authConnection();
    const response = await fetchImpl(url + '/auth/v1/admin/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({email, email_confirm: true, user_metadata: {signup: SOURCE}}),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      const user = await response.json().catch(() => null);
      if (UUID.test(String(user?.id || ''))) return {id: user.id, created: true};
    }
    // A second delivery of the same event can race the first one. Re-read before
    // giving up, so the retry links the account that now exists.
    const raced = await findUser(email);
    if (raced) return {id: raced.id, created: false};
    throw fail(503, 'The account could not be created. Stripe will retry.');
  }

  async function handle(event) {
    const object = event?.data?.object;
    if (!object) return null;
    const sessionEvents = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
    if (!sessionEvents.has(event.type)) return null;
    if (object.metadata?.source !== SOURCE) return null;
    if (object.payment_status !== 'paid') return null;
    if (object.mode !== 'subscription') throw fail(400, 'A guest plan session must be a subscription.');

    const live = mode() === 'live';
    if (object.livemode !== live) throw fail(400, 'The guest plan payment mode does not match the server key.');
    const customer = typeof object.customer === 'string' ? object.customer : object.customer?.id;
    if (!/^cus_[A-Za-z0-9]+$/.test(customer || '')) throw fail(400, 'The guest plan payment has no customer.');
    const subscriptionId = typeof object.subscription === 'string' ? object.subscription : object.subscription?.id;
    if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '')) throw fail(400, 'The guest plan payment has no subscription.');
    const email = String(object.customer_details?.email || object.customer_email || object.metadata?.guest_email || '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) throw fail(400, 'The guest plan payment has no usable buyer email.');

    // The subscription is the record every later invoice and cancel event reads,
    // so its customer and payment mode must match this session before it is
    // written to an account.
    const subscription = await stripe('subscriptions/' + encodeURIComponent(subscriptionId));
    const subscriptionCustomer = typeof subscription?.customer === 'string' ? subscription.customer : subscription?.customer?.id;
    if (subscriptionCustomer !== customer || subscription.livemode !== live) throw fail(400, 'The guest plan subscription does not belong to this payment.');

    const user = await ensureUser(email);

    if (subscription.metadata?.user_id !== user.id) {
      await stripe('subscriptions/' + encodeURIComponent(subscriptionId), {
        method: 'POST',
        data: {'metadata[user_id]': user.id, 'metadata[source]': SOURCE},
        idempotency: 'geo-guest-link-' + subscriptionId
      });
    }

    // billing-sync only accepts a subscription whose customer belongs to the
    // account, and it reads that from this row. Write it before the sync runs.
    await db('geo_checkout_sessions?on_conflict=user_id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        user_id: user.id,
        customer_id: customer,
        livemode: live,
        state: 'open',
        stripe_id: object.id,
        plan: object.metadata?.plan || null,
        interval: object.metadata?.interval || null,
        updated_at: new Date().toISOString()
      }
    });

    return {linked: true, userId: user.id, newAccount: user.created, email};
  }

  return {handle};
}

function configuredGuestPlanGrant() {
  const {db} = require('./db');
  const {stripe} = require('./stripe');
  return createGuestPlanGrant({db, stripe});
}

module.exports = {createGuestPlanGrant, configuredGuestPlanGrant, SOURCE};
