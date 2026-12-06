'use strict';

const { db } = require('./lib/db');
const { stripe, origin } = require('./lib/stripe');
const {
  PRODUCT,
  EMAIL_RE,
  planFor,
  validateLocations,
} = require('./lib/business-listing');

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

function error(status, message, code) {
  return json(status, { error: message, code });
}

exports.handler = async event => {
  if ((event.httpMethod || 'GET').toUpperCase() !== 'POST') {
    return { statusCode: 405, headers: { Allow: 'POST' }, body: 'Method not allowed.' };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return error(400, 'The checkout request could not be read.', 'BL_BAD_JSON');
  }

  const plan = planFor(body.tier);
  if (!plan) return error(400, 'Choose a valid listing package.', 'BL_BAD_TIER');
  const email = String(body.email || '').trim().slice(0, 320);
  if (!EMAIL_RE.test(email)) return error(400, 'Enter a valid email for the receipt.', 'BL_BAD_EMAIL');

  const checked = validateLocations(body.locations, plan);
  if (checked.error) return error(400, checked.error, 'BL_BAD_LOCATIONS');

  let order;
  try {
    const inserted = await db('business_listing_orders', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: {
        buyer_email: email,
        tier: plan.id,
        amount: plan.amount,
        currency: 'usd',
        locations: checked.locations,
        status: 'pending',
      },
    });
    order = Array.isArray(inserted) ? inserted[0] : inserted;
    if (!order || !order.id) throw new Error('The order record was not returned.');
  } catch (cause) {
    console.error('business-listing-checkout order failed', cause && cause.code ? cause.code : 'unknown');
    return error(503, 'Checkout could not be prepared right now. Please try again.', 'BL_ORDER_FAILED');
  }

  let base;
  try {
    base = origin();
  } catch {
    console.error('business-listing-checkout missing canonical origin');
    return error(503, 'Checkout is not configured. Reference: BL_ORIGIN.', 'BL_ORIGIN');
  }

  try {
    const session = await stripe('checkout/sessions', {
      method: 'POST',
      data: {
        mode: 'payment',
        customer_email: email,
        client_reference_id: order.id,
        'line_items[0][price]': plan.priceId,
        'line_items[0][quantity]': '1',
        success_url: `${base}/business-listing-builder/?session_id={CHECKOUT_SESSION_ID}&checkout=success`,
        cancel_url: `${base}/business-listing-builder/?checkout=cancelled`,
        'metadata[product]': PRODUCT,
        'metadata[tier]': plan.id,
        'metadata[order_id]': order.id,
        'payment_intent_data[metadata][product]': PRODUCT,
        'payment_intent_data[metadata][order_id]': order.id,
      },
    });
    if (!session || !session.id || !session.url) {
      throw Object.assign(new Error('Stripe did not return a checkout URL.'), { code: 'BL_SESSION_MISSING' });
    }

    await db(`business_listing_orders?id=eq.${encodeURIComponent(order.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: {
        checkout_session_id: session.id,
        updated_at: new Date().toISOString(),
      },
    });

    return json(200, { url: session.url, order_id: order.id });
  } catch (cause) {
    console.error('business-listing-checkout Stripe failed', cause && cause.code ? cause.code : 'unknown');
    return error(503, 'Secure checkout is unavailable right now. Please try again.', 'BL_CHECKOUT_FAILED');
  }
};
