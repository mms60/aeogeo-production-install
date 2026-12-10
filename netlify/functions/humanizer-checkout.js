'use strict';
// AI Content Humanizer - Stripe Checkout for the two paid plans.
//
// The browser sends only a plan name and a billing interval. The price IDs live
// here, so a request can never open a checkout for a price we did not approve.
// One free rewrite per week is enforced by the Supabase function; this endpoint
// is how a reader buys more.

const crypto = require('node:crypto');
const {reply} = require('./lib/db');
const {stripe} = require('./lib/stripe');

const SITE = 'https://aeogeosearch.com';
const PAGE = SITE + '/ai-content-humanizer';

const PRICES = {
  beginner: {
    month: 'price_1UjU6WBIJX5f6Wmhvx4gAoLv',
    year: 'price_1UjU7FBIJX5f6WmhdFBk7B8C',
  },
  professional: {
    month: 'price_1UjU8DBIJX5f6WmhJ3YLGgDy',
    year: 'price_1UjU8fBIJX5f6Wmh6JB1Eu1G',
  },
};

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;

const hashEmail = (email) =>
  crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');

function originOf(event) {
  const allowed = new Set([SITE, 'https://www.aeogeosearch.com', 'https://aeogeosearch.com']);
  const header = event?.headers?.origin || event?.headers?.Origin;
  return allowed.has(header) ? header : SITE;
}

exports.handler = async event => {
  const method = String(event.httpMethod || '').toUpperCase();
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': originOf(event),
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
      body: '',
    };
  }
  if (method !== 'POST') return reply(405, {error: 'POST required'});

  let body;
  try {
    const raw = Buffer.from(event.body || '', event.isBase64Encoded ? 'base64' : 'utf8');
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return reply(400, {error: 'Send a JSON body with plan, interval and email.'});
  }

  const plan = String(body?.plan || '').toLowerCase();
  const interval = String(body?.interval || 'month').toLowerCase();
  const email = String(body?.email || '').trim();

  if (!PRICES[plan]) return reply(400, {error: 'Choose a plan to continue.'});
  if (!PRICES[plan][interval]) return reply(400, {error: 'Choose monthly or yearly billing.'});
  if (!EMAIL.test(email) || email.length > 254) {
    return reply(400, {error: 'Enter the email address for your account.'});
  }

  if (!process.env.STRIPE_SECRET_KEY) {
    console.error('Humanizer checkout has no Stripe server key');
    return reply(503, {error: 'Checkout is not available right now. Please try again later.'});
  }

  // A paid session grants nothing on its own: only the verified webhook grants
  // the plan. The site's one Stripe endpoint (/stripe-webhook) hands humanizer
  // events to lib/humanizer-webhook.js. Without that endpoint's signing secret a
  // buyer would pay and get nothing, so no session opens until it is connected.
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  // The signing secret is shared with every other product, so its presence says
  // nothing about THIS product's events. A buyer must never pay before the live
  // endpoint sends the humanizer events, so the checkout stays paused until an
  // operator confirms them and sets HUMANIZER_CHECKOUT_LIVE=1. Fail closed: a
  // missing secret or a missing flag both keep the checkout paused.
  const live = Boolean(webhookSecret) && process.env.HUMANIZER_CHECKOUT_LIVE === '1';
  if (!live) {
    console.error('Humanizer checkout is paused: ' + (!webhookSecret ? 'the Stripe webhook secret is not set' : 'HUMANIZER_CHECKOUT_LIVE is not 1'));
    return reply(503, {
      error: 'Checkout is paused until payment confirmation is connected. Please try again later.',
      code: 'webhook_not_configured'
    });
  }

  try {
    const session = await stripe('checkout/sessions', {
      method: 'POST',
      data: {
        mode: 'subscription',
        'line_items[0][price]': PRICES[plan][interval],
        'line_items[0][quantity]': 1,
        customer_email: email,
        allow_promotion_codes: 'true',
        success_url: PAGE + '?humanized=1',
        cancel_url: PAGE + '?checkout=cancel',
        'metadata[product]': 'humanizer',
        'metadata[plan]': plan,
        'metadata[interval]': interval,
        'metadata[email_hash]': hashEmail(email),
        'subscription_data[metadata][product]': 'humanizer',
        'subscription_data[metadata][plan]': plan,
        'subscription_data[metadata][interval]': interval,
        'subscription_data[metadata][email_hash]': hashEmail(email),
      },
      idempotency: 'humanizer-' + hashEmail(email) + '-' + plan + '-' + interval,
    });

    if (!session || typeof session.url !== 'string') {
      console.error('Humanizer checkout returned no URL', plan, interval);
      return reply(502, {error: 'Checkout could not start. Please try again.'});
    }
    return reply(200, {url: session.url});
  } catch (error) {
    console.error('Humanizer checkout failed', plan, interval, error?.code || 'internal');
    return reply(Number(error?.status) === 503 ? 503 : 502, {
      error: 'Checkout could not start right now. Please try again.',
    });
  }
};

exports.PRICES = PRICES;
