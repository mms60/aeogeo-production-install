// GENERATED FILE — do not edit by hand.
// Source: supabase/functions/send-email/core.js + index.ts
// Rebuild with: node scripts/build-email-function.mjs

/**
 * Shared logic for the send-email Supabase Edge Function.
 *
 * Plain ESM with Web APIs only (fetch, Request, Response, crypto), so the same
 * module runs in Deno on Supabase and under Node in the test suite.
 *
 * Secrets come from Deno.env inside index.ts and are passed in here. Nothing in
 * this file reads a file, and nothing logs a key.
 */

const RESEND_URL = 'https://api.resend.com/emails';

// A single visitor address may send this many contact messages per window.
const CONTACT_LIMIT_SHORT = 5;
const CONTACT_WINDOW_SHORT_MS = 10 * 60 * 1000;
const CONTACT_LIMIT_DAY = 20;
const CONTACT_WINDOW_DAY_MS = 24 * 60 * 60 * 1000;
// The same message from the same address inside this window is a double click.
const CONTACT_DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
// A real person cannot fill the form this fast.
const MIN_FILL_MS = 1500;
// A claimed row younger than this is still being sent by another request.
const IN_FLIGHT_MS = 2 * 60 * 1000;

const MAX = {name: 120, email: 254, subject: 160, phone: 40, message: 5000, note: 2000};

const CUSTOMER_KINDS = new Set([
  'payment_succeeded',
  'payment_failed',
  'subscription_started',
  'subscription_canceled',
  'notification',
  'humanizer_receipt',
  'humanizer_canceled'
]);

const NETLIFY_PREVIEW = /^https:\/\/[a-z0-9-]+(--[a-z0-9-]+)?\.netlify\.app$/;
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:".]+(?:\.[^\s@<>()[\]\\,;:".]+)+$/;

const ALLOWED_ORIGINS = ['https://aeogeosearch.com', 'https://www.aeogeosearch.com'];

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return NETLIFY_PREVIEW.test(origin);
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const text = value => String(value ?? '').replace(/\r\n?/g, '\n').trim();

const clean = value => text(value).replace(/\s+/g, ' ');

function money(amountCents, currency) {
  const amount = Number(amountCents);
  if (!Number.isFinite(amount)) return null;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: String(currency || 'usd').toUpperCase()
    }).format(amount / 100);
  } catch {
    return (amount / 100).toFixed(2) + ' ' + String(currency || 'usd').toUpperCase();
  }
}

