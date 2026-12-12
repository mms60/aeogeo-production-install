'use strict';
// Send the set-password email for a paid guest checkout.
//
// The page calls this after it returns from Stripe with the session id. The
// server reads the session from Stripe and refuses anything that is not a paid
// order for one of our products, so a stranger cannot use this to mail an
// address. The buyer can also use "Forgot password" at any time.

const SESSION = /^cs_[A-Za-z0-9_]+$/;
const SCAN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTENT_DECAY = 'content_decay';
const PRODUCT = 'aeogeo_product';

function reply(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body)
  };
}

function clientIP(event) {
  return String(event?.headers?.['x-nf-client-connection-ip'] || event?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
}

function createGuestSigninLink({
  stripe,
  account,
  competitorKind = 'aeogeo_competitor_v1',
  now = () => Date.now()
} = {}) {
  if (typeof stripe !== 'function' || !account) throw new Error('Missing guest sign-in dependencies');
  const attempts = new Map();

  // A light per-instance limit. The real guard is that only a paid session id
  // can send one mail, and session ids cannot be guessed.
  function throttled(ip) {
    if (!ip) return false;
    const at = now();
    const list = (attempts.get(ip) || []).filter(time => at - time < 10 * 60 * 1000);
    if (list.length >= 8) {
      attempts.set(ip, list);
      return true;
    }
    list.push(at);
    attempts.set(ip, list);
    return false;
  }

  async function handler(event) {
    if (event.httpMethod === 'OPTIONS') {
      return { statusCode: 204, headers: { 'Access-Control-Allow-Origin': 'https://aeogeosearch.com', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }, body: '' };
    }
    if (event.httpMethod !== 'POST') return reply(405, { error: 'POST required' });
    if ((event.body || '').length > 2000) return reply(413, { error: 'Request too large' });

    let body;
    try {
      body = JSON.parse(event.body || '{}');
    } catch {
      return reply(400, { error: 'Invalid JSON request.' });
    }

    const sessionId = String(body?.sessionId || '').trim();
    if (!SESSION.test(sessionId)) return reply(400, { error: 'A valid checkout session is required.' });
    if (throttled(clientIP(event))) return reply(429, { error: 'Too many requests. Try again in a few minutes.' });

    try {
      const session = await stripe('checkout/sessions/' + encodeURIComponent(sessionId));
      const product = session?.metadata?.product || session?.metadata?.purchase_kind;
      const ours = product === CONTENT_DECAY || product === competitorKind || product === PRODUCT;
      if (!ours) return reply(403, { error: 'That checkout does not belong to this site.' });
      if (session.status !== 'complete' || session.payment_status !== 'paid') {
        return reply(409, { error: 'That payment is not complete yet.' });
      }
      const email = String(session.metadata?.guest_email || session.customer_details?.email || session.customer_email || '').trim().toLowerCase();
      // Carry the scan and the session through the email link, so the credit
      // is spent on the scan that was running when the buyer paid.
      const scanId = String(session.metadata?.scan_id || '');
      const next = product === CONTENT_DECAY
        ? '/content-decay/?credit=1'
          + (SCAN.test(scanId) ? '&scan=' + encodeURIComponent(scanId) : '')
          + '&session_id=' + encodeURIComponent(sessionId)
        : '/competitor-intelligence/#workspace';
      if (!email) return reply(409, { error: 'That checkout has no buyer email.' });
      const result = await account.sendPaidLink({ sessionId, email, nextPath: next, source: 'return_page' });
      return reply(200, { sent: result.sent === true, alreadySent: result.duplicate === true });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 503;
      if (status >= 500) console.error('Guest sign-in link failed', status, error?.code || 'guest_link_error');
      return reply(status, { error: status >= 500 ? 'The sign-in email could not be sent. Use "Forgot password" on the login page.' : error.message });
    }
  }

  return { handler };
}

function configuredGuestSigninLink() {
  const { stripe } = require('./lib/stripe');
  const { configuredGuestAccount } = require('./lib/guest-account');
  return createGuestSigninLink({ stripe, account: configuredGuestAccount() });
}

exports.handler = event => configuredGuestSigninLink().handler(event);
exports.createGuestSigninLink = createGuestSigninLink;
