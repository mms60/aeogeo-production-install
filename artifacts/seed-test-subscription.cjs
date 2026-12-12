'use strict';
// Test-mode billing seed for the test project owner.
//
// Creates (or reuses) a real Stripe TEST-mode customer and subscription for the owner
// of the test Supabase project, then writes that Stripe state onto the owner's
// geo_subscriptions row in place. paid_through comes from the paid invoice's
// subscription line periods, through the same helper the deployed billing sync uses,
// so the row means the same thing a webhook sync would produce.
//
// Running it again reuses the same customer and subscription and writes nothing when
// the row already matches. Nothing in live mode is read or written.
//
// Before anything else it clears this owner's geo_checkout_sessions rows. The Phase 1a
// migration-24 fixtures left a live-mode row (livemode=true, cus_test_stale_customer),
// and geo_checkout_claim refuses to work when the stored livemode differs from the
// current one: the next create-checkout then fails with 409 CHECKOUT_CLAIM_CHECKOUT
// ("Test and live billing records must be reviewed…") until that row is gone. Those
// rows are attempt/lock records, not billing history, so the cleanup is safe to repeat.
// A row whose lock has not expired is left alone and the run stops instead, so an
// in-flight checkout is never stomped.
//
// Usage:
//   node artifacts/seed-test-subscription.cjs [--dry-run] [--plan starter] [--interval month]
//   node artifacts/seed-test-subscription.cjs --cleanup-only [--dry-run]
//     Clears the checkout fixtures only: no Stripe call, no subscription write.
//
// Environment:
//   STRIPE_SECRET_KEY_TEST   sk_test_… or rk_test_… (test mode only)
//   .env.test.local          TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TEST_OWNER_EMAIL
//
// No key, secret or token is ever printed.

const fs = require('node:fs');
const path = require('node:path');
const { PLANS, PRICE_KEYS } = require('../netlify/functions/lib/plans');
const { paidInvoiceThrough } = require('../netlify/functions/lib/billing-objects');

const ROOT = path.resolve(__dirname, '..');
const STRIPE_API = 'https://api.stripe.com/v1/';
const TEST_CARD_TOKEN = 'tok_visa';

function loadEnv() {
  const out = {};
  const file = path.join(ROOT, '.env.test.local');
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = trimmed.indexOf('=');
    if (at < 0) continue;
    let value = trimmed.slice(at + 1).trim();
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) {
      value = value.slice(1, -1).trim();
    }
    out[trimmed.slice(0, at).trim()] = value;
  }
  return out;
}

function flag(name) {
  return process.argv.includes('--' + name);
}