// Constant-time compare for the two server-to-server credentials.
function safeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function bearer(req) {
  const header = req.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function layout(title, lines, footer = '') {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;color:#10234a">'
    + '<h1 style="font-size:20px;margin:0 0 16px">' + escapeHtml(title) + '</h1>'
    + lines.map(line => '<p style="margin:0 0 12px">' + line + '</p>').join('')
    + footer
    + '</div>';
}

function contactMessage(input) {
  const name = input.name;
  const subject = input.subject || 'Website enquiry from ' + name;
  const rows = [
    ['Name', name],
    ['Email', input.email],
    ...(input.phone ? [['Phone', input.phone]] : []),
    ['Subject', input.subject || '(not given)']
  ];
  const table = '<table cellpadding="6" cellspacing="0" style="border-collapse:collapse;margin:0 0 16px">'
    + rows.map(([label, value]) => '<tr><td style="color:#475569">' + escapeHtml(label)
      + '</td><td style="font-weight:600">' + escapeHtml(value) + '</td></tr>').join('')
    + '</table>';
  return {
    subject: 'Contact form: ' + clean(subject).slice(0, MAX.subject),
    html: '<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;color:#10234a">'
      + '<h1 style="font-size:20px;margin:0 0 16px">New contact form message</h1>'
      + table
      + '<p style="margin:0 0 6px;color:#475569">Message</p>'
      + '<div style="white-space:pre-wrap;border-left:3px solid #6ea8ff;padding:0 0 0 12px">'
      + escapeHtml(text(input.message)) + '</div>'
      + '<p style="margin:16px 0 0;color:#475569;font-size:13px">Reply to this email to answer '
      + escapeHtml(name) + '.</p></div>',
    text: ['New contact form message', '', ...rows.map(([label, value]) => label + ': ' + value), '',
      text(input.message)].join('\n')
  };
}

function welcomeMessage(input) {
  const name = clean(input.name || '');
  return {
    subject: 'Welcome to AEO GEO Search',
    html: layout('Welcome to AEO GEO Search', [
      escapeHtml(name ? 'Hello ' + name + ',' : 'Hello,'),
      'Your account is confirmed. You can now run a GEO Audit, open the AI Visibility &amp; Schema Studio and track your pages from one place.',
      'Start here: <a href="https://aeogeosearch.com/geo-audit/run/">run your GEO Audit</a>.',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].map(line => line)),
    text: [
      name ? 'Hello ' + name + ',' : 'Hello,',
      '',
      'Your account is confirmed. You can now run a GEO Audit, open the AI Visibility & Schema Studio and track your pages from one place.',
      'Start here: https://aeogeosearch.com/geo-audit/run/',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].join('\n')
  };
}

function paymentMessage(input) {
  const {data} = input;
  const amount = money(data.amount, data.currency);
  const what = clean(data.description || 'your AEO GEO Search order');
  return {
    subject: 'Payment received' + (amount ? ' — ' + amount : ''),
    html: layout('Payment received', [
      'Thank you. We received ' + escapeHtml(amount || 'your payment') + ' for ' + escapeHtml(what) + '.',
      data.reference ? 'Reference: ' + escapeHtml(data.reference) : '',
      data.receiptUrl ? '<a href="' + escapeHtml(data.receiptUrl) + '">View your receipt</a>' : '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean)),
    text: [
      'Payment received',
      '',
      'We received ' + (amount || 'your payment') + ' for ' + what + '.',
      data.reference ? 'Reference: ' + data.reference : '',
      data.receiptUrl ? 'Receipt: ' + data.receiptUrl : '',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean).join('\n')
  };
}

function paymentFailedMessage(input) {
  const {data} = input;
  const amount = money(data.amount, data.currency);
  return {
    subject: 'Your payment did not go through',
    html: layout('Your payment did not go through', [
      'We could not charge ' + escapeHtml(amount || 'your saved payment method') + ' for ' + escapeHtml(clean(data.description || 'your subscription')) + '.',
      data.nextAttempt ? 'We will try again on ' + escapeHtml(clean(data.nextAttempt)) + '.' : '',
      'To keep your service active, update your card from <a href="https://aeogeosearch.com/account/">your account</a>.',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean)),
    text: [
      'Your payment did not go through',
      '',
      'We could not charge ' + (amount || 'your saved payment method') + ' for ' + clean(data.description || 'your subscription') + '.',
      data.nextAttempt ? 'We will try again on ' + clean(data.nextAttempt) + '.' : '',
      'To keep your service active, update your card from your account: https://aeogeosearch.com/account/',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean).join('\n')
  };
}

function subscriptionMessage(input) {
  const {data} = input;
  const plan = clean(data.plan || 'your plan');
  const started = input.kind === 'subscription_started';
  const when = clean(data.periodEnd || '');
  const title = started ? 'Your subscription is active' : 'Your subscription has ended';
  return {
    subject: started ? 'Your subscription is active' : 'Your subscription has ended',
    html: layout(title, [
      started
        ? 'Your ' + escapeHtml(plan) + ' subscription is active' + (when ? ' until ' + escapeHtml(when) : '') + '.'
        : 'Your ' + escapeHtml(plan) + ' subscription has ended' + (when ? ' on ' + escapeHtml(when) : '') + '.',
      data.note ? escapeHtml(clean(data.note)) : '',
      'Manage billing from <a href="https://aeogeosearch.com/account/">your account</a>.',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean)),
    text: [
      title,
      '',
      started ? 'Your ' + plan + ' subscription is active' + (when ? ' until ' + when : '') + '.'
        : 'Your ' + plan + ' subscription has ended' + (when ? ' on ' + when : '') + '.',
      data.note ? clean(data.note) : '',
      'Manage billing from your account: https://aeogeosearch.com/account/',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean).join('\n')
  };
}

function humanizerReceiptMessage(input) {
  const {data} = input;
  const amount = money(data.amount, data.currency);
  const plan = clean(data.plan || 'your plan');
  const interval = clean(data.interval || 'monthly');
  const perks = clean(data.perks || '');
  const title = 'Your AI Content Humanizer plan is active';
  const item = 'AI Content Humanizer ' + plan;
  return {
    subject: 'Your AI Content Humanizer receipt \u2014 ' + plan,
    html: layout(title, [
      'Thank you. Your ' + escapeHtml(item) + ' is active' + (amount ? ', and we received ' + escapeHtml(amount) + '.' : '.'),
      perks ? 'Your plan includes ' + escapeHtml(perks) + '.' : '',
      'It renews ' + escapeHtml(interval) + ' until you cancel. You can cancel any time from '
        + '<a href="https://aeogeosearch.com/account/">your account</a>.',
      'Open the humanizer: <a href="https://aeogeosearch.com/ai-content-humanizer">aeogeosearch.com/ai-content-humanizer</a>.',
      data.reference ? 'Receipt reference: ' + escapeHtml(clean(data.reference)) : '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean)),
    text: [
      title,
      '',
      'Thank you. Your ' + item + ' is active' + (amount ? ', and we received ' + amount + '.' : '.'),
      perks ? 'Your plan includes ' + perks + '.' : '',
      'It renews ' + interval + ' until you cancel. You can cancel any time from your account: https://aeogeosearch.com/account/',
      'Open the humanizer: https://aeogeosearch.com/ai-content-humanizer',
      data.reference ? 'Receipt reference: ' + clean(data.reference) : '',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].filter(Boolean).join('\n')
  };
}

function humanizerCanceledMessage(input) {
  const {data} = input;
  const plan = clean(data.plan || 'your plan');
  const until = clean(data.accessUntil || '');
  const title = 'Your AI Content Humanizer plan will end';
  return {
    subject: title + (until ? ' on ' + until : ''),
    html: layout(title, [
      'You canceled your AI Content Humanizer ' + escapeHtml(plan) + '. It stays active until '
        + escapeHtml(until || 'the end of the paid period') + ' and will not renew.',
      'After that date you can still humanize one text each week for free. '
        + 'Start a plan again any time from <a href="https://aeogeosearch.com/ai-content-humanizer">the humanizer page</a>.',
      'Manage billing from <a href="https://aeogeosearch.com/account/">your account</a>.',
      'Questions? Reply to this email or call (469) 905-2836.'
    ]),
    text: [
      title,
      '',
      'You canceled your AI Content Humanizer ' + plan + '. It stays active until ' + (until || 'the end of the paid period') + ' and will not renew.',
      'After that date you can still humanize one text each week for free. Start a plan again any time: https://aeogeosearch.com/ai-content-humanizer',
      'Manage billing from your account: https://aeogeosearch.com/account/',
      '',
      'Questions? Reply to this email or call (469) 905-2836.'
    ].join('\n')
  };
}

function noticeMessage(input) {
  const {data} = input;
  const body = text(data.message || input.message || '');
  return {
    subject: clean(input.subject || data.subject || 'An important notice about your AEO GEO Search account'),
    html: layout(clean(data.title || 'Account notice'), [escapeHtml(body).replace(/\n/g, '<br>')]),
    text: body
  };
}

function createHandler({
  env = {},
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  randomUUID = () => globalThis.crypto.randomUUID(),
  logger = console
} = {}) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = String(env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY || '').trim();
  const resendKey = String(env.RESEND_API_KEY || '').trim();
  const from = String(env.EMAIL_FROM || '').trim();
  const ownerTo = String(env.EMAIL_TO || '').trim();
  const ipSalt = String(env.EMAIL_IP_SALT || 'aeogeo-contact').trim();

  // A sender may be written as "Name <address>" or as a bare address.
  const fromAddress = (from.match(/<([^>]+)>/)?.[1] || from).trim();
  const configured = Boolean(url && serviceKey && resendKey && fromAddress && ownerTo && EMAIL.test(fromAddress));

  function headers(origin) {
    const base = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    };
    if (origin && isAllowedOrigin(origin)) {
      base['Access-Control-Allow-Origin'] = origin;
      base['Vary'] = 'Origin';
      base['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      base['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    }
    return base;
  }

  const json = (status, body, origin) => new Response(JSON.stringify(body), {status, headers: headers(origin)});

  async function db(path, {method = 'GET', body, prefer} = {}) {
    const requestHeaders = {
      apikey: serviceKey,
      'Content-Type': 'application/json',
      Prefer: prefer || 'return=representation'
    };
    if (!serviceKey.startsWith('sb_secret_')) requestHeaders.Authorization = 'Bearer ' + serviceKey;
    const response = await fetchImpl(url + '/rest/v1/' + path, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (!response.ok) {
      const error = new Error('Database request failed');
      error.status = response.status;
      error.code = data?.code;
      error.upstream = data;
      throw error;
    }
    return data;
  }

  async function sendResend({to, replyTo, subject, html, bodyText, idempotencyKey}) {
    const payload = {
      from,
      to: [to],
      subject,
      html,
      text: bodyText
    };
    if (replyTo) payload.reply_to = [replyTo];
    const response = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + resendKey,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        'User-Agent': 'aeogeo-email/1.0'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (!response.ok) {
      const message = clean(data?.message || data?.error || 'The email provider rejected the message.');
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return data?.id ? String(data.id) : null;
  }

  // Claim the dedupe key before anything is sent. A second request for the same
  // key either finds a finished row (duplicate) or takes over a failed one.
  async function claim({key, kind, to, replyTo, subject, metadata}) {
    const inserted = await db('email_log?on_conflict=idempotency_key&select=id,status,created_at', {
      method: 'POST',
      body: {idempotency_key: key, kind, to_email: to, reply_to: replyTo || null, subject, metadata: metadata || {}},
      prefer: 'resolution=ignore-duplicates,return=representation'
    });
    if (Array.isArray(inserted) && inserted.length === 1) return {id: inserted[0].id, claimed: true};
    const existing = await db('email_log?select=id,status,created_at&idempotency_key=eq.' + encodeURIComponent(key) + '&limit=1');
    const row = Array.isArray(existing) ? existing[0] : null;
    if (!row) return {id: null, claimed: false, duplicate: false};
    if (row.status === 'sent') return {id: row.id, claimed: false, duplicate: true};
    if (row.status === 'sending' && now() - Date.parse(row.created_at) < IN_FLIGHT_MS) {
      return {id: row.id, claimed: false, duplicate: true};
    }
    await db('email_log?id=eq.' + encodeURIComponent(row.id), {method: 'PATCH', body: {status: 'sending', error: null}});
    return {id: row.id, claimed: true};
  }

  async function finish(id, {status, providerId, error}) {
    if (!id) return;
    try {
      await db('email_log?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        body: {
          status,
          provider_message_id: providerId || null,
          error: error ? String(error).slice(0, 500) : null
        }
      });
    } catch (dbError) {
      logger.error('Email log update failed', id, dbError?.status || 'network');
    }
  }

  // One claim, one send, one status. Shared by every kind.
  async function deliver({key, kind, to, replyTo, subject, html, bodyText, metadata}) {
    const claimResult = await claim({key, kind, to, replyTo, subject, metadata});
    if (claimResult.duplicate) return {duplicate: true, logId: claimResult.id};
    if (!claimResult.claimed) throw Object.assign(new Error('The message could not be recorded.'), {code: 'email_claim'});
    try {
      const providerId = await sendResend({to, replyTo, subject, html, bodyText, idempotencyKey: key});
      await finish(claimResult.id, {status: 'sent', providerId});
      return {duplicate: false, logId: claimResult.id, providerId};
    } catch (sendError) {
      await finish(claimResult.id, {status: 'failed', error: sendError?.message});
      throw Object.assign(new Error(clean(sendError?.message || 'The email provider could not send the message.')), {
        status: 502,
        code: 'email_provider'
      });
    }
  }

  async function contact(req, payload, origin) {
    const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
      || req.headers.get('x-real-ip') || 'unknown';
    const form = {
      name: clean(payload.name),
      email: clean(payload.email).toLowerCase(),
      subject: clean(payload.subject).slice(0, MAX.subject),
      phone: clean(payload.phone).slice(0, MAX.phone),
      message: text(payload.message)
    };
    // Honeypot: a hidden field a person cannot see. A filled value is a bot.
    if (clean(payload.company || payload['bot-field'] || '')) {
      return json(200, {ok: true, ignored: true}, origin);
    }
    const elapsed = Number(payload.elapsed);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < MIN_FILL_MS) {
      return json(400, {error: 'Please take a moment to complete the form, then send it again.'}, origin);
    }
    if (!form.name || form.name.length > MAX.name) return json(400, {error: 'Enter your name (120 characters or fewer).'}, origin);
    if (!EMAIL.test(form.email)) return json(400, {error: 'Enter a valid email address.'}, origin);
    if (form.message.length < 10) return json(400, {error: 'Write at least 10 characters in your message.'}, origin);
    if (form.message.length > MAX.message) return json(400, {error: 'Keep your message to 5,000 characters or fewer.'}, origin);

    const ipHash = await sha256(ip + ':' + ipSalt);
    const messageHash = await sha256(form.email + '\n' + form.message);

    const since = new Date(now() - CONTACT_WINDOW_SHORT_MS).toISOString();
    const recent = await db('contact_submissions?select=id&ip_hash=eq.' + encodeURIComponent(ipHash)
      + '&created_at=gte.' + encodeURIComponent(since) + '&limit=' + CONTACT_LIMIT_DAY);
    if (Array.isArray(recent) && recent.length >= CONTACT_LIMIT_SHORT) {
      return json(429, {error: 'Too many messages from this connection. Please try again later, or call (469) 905-2836.'}, origin);
    }
    const daySince = new Date(now() - CONTACT_WINDOW_DAY_MS).toISOString();
    const today = await db('contact_submissions?select=id&ip_hash=eq.' + encodeURIComponent(ipHash)
      + '&created_at=gte.' + encodeURIComponent(daySince) + '&limit=' + CONTACT_LIMIT_DAY);
    if (Array.isArray(today) && today.length >= CONTACT_LIMIT_DAY) {
      return json(429, {error: 'Too many messages from this connection. Please try again tomorrow, or call (469) 905-2836.'}, origin);
    }

    const duplicateSince = new Date(now() - CONTACT_DUPLICATE_WINDOW_MS).toISOString();
    const duplicate = await db('contact_submissions?select=id&email=eq.' + encodeURIComponent(form.email)
      + '&message_hash=eq.' + messageHash + '&created_at=gte.' + encodeURIComponent(duplicateSince) + '&limit=1');
    if (Array.isArray(duplicate) && duplicate.length) {
      return json(200, {ok: true, duplicate: true}, origin);
    }

    const template = contactMessage(form);
    const result = await deliver({
      key: 'contact:' + (await sha256(form.email + '|' + messageHash + '|' + Math.floor(now() / CONTACT_DUPLICATE_WINDOW_MS))),
      kind: 'contact',
      to: ownerTo,
      replyTo: form.email,
      subject: template.subject,
      html: template.html,
      bodyText: template.text,
      metadata: {ip_hash: ipHash, from: 'contact-form'}
    });

    await db('contact_submissions', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        name: form.name,
        email: form.email,
        subject: form.subject || null,
        phone: form.phone || null,
        message: form.message,
        message_hash: messageHash,
        ip_hash: ipHash,
        user_agent: clean(req.headers.get('user-agent') || '').slice(0, 300) || null,
        email_log_id: result.logId || null
      }
    });

    return json(202, {ok: true, duplicate: Boolean(result.duplicate)}, origin);
  }

  // Server-only kinds must be called with a key that can actually read the
  // private email tables. The literal service-role key is the fast path; any
  // other key (for example a newer sb_secret_ key) has to prove its privilege
  // with one read on email_log, which the browser roles cannot pass.
  async function isTrustedToken(token) {
    if (!token) return false;
    if (serviceKey && safeEqual(token, serviceKey)) return true;
    try {
      const probe = await fetchImpl(url + '/rest/v1/email_log?select=id&limit=1', {
        headers: {apikey: token, Authorization: 'Bearer ' + token},
        signal: AbortSignal.timeout(8000)
      });
      return probe.ok;
    } catch {
      return false;
    }
  }

  async function welcome(req, origin) {
    const token = bearer(req);
    if (!token) return json(401, {error: 'Please sign in first.'}, origin);
    if (!url || !anonKey) return json(503, {error: 'The email service is not configured yet.'}, origin);
    const response = await fetchImpl(url + '/auth/v1/user', {
      headers: {apikey: anonKey, Authorization: 'Bearer ' + token},
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return json(401, {error: 'Please sign in again.'}, origin);
    const user = await response.json().catch(() => null);
    const email = clean(user?.email || '').toLowerCase();
    if (!EMAIL.test(email)) return json(401, {error: 'Please sign in again.'}, origin);
    if (!user?.email_confirmed_at) return json(403, {error: 'Confirm your email first.'}, origin);
    const template = welcomeMessage({name: user.user_metadata?.first_name || ''});
    const result = await deliver({
      key: 'welcome:' + user.id,
      kind: 'welcome',
      to: email,
      replyTo: ownerTo,
      subject: template.subject,
      html: template.html,
      bodyText: template.text,
      metadata: {user_id: user.id}
    });
    return json(result.duplicate ? 200 : 202, {ok: true, duplicate: Boolean(result.duplicate)}, origin);
  }

  async function customer(payload, origin) {
    const kind = payload.kind;
    if (!CUSTOMER_KINDS.has(kind)) return json(400, {error: 'Unknown email kind.'}, origin);
    const to = clean(payload.to).toLowerCase();
    if (!EMAIL.test(to)) return json(400, {error: 'A valid recipient email address is required.'}, origin);
    const key = clean(payload.idempotencyKey || '');
    if (!/^[A-Za-z0-9:._-]{8,200}$/.test(key)) return json(400, {error: 'A valid idempotency key is required.'}, origin);
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
    let template;
    if (kind === 'payment_succeeded') template = paymentMessage({kind, data});
    else if (kind === 'payment_failed') template = paymentFailedMessage({kind, data});
    else if (kind === 'subscription_started' || kind === 'subscription_canceled') template = subscriptionMessage({kind, data});
    else if (kind === 'humanizer_receipt') template = humanizerReceiptMessage({kind, data});
    else if (kind === 'humanizer_canceled') template = humanizerCanceledMessage({kind, data});
    else template = noticeMessage({kind, subject: payload.subject, data, message: payload.message});
    const result = await deliver({
      key,
      kind,
      to,
      replyTo: ownerTo,
      subject: template.subject,
      html: template.html,
      bodyText: template.text,
      metadata: {source: clean(data.source || 'service'), stripeEvent: clean(data.eventId || '')}
    });
    return json(result.duplicate ? 200 : 202, {ok: true, duplicate: Boolean(result.duplicate)}, origin);
  }

  return async function handler(req) {
    const origin = req.headers.get('origin');
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: headers(origin)});
    if (req.method !== 'POST') return json(405, {error: 'POST required.'}, origin);
    if (origin && !isAllowedOrigin(origin)) return json(403, {error: 'This origin may not send email.'}, origin);

    let payload;
    try {
      payload = await req.json();
    } catch {
      return json(400, {error: 'Send a JSON body.'}, origin);
    }
    const kind = clean(payload?.kind);
    if (!kind) return json(400, {error: 'A kind is required.'}, origin);

    try {
      if (!configured) {
        logger.error('Email service is not configured', {
          hasUrl: Boolean(url), hasKey: Boolean(serviceKey), hasResend: Boolean(resendKey),
          hasFrom: Boolean(from), hasTo: Boolean(ownerTo)
        });
        return json(503, {error: 'The email service is not configured yet. Please use the phone number or email address on this page.', code: 'email_configuration'}, origin);
      }
      if (kind === 'contact') {
        if (!isAllowedOrigin(origin)) return json(403, {error: 'This origin may not send email.'}, origin);
        return await contact(req, payload, origin);
      }
      if (kind === 'welcome') return await welcome(req, origin);
      if (CUSTOMER_KINDS.has(kind)) {
        if (!(await isTrustedToken(bearer(req)))) {
          return json(401, {error: 'This email kind is for the server only.'}, origin);
        }
        return await customer(payload, origin);
      }
      return json(400, {error: 'Unknown email kind.'}, origin);
    } catch (error) {
      logger.error('Email request failed', kind, error?.status || 'internal', error?.code || 'email_error');
      if (error?.code === 'email_provider') {
        return json(502, {error: 'The email service could not send the message. Please retry, or call (469) 905-2836.', code: 'email_provider'}, origin);
      }
      if (error?.code === 'email_claim') {
        return json(503, {error: 'The email could not be recorded. Please retry.', code: 'email_log'}, origin);
      }
      return json(503, {error: 'The email service is busy. Please retry in a moment.', code: 'email_database'}, origin);
    }
  };
}

// AEO GEO Search email endpoint (Supabase Edge Function).
//
// One function, several kinds of message:
//   contact               public contact form  -> EMAIL_TO, reply-to the visitor
//   welcome               signed-in customer   -> the customer
//   payment_succeeded     server only          -> the customer
//   payment_failed        server only          -> the customer
//   subscription_started  server only          -> the customer
//   subscription_canceled server only          -> the customer
//   notification          server only          -> the customer
//   humanizer_receipt     server only          -> the customer
//   humanizer_canceled    server only          -> the customer
//
// Secrets live in Supabase secrets and never reach the browser:
//   RESEND_API_KEY, EMAIL_FROM, EMAIL_TO, EMAIL_IP_SALT (optional)
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by
// the platform. All of the behaviour lives in core.js, which also runs under
// Node in tests/email-system.test.cjs.



const handler = createHandler({
  env: {
    SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
    SUPABASE_ANON_KEY: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    RESEND_API_KEY: Deno.env.get('RESEND_API_KEY') ?? '',
    EMAIL_FROM: Deno.env.get('EMAIL_FROM') ?? '',
    EMAIL_TO: Deno.env.get('EMAIL_TO') ?? '',
    EMAIL_IP_SALT: Deno.env.get('EMAIL_IP_SALT') ?? ''
  }
})

Deno.serve(handler)
