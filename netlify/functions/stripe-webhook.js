'use strict';
const {reply} = require('./lib/db');
const {verifyWebhook} = require('./lib/stripe');
const {configuredBillingSync} = require('./lib/billing-sync');
const supported = new Set(['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.expired','invoice.paid','invoice.payment_failed','customer.subscription.updated','customer.subscription.deleted','charge.refunded','charge.dispute.created','charge.dispute.updated','charge.dispute.closed']);

// A product handler owns its own tables and configuration. When that store or
// config is absent the handler cannot answer for its product, which says nothing
// about the event's other products: skip it and let the rest of the chain run.
// The test is narrow on purpose. Skipping turns a failure into a 200, and a 200
// is the one answer Stripe never retries, so nothing may be skipped unless the
// error itself says something is missing. `backend_database` alone is NOT a
// skip: lib/db.js uses it for every database failure, including an outage or a
// timeout, and swallowing those would silently drop the event. Only a missing
// relation/function/column (PostgREST PGRST205/PGRST204/PGRST106, Postgres
// 42P01/42703/42883, or a 404 whose message names the missing object) and a
// configuration that reports itself unset are skipped. Everything else — a 500,
// a timeout, a payload mismatch, a 404 for a row the handler expected — throws,
// so Stripe retries instead of losing the event.
const MISSING_STORE_CODES = new Set(['PGRST205', 'PGRST204', 'PGRST106', '42P01', '42703', '42883']);
const MISSING_CONFIG_CODES = new Set(['backend_configuration', 'signing_configuration', 'CONTENT_DECAY_SITE_URL']);
const MISSING_STORE = /could not find the (?:table|column|function)|(?:table|relation|column|function) .{0,120}does not exist|schema cache/i;
const MISSING_CONFIG = /is not configured|not configured|configuration is missing/i;
const configurationFailure = err => {
 const code = String(err?.code || '');
 if (MISSING_CONFIG_CODES.has(code)) return true;
 const upstreamCode = String(err?.upstreamCode || '');
 if (MISSING_STORE_CODES.has(code) || MISSING_STORE_CODES.has(upstreamCode)) return true;
 // db() keeps the public shape stable and attaches what PostgREST said; a bare
 // backend_database has no upstream evidence and is treated as a real failure.
 const said = `${err?.upstreamMessage || ''} ${err?.message || ''}`;
 if (err?.upstreamStatus === 404 && MISSING_STORE.test(said)) return true;
 if (MISSING_CONFIG.test(said)) return true;
 return false;
};

// A handler's deliberate refusal (refunded charge, wrong livemode, ownership
// mismatch) carries an HTTP status. Retrying such an event can never succeed, so
// it must be acknowledged rather than turned into the 500 that makes Stripe
// retry for days. Server errors keep the 500.
function typedRefusal(error) {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 400 && status < 500;
}
exports.handler = async event => {
 if (event.httpMethod !== 'POST') return reply(405, {error: 'POST required'});
 const raw = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8');
 if (!verifyWebhook(raw, event.headers?.['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)) return reply(400, {error: 'Invalid webhook signature'});
 let e;try {e = JSON.parse(raw.toString('utf8'));} catch {return reply(400, {error: 'Invalid event'});}
 if (typeof e.id !== 'string' || !e.id.startsWith('evt_') || typeof e.type !== 'string') return reply(400, {error: 'Invalid event'});
 if (!supported.has(e.type)) return reply(200, {received: true, ignored: true});
 // The signature is verified above, so this event is genuine. Offer it to the
 // customer email system. An email failure is logged and never changes the
 // billing answer: Stripe must not retry a payment that is already settled.
 try {
  const {notifyStripeEvent} = require('./lib/email-events');
  // A subscription event names the customer, not the address. Look it up in
  // Stripe so a cancellation notice still reaches the buyer. A failed lookup
  // returns an empty address and the email stays skipped.
  const customerEmail = async id => {
   if (!id || !process.env.STRIPE_SECRET_KEY) return '';
   try {
    const {stripe} = require('./lib/stripe');
    const customer = await stripe('customers/' + encodeURIComponent(id));
    return String(customer?.email || '');
   } catch (error) {
    console.error('Customer email lookup failed', id, error?.code || 'internal');
    return '';
   }
  };
  const emailed = await notifyStripeEvent(e, {lookupCustomerEmail: customerEmail});
  if (!emailed.sent) console.log('Customer email skipped', e.id, e.type, emailed.duplicate ? 'duplicate' : emailed.reason || 'skipped');
 } catch (emailError) {
  console.error('Customer email bridge failed', e.id, emailError?.message || 'internal');
 }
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
  let competitorResult;
  try {
   competitorResult = await product('competitor_intelligence', () => require("./lib/competitor-intelligence").configuredCompetitorIntelligence().webhook(e));
  } catch (error) {
   if (!typedRefusal(error)) throw error;
   console.warn('Competitor webhook refused event', e.id, error.status, String(error.message || '').slice(0, 200));
   return reply(200, {received: true, competitorRefused: true});
  }
  if (competitorResult) return reply(200, {received: true, competitorIntelligence: true});
  const contentResult = await product('content_service', () => require("./lib/content-service").configuredContentService().webhook(e));
  if (contentResult) return reply(200, {received: true, contentService: true});
  const guestResult = await product('guest_service', () => require("./lib/guest-service-checkout").configuredGuestServiceCheckout().webhook(e));
  if (guestResult) return reply(200, {received: true, guestService: true});
  const listingResult = await product('business_listing', () => require("./lib/business-listing-webhook").configuredBusinessListingWebhook()(e));
  if (listingResult) return reply(200, {received: true, businessListing: true});
  const serviceResult = await product('service', () => require("./lib/service-checkout").configuredServiceCheckout().webhook(e));
  if (serviceResult) return reply(200, {received: true, service: true});
  const entityPurchaseResult = await product('entity_purchase', () => require("./lib/entity-purchases").handleWebhook(e));
  if (entityPurchaseResult) return reply(200, {received: true, entityPurchase: true});
  const studioResult = await product('studio', () => require("./lib/studio-link").handleStudioWebhook(e));
  if (studioResult) return reply(200, {received: true, studio: true});
  // The AI Content Humanizer is a subscription: one plan for each email hash,
  // kept in humanizer_subscriptions. One endpoint and one signing secret serve
  // it, like every other product on this site.
  const humanizerResult = await product('humanizer', () => require("./lib/humanizer-webhook").handleHumanizerWebhook(e));
  if (humanizerResult) return reply(200, {received: true, humanizer: true});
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
  // A guest plan buyer pays before any account exists. The account is created
  // here, from a signed paid event and the email Stripe verified, never from
  // the public form. Then the sync below grants the plan in this same request.
  const guestPlan = await product('guest_plan', () => require("./lib/guest-plan-grant").configuredGuestPlanGrant().handle(e));
  if (guestPlan?.linked) console.log('Guest plan linked to an account', guestPlan.newAccount ? 'new' : 'existing');
  const result = await configuredBillingSync().event(e);
  return reply(200, {received: true, ignored: !!result.ignored, ...(skipped.length ? {skipped} : {})});
 } catch (err) {
  console.error('Stripe webhook reconciliation failed', e.id, err.status || 'internal');
  return reply(500, {error: 'Billing update could not finish. Stripe should retry.'});
 }
};
