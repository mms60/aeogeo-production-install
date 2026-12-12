'use strict';

// The live Stripe endpoint is shared by every product, and the competitor
// tables are optional on a deployment that has not migrated them yet. These
// tests pin the guard: an unavailable competitor store or payment/backend
// configuration declines the event (false) so the billing sync still runs, while
// a real failure still throws so Stripe retries the delivery.

const test = require('node:test');
const assert = require('node:assert/strict');
const {createCompetitorIntelligence} = require('../netlify/functions/lib/competitor-intelligence');

const databaseError = extra => Object.assign(
  new Error('The audit database could not complete this request.'),
  {status: 503, code: 'backend_database', ...extra}
);

function build({dbImpl, credential = () => ({key: 'sk_test_fake', mode: 'test'})}) {
  return createCompetitorIntelligence({
    stripe: async () => {
      throw new Error('Stripe must not be called for this event.');
    },
    db: dbImpl,
    authUser: async () => null,
    credential,
    portalConfiguration: async () => ({}),
    normalURL: value => value
  });
}

const subscriptionDeleted = (metadata = undefined) => ({
  id: 'evt_test_deleted_1',
  type: 'customer.subscription.deleted',
  livemode: false,
  data: {object: {id: 'sub_test_1', object: 'subscription', status: 'canceled', ...(metadata ? {metadata} : {})}}
});

test('a missing competitor table declines the event instead of throwing', async () => {
  const competitor = build({dbImpl: async () => { throw databaseError({upstreamStatus: 404}); }});
  assert.equal(await competitor.webhook(subscriptionDeleted()), false);
});

test('a missing competitor table declines an event that carries competitor metadata', async () => {
  const competitor = build({dbImpl: async () => { throw databaseError({upstreamStatus: 404}); }});
  assert.equal(await competitor.webhook(subscriptionDeleted({purchase_kind: 'aeogeo_competitor_v1'})), false);
});

test('a missing payment key declines the event instead of throwing', async () => {
  const competitor = build({
    dbImpl: async () => [],
    credential: () => {
      throw Object.assign(new Error('No Stripe server key.'), {status: 503, code: 'PAYMENT_KEY_MISSING'});
    }
  });
  assert.equal(await competitor.webhook(subscriptionDeleted({purchase_kind: 'aegeo_competitor_v1'})), false);
});

test('a real database failure still throws so Stripe retries the delivery', async () => {
  const competitor = build({dbImpl: async () => { throw databaseError({upstreamStatus: 500}); }});
  await assert.rejects(
    () => competitor.webhook(subscriptionDeleted()),
    err => err.code === 'backend_database'
  );
});

test('an event that belongs to another product returns false and writes nothing', async () => {
  const writes = [];
  const competitor = build({
    dbImpl: async path => {
      if (!String(path).startsWith('geo_competitor_entitlements')) writes.push(path);
      return [];
    }
  });
  assert.equal(await competitor.webhook(subscriptionDeleted()), false);
  assert.deepEqual(writes, []);
});
