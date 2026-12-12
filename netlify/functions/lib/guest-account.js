'use strict';
// A buyer can pay before they have an account.
//
// The pricing pages collect one email address, this module makes or finds the
// account for it, and the set-password email is sent only after Stripe says the
// payment is paid. No password is created here, so an abandoned checkout leaves
// an address that can still use "Forgot password".
//
// The service role key stays in the server environment. It is never sent to the
// browser.

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE = 'guest_checkout';
const fail = (status, message) => Object.assign(new Error(message), { status });

function validEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return EMAIL.test(email) && email.length <= 254 ? email : '';
}

function createGuestAccount({ env = process.env, fetchImpl = (...args) => fetch(...args) } = {}) {
  function connection() {
    const url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
    const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
    if (!url || !key) throw fail(503, 'The account service is not configured. No payment was taken.');
    return { url, headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } };
  }

  function siteOrigin() {
    let url;
    try { url = new URL(env.PUBLIC_SITE_URL || env.URL || 'https://aeogeosearch.com'); } catch { throw fail(503, 'The site address is not configured.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw fail(503, 'The site address requires review.');
    return url.origin;
  }

  async function findUser(email) {
    const { url, headers } = connection();
    const response = await fetchImpl(url + '/auth/v1/admin/users?filter=' + encodeURIComponent(email) + '&per_page=50', {
      headers,
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw fail(503, 'The account service could not be reached. No payment was taken.');
    const body = await response.json().catch(() => null);
    return (body?.users || []).find(user => String(user?.email || '').toLowerCase() === email) || null;
  }

  // The same address always maps to the same account. A second attempt for a
  // buyer who abandoned checkout reuses the row instead of making a duplicate.
  async function ensureUser(value) {
    const email = validEmail(value);
    if (!email) throw fail(400, 'Enter the email address for your receipt.');

    const existing = await findUser(email);
    if (existing) {
      if (!UUID.test(String(existing.id || ''))) throw fail(503, 'The account record requires review.');
      return { id: existing.id, email, created: false };
    }

    const { url, headers } = connection();
    const response = await fetchImpl(url + '/auth/v1/admin/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email, email_confirm: true, user_metadata: { signup: SOURCE } }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      const user = await response.json().catch(() => null);
      if (UUID.test(String(user?.id || ''))) return { id: user.id, email, created: true };
    }

    // Two checkouts for one new address can race. Re-read before giving up.
    const raced = await findUser(email).catch(() => null);
    if (raced && UUID.test(String(raced.id || ''))) return { id: raced.id, email, created: false };
    throw fail(503, 'The account could not be created. No payment was taken.');
  }

  // One row per paid checkout session. The primary key is what makes the
  // webhook and the return page safe to race: only the insert that wins sends.
  async function claimSend(sessionId, email, source) {
    const { url, headers } = connection();
    const response = await fetchImpl(url + '/rest/v1/guest_signin_links?on_conflict=session_id', {
      method: 'POST',
      headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ session_id: sessionId, email: email || null, source }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      const rows = await response.json().catch(() => null);
      return Array.isArray(rows) && rows.length > 0;
    }
    const body = await response.json().catch(() => ({}));
    const code = String(body?.code || '');
    // The table is added by database/36-guest-signin-links.sql. Until it is
    // applied, send anyway: a missing email is worse for the buyer than a
    // possible second copy.
    if (response.status === 404 || code === '42P01' || code === 'PGRST205') {
      console.warn('guest_signin_links is missing; sending without the one-per-payment guard');
      return true;
    }
    throw fail(503, 'The sign-in email could not be sent yet.');
  }

  async function releaseSend(sessionId) {
    const { url, headers } = connection();
    const response = await fetchImpl(
      url + '/rest/v1/guest_signin_links?session_id=eq.' + encodeURIComponent(sessionId),
      { method: 'DELETE', headers, signal: AbortSignal.timeout(15000) }
    );
    // A missing table means there is no claim to release.
    if (!response.ok && response.status !== 404) {
      throw fail(503, 'The sign-in email could not be sent yet.');
    }
    return true;
  }

  // Sends the standard Supabase reset email. The buyer sets a password and
  // signs in; the report is already granted to the account by then.
  async function sendPasswordLink(value, nextPath = '/account/') {
    const email = validEmail(value);
    if (!email) throw fail(400, 'The payment has no usable buyer email.');
    const next = /^\/[A-Za-z0-9_\-./#?=&%]*$/.test(String(nextPath || '')) ? String(nextPath) : '/account/';
    const redirect = new URL('/auth/callback/?recovery=1&next=' + encodeURIComponent(next), siteOrigin()).href;
    const { url, headers } = connection();
    const response = await fetchImpl(url + '/auth/v1/recover?redirect_to=' + encodeURIComponent(redirect), {
      method: 'POST',
      headers,
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(15000)
    });
    // Supabase answers 429 when mail is throttled. The buyer can use the normal
    // "Forgot password" link, so this is not a payment failure.
    if (!response.ok && response.status !== 429) throw fail(503, 'The sign-in email could not be sent.');
    return true;
  }

  // The only entry point the webhook and the return page use. The first caller
  // claims the session and sends; every later caller gets duplicate: true.
  async function sendPaidLink({ sessionId, email, nextPath = '/account/', source = 'return_page' } = {}) {
    const sid = String(sessionId || '');
    if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) throw fail(400, 'A valid checkout session is required.');
    const claimed = await claimSend(sid, validEmail(email), source);
    if (!claimed) return { sent: false, duplicate: true };
    try {
      await sendPasswordLink(email, nextPath);
      return { sent: true, duplicate: false };
    } catch (error) {
      // Release the claim so Stripe's retry, or the return page, can send.
      await releaseSend(sid).catch(() => {});
      throw error;
    }
  }

  return { ensureUser, sendPasswordLink, sendPaidLink, claimSend, releaseSend, validEmail };
}

function configuredGuestAccount() {
  return createGuestAccount();
}

module.exports = { createGuestAccount, configuredGuestAccount, validEmail, SOURCE };
