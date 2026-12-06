'use strict';

// Business Listing Builder Stripe webhook handling.
//
// The success page remains the fastest way for a buyer to get the packet, but
// it is not the source of truth. These events keep the private order table in
// sync even when the buyer closes the browser before the success page loads.
//
// Stripe remains authoritative: a completed session is re-read from the API and
// checked against the saved order before it is marked paid. Updates are written
// with status guards so out-of-order deliveries cannot turn a refund back into a
// paid order or cancel one that has already been paid.

const { PRODUCT, planFor } = require('./business-listing');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.expired',
  'charge.refunded',
]);
const ORDER_FIELDS = 'id,buyer_email,tier,amount,currency,status,checkout_session_id,paid_at';

function problem(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function rows(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

function orderId(value) {
  const id = String(value || '').trim().toLowerCase();
  return UUID_RE.test(id) ? id : null;
}

function orderPath(id) {
  return `business_listing_orders?id=eq.${encodeURIComponent(id)}`;
}

async function readOrder(db, id) {
  const found = rows(await db(`${orderPath(id)}&select=${ORDER_FIELDS}`))[0];
  return found || null;
}

function assertMode(event, object) {
  if (typeof event.livemode === 'boolean' && typeof object?.livemode === 'boolean' && event.livemode !== object.livemode) {
    throw problem(503, 'The Stripe event mode does not match the retrieved payment.', 'BL_WEBHOOK_MODE');
  }
}

function eventSession(event) {
  const session = event.data?.object;
  return session && session.metadata?.product === PRODUCT ? session : null;
}

function planForOrder(order) {
  const plan = planFor(order?.tier);
  if (!plan || Number(order.amount) !== plan.amount || String(order.currency || '').toLowerCase() !== 'usd') {
    throw problem(503, 'The saved Business Listing Builder order does not match the package catalog.', 'BL_ORDER_INVALID');
  }
  return plan;
}

function assertSessionMatchesOrder(session, order, plan) {
  if (session.metadata?.product !== PRODUCT) {
    throw problem(503, 'The Stripe session is not a Business Listing Builder checkout.', 'BL_WEBHOOK_PRODUCT');
  }
  if (session.metadata?.order_id !== order.id) {
    throw problem(503, 'The Stripe session does not match the saved order.', 'BL_WEBHOOK_ORDER');
  }
  if (session.client_reference_id && session.client_reference_id !== order.id) {
    throw problem(503, 'The Stripe session reference does not match the saved order.', 'BL_WEBHOOK_REFERENCE');
  }
  if (session.metadata?.tier !== order.tier) {
    throw problem(503, 'The Stripe session package does not match the saved order.', 'BL_WEBHOOK_TIER');
  }
  if (String(session.currency || '').toLowerCase() !== 'usd' || Number(session.amount_total) !== plan.amount) {
    throw problem(503, 'The Stripe session amount does not match the saved order.', 'BL_WEBHOOK_AMOUNT');
  }
  if (order.checkout_session_id && order.checkout_session_id !== session.id) {
    throw problem(503, 'The saved order belongs to a different Stripe session.', 'BL_WEBHOOK_SESSION');
  }
}

async function markPaid(event, session, { db }) {
  const id = orderId(session.metadata?.order_id);
  if (!id) throw problem(503, 'The Stripe session has no valid order reference.', 'BL_WEBHOOK_ORDER');

  const order = await readOrder(db, id);
  if (!order) throw problem(503, 'The Business Listing Builder order could not be found.', 'BL_ORDER_NOT_FOUND');
  if (order.status === 'refunded') {
    return { businessListing: true, orderId: id, paid: false, ignored: 'refunded' };
  }

  const plan = planForOrder(order);
  assertSessionMatchesOrder(session, order, plan);

  const paidAt = order.paid_at || new Date(
    (Number.isFinite(Number(event.created)) ? Number(event.created) * 1000 : Date.now())
  ).toISOString();
  const updated = rows(await db(`${orderPath(id)}&status=neq.refunded`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: {
      status: 'paid',
      paid_at: paidAt,
      checkout_session_id: session.id,
      updated_at: new Date().toISOString(),
    },
  }))[0];

  if (!updated) {
    const latest = await readOrder(db, id);
    if (latest?.status === 'refunded') {
      return { businessListing: true, orderId: id, paid: false, ignored: 'refunded' };
    }
    throw problem(503, 'The paid Business Listing Builder order could not be recorded.', 'BL_ORDER_UPDATE');
  }

  return { businessListing: true, orderId: id, paid: true };
}

async function paidEvent(event, { db, stripe }) {
  const eventObject = eventSession(event);
  if (!eventObject) return null;
  if (!eventObject.id) throw problem(503, 'The Stripe event has no checkout session.', 'BL_WEBHOOK_SESSION');

  const session = await stripe(`checkout/sessions/${encodeURIComponent(eventObject.id)}`);
  assertMode(event, session);
  if (session.metadata?.product !== PRODUCT) {
    throw problem(503, 'The Stripe session is not a Business Listing Builder checkout.', 'BL_WEBHOOK_PRODUCT');
  }
  if (eventObject.metadata?.order_id !== session.metadata?.order_id) {
    throw problem(503, 'The Stripe event does not match the retrieved session.', 'BL_WEBHOOK_ORDER');
  }

  const paid = session.status === 'complete' && session.payment_status === 'paid';
  if (!paid) {
    if (event.type === 'checkout.session.async_payment_succeeded') {
      throw problem(503, 'Stripe reported a successful async payment that is not paid yet.', 'BL_WEBHOOK_UNPAID');
    }
    // `checkout.session.completed` can arrive before an async payment settles.
    // Acknowledge it, but leave the order pending for the async-success event.
    return { businessListing: true, orderId: orderId(session.metadata?.order_id), paid: false, ignored: 'unpaid' };
  }

  return markPaid(event, session, { db });
}

async function expiredEvent(event, { db, stripe }) {
  const eventObject = eventSession(event);
  if (!eventObject) return null;
  if (!eventObject.id) throw problem(503, 'The Stripe event has no checkout session.', 'BL_WEBHOOK_SESSION');

  const session = await stripe(`checkout/sessions/${encodeURIComponent(eventObject.id)}`);
  assertMode(event, session);
  if (session.metadata?.product !== PRODUCT) {
    throw problem(503, 'The Stripe session is not a Business Listing Builder checkout.', 'BL_WEBHOOK_PRODUCT');
  }
  if (eventObject.metadata?.order_id !== session.metadata?.order_id) {
    throw problem(503, 'The Stripe event does not match the retrieved session.', 'BL_WEBHOOK_ORDER');
  }

  const id = orderId(session.metadata?.order_id);
  if (!id) throw problem(503, 'The Stripe session has no valid order reference.', 'BL_WEBHOOK_ORDER');
  if (session.status !== 'expired') {
    return { businessListing: true, orderId: id, ignored: session.status === 'complete' ? 'completed' : 'not_expired' };
  }

  const order = await readOrder(db, id);
  if (!order) throw problem(503, 'The Business Listing Builder order could not be found.', 'BL_ORDER_NOT_FOUND');
  if (order.checkout_session_id && order.checkout_session_id !== session.id) {
    throw problem(503, 'The saved order belongs to a different Stripe session.', 'BL_WEBHOOK_SESSION');
  }
  if (order.status !== 'pending') {
    return { businessListing: true, orderId: id, cancelled: order.status === 'cancelled', ignored: order.status };
  }

  const updated = rows(await db(`${orderPath(id)}&status=eq.pending`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: {
      status: 'cancelled',
      checkout_session_id: session.id,
      updated_at: new Date().toISOString(),
    },
  }))[0];
  if (!updated) {
    const latest = await readOrder(db, id);
    if (latest && latest.status !== 'pending') {
      return { businessListing: true, orderId: id, cancelled: latest.status === 'cancelled', ignored: latest.status };
    }
    throw problem(503, 'The expired Business Listing Builder order could not be updated.', 'BL_ORDER_UPDATE');
  }

  return { businessListing: true, orderId: id, cancelled: true };
}

