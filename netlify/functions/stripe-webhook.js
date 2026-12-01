'use strict';
const {reply} = require('./lib/db');
const {verifyWebhook} = require('./lib/stripe');
const {configuredBillingSync} = require('./lib/billing-sync');
const supported = new Set(['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.expired','invoice.paid','invoice.payment_failed','customer.subscription.updated','customer.subscription.deleted','charge.refunded','charge.dispute.created','charge.dispute.updated','charge.dispute.closed']);

// A product handler owns its own tables and configuration. When that store or
// config is absent the handler cannot answer for its product, which says nothing
// about the event's other products: skip it and let the rest of the chain run.
// Only recognised configuration failures are skipped. A handler error — a 404
// for a row it expected, a 503 that did not name its configuration, a payload
// mismatch — still throws, so Stripe retries rather than losing the event.
const CONFIGURATION_CODES = new Set(['backend_configuration', 'backend_database', 'signing_configuration', 'PGRST205', '42P01', 'CONTENT_DECAY_SITE_URL']);
const configurationFailure = err =>
 CONFIGURATION_CODES.has(String(err?.code || ''))
 || /could not find the table|schema cache|is not configured/i.test(String(err?.message || ''));

exports.handler = async event => {
 if (event.httpMethod !== 'POST') return reply(405, {error: 'POST required'});
 const raw = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8');
 if (!verifyWebhook(raw, event.headers?.['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)) return reply(400, {error: 'Invalid webhook signature'});
 let e;try {e = JSON.parse(raw.toString('utf8'));} catch {return reply(400, {error: 'Invalid event'});}
 if (typeof e.id !== 'string' || !e.id.startsWith('evt_') || typeof e.type !== 'string') return reply(400, {error: 'Invalid event'});
 if (!supported.has(e.type)) return reply(200, {received: true, ignored: true});
 const skipped = [];
 async function product(name, load) {
  try {
   return await load();
  } catch (err) {
   if (!configurationFailure(err)) throw err;
   skipped.push(name);
   console.error('Stripe webhook product handler skipped', e.id, name, err?.code || err?.status || 'configuration');
   return null;
  }
 }
 try {
  const competitorResult = await product('competitor_intelligence', () => require("./lib/competitor-intelligence").configuredCompetitorIntelligence().webhook(e));
  if (competitorResult) return reply(200, {received: true, competitorIntelligence: true});
  const contentResult = await product('content_service', () => require("./lib/content-service").configuredContentService().webhook(e));
  if (contentResult) return reply(200, {received: true, contentService: true});
  const guestResult = await product('guest_service', () => require("./lib/guest-service-checkout").configuredGuestServiceCheckout().webhook(e));
  if (guestResult) return reply(200, {received: true, guestService: true});
  const serviceResult = await product('service', () => require("./lib/service-checkout").configuredServiceCheckout().webhook(e));
  if (serviceResult) return reply(200, {received: true, service: true});
  const entityPurchaseResult = await product('entity_purchase', () => require("./lib/entity-purchases").handleWebhook(e));
  if (entityPurchaseResult) return reply(200, {received: true, entityPurchase: true});
  const studioResult = await product('studio', () => require("./lib/studio-link").handleStudioWebhook(e));
  if (studioResult) return reply(200, {received: true, studio: true});
  // Content Decay shares this live endpoint. Stripe signs each endpoint
  // separately, and this is the endpoint already configured for checkout,
  // refund and dispute events. handleWebhook returns false for another
  // product's records, so the remaining handlers still run.
  if (e.livemode === true && process.env.STRIPE_SECRET_KEY) {
    // checkout.session.expired is routed only for this product's metadata,
    // because every product's checkout sessions expire. Refunds and disputes
    // carry no product metadata, so they are offered to this handler and fall
    // through when it does not recognise the payment.
    const isContentDecay = ((e.type === 'checkout.session.completed'
      || e.type === 'checkout.session.async_payment_succeeded'
      || e.type === 'checkout.session.expired')
      && e.data?.object?.metadata?.product === 'content_decay')
      || e.type === 'charge.refunded'
      || e.type === 'charge.dispute.created'
      || e.type === 'charge.dispute.closed';
    if (isContentDecay) {
      const contentDecayResult = await product('content_decay', () => require("./lib/content-decay-purchases").handleWebhook(e));
      if (contentDecayResult) return reply(200, {received: true, contentDecay: true});
    }
  }
  const result = await configuredBillingSync().event(e);
  return reply(200, {received: true, ignored: !!result.ignored, ...(skipped.length ? {skipped} : {})});
 } catch (err) {
  console.error('Stripe webhook reconciliation failed', e.id, err.status || 'internal');
  return reply(500, {error: 'Billing update could not finish. Stripe should retry.'});
 }
};