function option(name, fallback) {
  const at = process.argv.indexOf('--' + name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const DRY_RUN = flag('dry-run');
const CLEANUP_ONLY = flag('cleanup-only');
const PLAN = option('plan', 'starter');
const INTERVAL = option('interval', 'month');

function fail(message) {
  const error = new Error(message);
  error.seedFailure = true;
  throw error;
}

const env = loadEnv();
const DB_URL = (env.TEST_SUPABASE_URL || '').replace(/\/$/, '');
const DB_KEY = env.SUPABASE_SERVICE_ROLE_KEY || '';
const OWNER_EMAIL = (env.TEST_OWNER_EMAIL || '').trim();
const STRIPE_KEY = (process.env.STRIPE_SECRET_KEY_TEST || env.STRIPE_SECRET_KEY_TEST || '').trim();

function validateConfig() {
  if (!DB_URL) fail('TEST_SUPABASE_URL is missing from .env.test.local. Refusing to guess the project from SUPABASE_URL.');
  if (!DB_KEY) fail('SUPABASE_SERVICE_ROLE_KEY is missing from .env.test.local.');
  if (!OWNER_EMAIL) fail('TEST_OWNER_EMAIL is missing from .env.test.local.');
  if (!CLEANUP_ONLY && !/^(sk|rk)_test_[A-Za-z0-9_]+$/.test(STRIPE_KEY)) fail('STRIPE_SECRET_KEY_TEST must be a test-mode key (sk_test_…/rk_test_…); refusing to run.');
  if (!PLANS[PLAN]) fail('Unknown plan "' + PLAN + '". Use one of: ' + Object.keys(PLANS).join(', ') + '.');
  if (INTERVAL !== 'month' && INTERVAL !== 'year') fail('Interval must be month or year.');
  if (!/^[a-z0-9]{20}$/.test(PROJECT_REF)) fail('TEST_SUPABASE_URL is not a Supabase project URL: ' + DB_URL);
}

const PROJECT_REF = (() => {
  try { return new URL(DB_URL).hostname.split('.')[0]; } catch { return 'invalid-url'; }
})();

function form(object, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? prefix + '[' + key + ']' : key;
    if (typeof value === 'object') form(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

async function stripe(resource, method = 'GET', params) {
  const body = params ? form(params).toString() : null;
  const response = await fetch(STRIPE_API + resource, {
    method,
    headers: {
      Authorization: 'Bearer ' + STRIPE_KEY,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload && payload.error ? payload.error.message : 'no error body';
    const error = new Error(resource.split('?')[0] + ' -> HTTP ' + response.status + ': ' + detail);
    error.status = response.status;
    throw error;
  }
  return payload;
}

const dbHeaders = { apikey: DB_KEY, Authorization: 'Bearer ' + DB_KEY, 'Content-Type': 'application/json' };

async function db(resource, { method = 'GET', body } = {}) {
  const response = await fetch(DB_URL + '/rest/v1/' + resource, {
    method,
    headers: { ...dbHeaders, ...(body === undefined ? {} : { Prefer: 'return=representation' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(method + ' ' + resource.split('?')[0] + ' -> HTTP ' + response.status + ': ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}

async function findOwner() {
  for (let page = 1; page <= 20; page++) {
    const response = await fetch(DB_URL + '/auth/v1/admin/users?page=' + page + '&per_page=200', { headers: dbHeaders });
    if (!response.ok) throw new Error('admin user list -> HTTP ' + response.status);
    const body = await response.json().catch(() => ({}));
    const users = body.users || [];
    const found = users.find(user => String(user.email || '').toLowerCase() === OWNER_EMAIL.toLowerCase());
    if (found) return { id: found.id, email: found.email };
    if (users.length < 200) break;
  }
  return null;
}

function iso(seconds) {
  return Number.isSafeInteger(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

function sameValue(field, before, after) {
  if (before === after) return true;
  if (before === null || before === undefined || after === null || after === undefined) return false;
  if (field === 'paid_through' || field === 'credit_anchor') {
    const a = Date.parse(before), b = Date.parse(after);
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  }
  if (typeof before === 'boolean' || typeof after === 'boolean') return Boolean(before) === Boolean(after);
  return String(before) === String(after);
}

// geo_checkout_sessions is keyed by user and holds the in-flight attempt, the lock and
// the livemode the attempt was started in. Fixtures seeded by hand (Phase 1a) are the
// only reason a stale row exists here, and a stale row is what turns the next
// create-checkout into 409 CHECKOUT_CLAIM_CHECKOUT. Clearing every row for this owner
// restores the table to the state a fresh account has.
async function clearCheckoutFixtures(ownerId) {
  const query = 'geo_checkout_sessions?user_id=eq.' + encodeURIComponent(ownerId) +
    '&select=livemode,state,customer_id,lock_until,updated_at';
  const rows = await db(query);
  if (!Array.isArray(rows) || rows.length === 0) {
    console.log('checkout fixtures: none');
    return;
  }
  const locked = rows.filter(row => row.lock_until && Date.parse(row.lock_until) > Date.now());
  if (locked.length) {
    fail('A checkout attempt still holds the lock (lock_until ' + locked[0].lock_until +
      '); refusing to delete an in-flight row. Wait for it to expire, then rerun.');
  }
  for (const row of rows) {
    console.log('  clearing: livemode=' + row.livemode + ' state=' + row.state +
      ' customer=' + (row.customer_id || '-') + ' updated=' + (row.updated_at || '-'));
  }
  if (DRY_RUN) {
    console.log('checkout fixtures: ' + rows.length + ' row(s) would be deleted');
    return;
  }
  await db('geo_checkout_sessions?user_id=eq.' + encodeURIComponent(ownerId), { method: 'DELETE' });
  const left = await db('geo_checkout_sessions?user_id=eq.' + encodeURIComponent(ownerId) + '&select=user_id');
  if (Array.isArray(left) && left.length) fail('checkout fixtures: ' + left.length + ' row(s) still present after the delete.');
  console.log('checkout fixtures: deleted ' + rows.length + ' row(s); none remain');
}

async function ensurePrice() {
  const lookupKey = PRICE_KEYS[PLAN] && PRICE_KEYS[PLAN][INTERVAL];
  if (!lookupKey) fail('No price lookup key is defined for plan "' + PLAN + '" / ' + INTERVAL + '.');
  const list = await stripe('prices?active=true&type=recurring&limit=10&lookup_keys[]=' + encodeURIComponent(lookupKey));
  const prices = (list.data || []).filter(price => price.lookup_key === lookupKey);
  if (prices.length !== 1) fail('Expected exactly one active price with lookup key ' + lookupKey + ', found ' + prices.length + '.');
  const price = prices[0];
  const expectedAmount = PLANS[PLAN][INTERVAL === 'year' ? 'annual' : 'monthly'];
  if (price.currency !== 'usd' || price.unit_amount !== expectedAmount || price.recurring?.interval !== INTERVAL || price.recurring?.interval_count !== 1) {
    fail('Price ' + price.id + ' (' + price.currency + ' ' + price.unit_amount + ' / ' + price.recurring?.interval + ' x' + price.recurring?.interval_count +
      ') does not match the configured ' + PLAN + ' ' + INTERVAL + ' price (' + expectedAmount + ' usd, interval_count 1).');
  }
  return { price, lookupKey };
}

async function ensureCustomer(current, ownerId) {
  const existingId = /^cus_[A-Za-z0-9]+$/.test(current?.customer_id || '') ? current.customer_id : null;
  if (existingId) {
    try {
      const customer = await stripe('customers/' + existingId);
      if (customer.livemode !== false) fail('Customer ' + existingId + ' is not a test-mode customer.');
      const owner = customer.metadata?.user_id;
      if (!owner) {
        if (!DRY_RUN) await stripe('customers/' + existingId, 'POST', { metadata: { user_id: ownerId } });
        return { customer: { ...customer, metadata: { ...customer.metadata, user_id: ownerId } }, action: 'reused (metadata user_id stamped)' };
      }
      if (owner === ownerId) return { customer, action: 'reused' };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  if (DRY_RUN) return { customer: { id: '(would create)', livemode: false }, action: 'would create' };
  const created = await stripe('customers', 'POST', {
    email: OWNER_EMAIL,
    metadata: { user_id: ownerId, test_seed: 'true' }
  });
  if (created.livemode !== false) fail('Stripe created a live-mode customer; aborting before any database write.');
  return { customer: created, action: 'created' };
}

async function ensureSubscription(customer, ownerId, priceId) {
  const list = await stripe('subscriptions?customer=' + encodeURIComponent(customer.id) + '&status=all&limit=100');
  if (list.has_more) fail('Customer ' + customer.id + ' has more than 100 subscriptions; refusing to guess which one to reuse.');
  const usable = (list.data || []).filter(sub =>
    !['canceled', 'incomplete_expired'].includes(sub.status) &&
    sub.items?.data?.length === 1 &&
    sub.items.data[0].price?.id === priceId
  );
  const owned = usable.filter(sub => sub.metadata?.user_id === ownerId);
  const unowned = usable.filter(sub => !sub.metadata?.user_id);
  const chosen = (owned.length ? owned : unowned).sort((a, b) => b.created - a.created)[0];
  if (chosen) {
    if (chosen.livemode !== false) fail('Subscription ' + chosen.id + ' is not in test mode.');
    if (!chosen.metadata?.user_id && !DRY_RUN) {
      await stripe('subscriptions/' + chosen.id, 'POST', { metadata: { user_id: ownerId, plan: PLAN, test_seed: 'true' } });
      chosen.metadata = { ...chosen.metadata, user_id: ownerId };
    }
    return { subscription: chosen, action: chosen.metadata?.user_id ? 'reused' : 'reused (metadata user_id stamped)' };
  }
  if (DRY_RUN) return { subscription: { id: '(would create)', status: 'active', livemode: false }, action: 'would create' };

  const method = await stripe('payment_methods', 'POST', { type: 'card', card: { token: TEST_CARD_TOKEN } });
  if (method.livemode !== false) fail('Stripe returned a live-mode payment method; aborting.');
  await stripe('payment_methods/' + method.id + '/attach', 'POST', { customer: customer.id });
  await stripe('customers/' + customer.id, 'POST', { invoice_settings: { default_payment_method: method.id } });
  const created = await stripe('subscriptions', 'POST', {
    customer: customer.id,
    default_payment_method: method.id,
    items: { 0: { price: priceId } },
    payment_behavior: 'error_if_incomplete',
    metadata: { user_id: ownerId, plan: PLAN, test_seed: 'true' },
    expand: ['latest_invoice']
  });
  if (created.livemode !== false) fail('Stripe created a live-mode subscription; aborting before any database write.');
  return { subscription: created, action: 'created' };
}

async function paidInvoiceFor(subscription, priceId) {
  let invoice = subscription.latest_invoice;
  if (typeof invoice === 'string') invoice = await stripe('invoices/' + invoice);
  if (invoice && invoice.status === 'open') {
    if (DRY_RUN) return { invoice, through: null, wouldPay: invoice.id };
    invoice = await stripe('invoices/' + invoice.id + '/pay', 'POST', {});
  }
  if (!invoice || invoice.status !== 'paid') {
    const paid = await stripe('invoices?subscription=' + encodeURIComponent(subscription.id) + '&status=paid&limit=1');
    if (paid.data?.length) invoice = paid.data[0];
  }
  if (!invoice || invoice.status !== 'paid') return { invoice: invoice || null, through: null };
  return { invoice, through: paidInvoiceThrough(invoice, PLAN, id => (id === priceId ? { plan: PLAN } : null)) };
}

(async () => {
  validateConfig();
  console.log('project ref: ' + PROJECT_REF + ' (test project from TEST_SUPABASE_URL)');
  console.log('owner email: ' + OWNER_EMAIL);
  if (!CLEANUP_ONLY) console.log('plan: ' + PLAN + ' / ' + INTERVAL + (DRY_RUN ? '   [dry run: no Stripe or database writes]' : ''));

  if (!CLEANUP_ONLY) {
    const balance = await stripe('balance');
    if (balance.livemode !== false) fail('The Stripe key resolved to live mode; aborting before any read of live objects or write.');
  }

  const owner = await findOwner();
  if (!owner) fail('No auth user matches ' + OWNER_EMAIL + ' in project ' + PROJECT_REF + '. Create the test owner first.');
  console.log('owner user: ' + owner.id);

  await clearCheckoutFixtures(owner.id);
  if (CLEANUP_ONLY) {
    console.log('cleanup only: no Stripe object and no subscription row was read or written.');
    return;
  }

  const rows = await db('geo_subscriptions?user_id=eq.' + encodeURIComponent(owner.id) + '&select=*');
  const current = Array.isArray(rows) && rows.length ? rows[0] : null;
  console.log('seeded row: ' + (current
    ? 'plan=' + current.plan + ' status=' + current.status + ' mode=' + current.billing_mode +
      ' customer=' + (current.customer_id || '-') + ' subscription=' + (current.subscription_id || '-') +
      ' paid_through=' + (current.paid_through || '-')
    : 'missing (will be created for this owner)'));

  const { price, lookupKey } = await ensurePrice();
  console.log('price: ' + price.id + ' (' + lookupKey + ', ' + price.currency + ' ' + price.unit_amount + ' / ' + price.recurring.interval + ')');

  const customer = await ensureCustomer(current, owner.id);
  console.log('customer: ' + customer.customer.id + ' (' + customer.action + ')');

  const { subscription, action } = await ensureSubscription(customer.customer, owner.id, price.id);
  console.log('subscription: ' + subscription.id + ' (' + action + ', status ' + subscription.status + ')');

  const paid = await paidInvoiceFor(subscription, price.id);
  if (paid.wouldPay) console.log('invoice: ' + paid.wouldPay + ' is open; a real run would pay it with the test card.');
  if (!paid.through) {
    if (DRY_RUN && !current) return console.log('dry run: a new subscription would be created and its paid period read back; nothing to compare yet.');
    fail('No paid subscription invoice with a complete line list was found for ' + subscription.id + '; refusing to write access without a paid period.');
  }
  if (!['active', 'trialing'].includes(subscription.status)) {
    fail('Subscription ' + subscription.id + ' is ' + subscription.status + ', not active/trialing; refusing to seed paid access.');
  }
  console.log('paid invoice: ' + paid.invoice.id + ' (period end ' + paid.through + ')');

  const desired = {
    customer_id: customer.customer.id,
    subscription_id: subscription.id,
    plan: PLAN,
    status: subscription.status,
    billing_mode: 'test',
    credit_anchor: current?.credit_anchor || iso(subscription.start_date),
    paid_through: paid.through,
    last_paid_invoice_id: paid.invoice.id,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end)
  };
  // A same-subscription invoice never shortens an already recorded paid period.
  if (current && current.subscription_id === subscription.id && current.paid_through && Date.parse(current.paid_through) > Date.parse(desired.paid_through)) {
    desired.paid_through = new Date(current.paid_through).toISOString();
  }

  const changes = Object.entries(desired).filter(([field, value]) => !sameValue(field, current ? current[field] : undefined, value));
  if (current && changes.length === 0) {
    console.log('no change: the seeded row already matches this customer, subscription and paid period.');
    return;
  }
  for (const [field, value] of changes) {
    console.log('  ' + field + ': ' + (current ? JSON.stringify(current[field]) : '(new row)') + ' -> ' + JSON.stringify(value));
  }
  if (DRY_RUN) return console.log('dry run: ' + changes.length + ' field(s) would change; nothing written.');

  const written = current
    ? await db('geo_subscriptions?user_id=eq.' + encodeURIComponent(owner.id), { method: 'PATCH', body: { ...desired, updated_at: new Date().toISOString() } })
    : await db('geo_subscriptions', { method: 'POST', body: { user_id: owner.id, ...desired } });
  if (!Array.isArray(written) || written.length !== 1) {
    fail('geo_subscriptions write returned ' + (Array.isArray(written) ? written.length : 'no') + ' row(s); expected exactly one.');
  }

  const verify = (await db('geo_subscriptions?user_id=eq.' + encodeURIComponent(owner.id) + '&select=*'))[0];
  const wrong = Object.entries(desired).filter(([field, value]) => !sameValue(field, verify[field], value));
  if (wrong.length) fail('Row verification failed for: ' + wrong.map(([field]) => field).join(', '));
  console.log('row ' + (current ? 'updated in place' : 'created') + ': ' + changes.length + ' field(s) written, verified against Stripe.');
  console.log('  status=' + verify.status + ' mode=' + verify.billing_mode + ' customer=' + verify.customer_id +
    ' subscription=' + verify.subscription_id + ' paid_through=' + verify.paid_through);
})().catch(error => {
  console.log('ERROR: ' + error.message);
  process.exitCode = 1;
});