async function refundEvent(event, { db, stripe }) {
  const charge = event.data?.object;
  if (!charge || typeof charge !== 'object') return null;

  let metadata = charge.metadata && typeof charge.metadata === 'object' ? charge.metadata : {};
  if (metadata.product !== PRODUCT || !orderId(metadata.order_id)) {
    const paymentIntent = typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : charge.payment_intent?.id;
    if (!paymentIntent) return null;
    const intent = await stripe(`payment_intents/${encodeURIComponent(paymentIntent)}`);
    if (intent?.metadata?.product !== PRODUCT) return null;
    assertMode(event, intent);
    metadata = intent.metadata;
  }
  assertMode(event, charge);

  const id = orderId(metadata.order_id);
  if (!id) throw problem(503, 'The refund has no valid Business Listing Builder order reference.', 'BL_WEBHOOK_ORDER');

  const order = await readOrder(db, id);
  if (!order) throw problem(503, 'The Business Listing Builder order could not be found.', 'BL_ORDER_NOT_FOUND');
  if (order.status === 'cancelled') {
    return { businessListing: true, orderId: id, refunded: false, ignored: 'cancelled' };
  }
  if (order.status === 'refunded') {
    return { businessListing: true, orderId: id, refunded: true };
  }

  // The order table has one refund state, so any refund closes packet access.
  // This is deliberately conservative for partial refunds.
  const updated = rows(await db(`${orderPath(id)}&status=in.(pending,paid,refunded)`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: {
      status: 'refunded',
      updated_at: new Date().toISOString(),
    },
  }))[0];
  if (!updated) {
    const latest = await readOrder(db, id);
    if (latest?.status === 'refunded') {
      return { businessListing: true, orderId: id, refunded: true };
    }
    if (latest?.status === 'cancelled') {
      return { businessListing: true, orderId: id, refunded: false, ignored: 'cancelled' };
    }
    throw problem(503, 'The refunded Business Listing Builder order could not be updated.', 'BL_ORDER_UPDATE');
  }

  return { businessListing: true, orderId: id, refunded: true };
}

function makeBusinessListingWebhook({ db, stripe }) {
  if (typeof db !== 'function' || typeof stripe !== 'function') {
    throw new TypeError('The Business Listing Builder webhook needs database and Stripe clients.');
  }
  return async function handle(event) {
    if (!event || !TYPES.has(event.type)) return null;
    if (event.type === 'charge.refunded') return refundEvent(event, { db, stripe });
    if (event.type === 'checkout.session.expired') return expiredEvent(event, { db, stripe });
    return paidEvent(event, { db, stripe });
  };
}

function configuredBusinessListingWebhook() {
  const { db } = require('./db');
  const { stripe } = require('./stripe');
  return makeBusinessListingWebhook({ db, stripe });
}

module.exports = {
  makeBusinessListingWebhook,
  configuredBusinessListingWebhook,
};
