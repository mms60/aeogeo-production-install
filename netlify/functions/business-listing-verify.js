'use strict';

const { db } = require('./lib/db');
const { stripe } = require('./lib/stripe');
const {
  PRODUCT,
  planFor,
  buildPacket,
} = require('./lib/business-listing');

const SESSION_RE = /^cs_(test|live)_[A-Za-z0-9_-]{8,}$/;

function json(status, body) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify(body),
  };
}

function fail(status, message, code) {
  return json(status, { paid: false, error: message, code });
}

exports.handler = async event => {
  if ((event.httpMethod || 'GET').toUpperCase() !== 'GET') {
    return { statusCode: 405, headers: { Allow: 'GET' }, body: 'Method not allowed.' };
  }

  const sessionId = (event.queryStringParameters || {}).session_id || '';
  if (!SESSION_RE.test(sessionId)) {
    return fail(400, 'A valid checkout session is required.', 'BL_BAD_SESSION');
  }

  let session;
  try {
    session = await stripe(`checkout/sessions/${sessionId}`, { method: 'GET' });
  } catch (cause) {
    console.error('business-listing-verify Stripe failed', cause && cause.code ? cause.code : 'unknown');
    return fail(503, 'Payment verification is unavailable right now. Please retry.', 'BL_VERIFY_UNAVAILABLE');
  }

  if (!session || session.payment_status !== 'paid') {
    return fail(402, 'This checkout has not been paid.', 'BL_NOT_PAID');
  }
  const metadata = session.metadata || {};
  if (metadata.product !== PRODUCT || !metadata.order_id) {
    return fail(403, 'This receipt is not for the Business Listing Builder.', 'BL_MISMATCH');
  }
  if (session.client_reference_id && session.client_reference_id !== metadata.order_id) {
    return fail(403, 'This receipt does not match the saved order.', 'BL_MISMATCH');
  }

  let order;
  try {
    const rows = await db(
      `business_listing_orders?id=eq.${encodeURIComponent(metadata.order_id)}&select=id,buyer_email,tier,amount,currency,locations,status,checkout_session_id,paid_at,created_at`
    );
    order = Array.isArray(rows) ? rows[0] : null;
  } catch (cause) {
    console.error('business-listing-verify order lookup failed', cause && cause.code ? cause.code : 'unknown');
    return fail(503, 'The order could not be checked right now. Please retry.', 'BL_ORDER_UNAVAILABLE');
  }

  if (!order) return fail(404, 'The saved order could not be found.', 'BL_ORDER_NOT_FOUND');
  if (order.status === 'refunded' || order.status === 'cancelled') {
    return fail(403, 'This order is no longer active.', 'BL_ORDER_INACTIVE');
  }
  if (order.checkout_session_id && order.checkout_session_id !== session.id) {
    return fail(403, 'This receipt does not match the saved order.', 'BL_MISMATCH');
  }

  const plan = planFor(order.tier);
  if (!plan || metadata.tier !== order.tier) {
    return fail(403, 'This receipt does not match the selected package.', 'BL_MISMATCH');
  }
  if (String(session.currency || '').toLowerCase() !== 'usd' || Number(session.amount_total) !== plan.amount || Number(order.amount) !== plan.amount) {
    return fail(403, 'This receipt does not match the package price.', 'BL_MISMATCH');
  }
  if (!Array.isArray(order.locations) || order.locations.length < 1 || order.locations.length > plan.maxLocations) {
    return fail(409, 'The saved locations do not match this package. Please contact support with your receipt.', 'BL_ORDER_INVALID');
  }

  let packet;
  try {
    packet = buildPacket({
      tier: order.tier,
      email: order.buyer_email,
      locations: order.locations,
      orderId: order.id,
      paidAt: order.paid_at || new Date().toISOString(),
    });
  } catch (cause) {
    console.error('business-listing-verify packet failed', cause && cause.message ? cause.message : 'unknown');
    return fail(500, 'The packet could not be prepared. Please contact support with your receipt.', 'BL_PACKET_FAILED');
  }

  if (order.status !== 'paid' || !order.paid_at) {
    try {
      // A refund that lands between the read and this write must win: never
      // turn a refunded order back into a paid one.
      await db(`business_listing_orders?id=eq.${encodeURIComponent(order.id)}&status=neq.refunded`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: {
          status: 'paid',
          paid_at: order.paid_at || new Date().toISOString(),
          checkout_session_id: session.id,
          updated_at: new Date().toISOString(),
        },
      });
    } catch (cause) {
      console.error('business-listing-verify order update failed', cause && cause.code ? cause.code : 'unknown');
      // The payment is verified and the packet is already built. Do not withhold
      // the buyer's paid deliverable because a status write failed.
    }
  }

  return json(200, {
    paid: true,
    tier: plan.id,
    tier_name: plan.name,
    email: order.buyer_email,
    locations: order.locations,
    order_id: order.id,
    packet,
  });
};
