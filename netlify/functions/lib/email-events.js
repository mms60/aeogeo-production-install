'use strict';
// Stripe webhook -> email system bridge.
//
// The webhook has already verified the Stripe signature before this module runs.
// This module only decides which customer email an event deserves, and posts it
// to the Supabase Edge Function that owns the Resend credential. Deduplication
// happens twice: the key below is unique per event and email kind, and the edge
// function's email_log table refuses a second row with the same key. A Stripe
// retry therefore never sends a second email.
//
// Nothing here throws to the caller: billing reconciliation must not fail because
// an email could not be sent, and Stripe would then retry a payment event that is
// already settled. Failures return {sent:false, reason} for the caller to log.

const ENDPOINT_PATH = '/functions/v1/send-email';

const dateOnly = value => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  return new Date(number * 1000).toISOString().slice(0, 10);
};

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@<>()[\]\\,;:".]+(?:\.[^\s@<>()[\]\\,;:".]+)+$/;

function recipientOf(object) {
  const candidates = [
    object?.customer_details?.email,
    object?.customer_email,
    object?.receipt_email,
    object?.billing_details?.email,
    object?.charges?.data?.[0]?.billing_details?.email
  ];
  for (const candidate of candidates) {
    const email = clean(candidate).toLowerCase();
    if (EMAIL.test(email)) return email;
  }
  return '';
}

function productLabel(object) {
  const metadata = object?.metadata || {};
  return clean(metadata.product_label || metadata.plan_label || metadata.product || metadata.plan || '') || 'your AEO GEO Search order';
}

// Plan wording copied from /ai-content-humanizer, so a buyer reads the same
// words in the email as on the plan card, not the internal word "humanizer".
const HUMANIZER_PLANS = {
  beginner: {
    name: 'Beginner plan',
    perks: '1,000 words per rewrite and 20,000 words a month'
  },
  professional: {
    name: 'Professional plan',
    perks: '1,500 words per rewrite, 60,000 words a month and priority email support'
  }
};

function humanizerWording(object) {
  const plan = clean(object?.metadata?.plan).toLowerCase();
  const interval = clean(object?.metadata?.interval).toLowerCase();
  const entry = HUMANIZER_PLANS[plan] || {name: 'plan', perks: 'the words included in your plan'};
  return {
    plan: entry.name,
    perks: entry.perks,
    interval: interval === 'year' ? 'yearly' : 'monthly'
  };
}

function humanizerDescription(object) {
  const wording = humanizerWording(object);
  return 'AI Content Humanizer, ' + wording.plan + ', billed ' + wording.interval;
}

function customerIdOf(object) {
  const customer = object?.customer;
  return typeof customer === 'string' ? clean(customer) : clean(customer?.id);
}

// Newer Stripe API versions keep the period end on the subscription item, not
// on the subscription. Read both, as humanizer-webhook.js does, so the notice
// and the idempotency key carry the real end date.
function periodEndOf(object) {
  return object?.current_period_end || object?.items?.data?.[0]?.current_period_end || null;
}

function isHumanizerEvent(object) {
  const tags = [
    object?.metadata,
    object?.subscription_details?.metadata,
    object?.parent?.subscription_details?.metadata
  ];
  return tags.some(tag => clean(tag?.product) === 'humanizer');
}

function describe(event, {recipient = ''} = {}) {
  const object = event?.data?.object || {};
  const key = kind => 'stripe:' + clean(event.id) + ':' + kind;
  if (isHumanizerEvent(object)) {
    // A humanizer buyer gets two emails: a receipt when the plan starts and a
    // notice when they cancel. Renewals and plan changes stay quiet, so nobody
    // gets a second or a confusing email. A kind without copy in
    // supabase/functions/send-email/core.js is refused by the email function, so
    // a missing copy means no email, never a wrong one.
    const wording = humanizerWording(object);
    const shared = {
      plan: wording.plan,
      perks: wording.perks,
      interval: wording.interval,
      eventId: clean(event.id),
      source: 'stripe'
    };
    const supplied = clean(recipient).toLowerCase();
    const to = recipientOf(object) || (EMAIL.test(supplied) ? supplied : '');
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (object.payment_status !== 'paid') return {skip: 'payment_not_paid'};
      if (!to) return {skip: 'no_customer_email'};
      return {
        kind: 'humanizer_receipt',
        to,
        idempotencyKey: key('humanizer_receipt'),
        data: {
          ...shared,
          amount: object.amount_total,
          currency: object.currency,
          description: humanizerDescription(object),
          reference: clean(object.id)
        }
      };
    }
    if (event.type === 'customer.subscription.updated' && object.cancel_at_period_end === true) {
      // A subscription carries no address, only a customer id. The webhook asks
      // Stripe for the address, so the notice still reaches the buyer.
      if (!to) return {skip: 'no_customer_email', customer: customerIdOf(object)};
      const accessUntil = dateOnly(periodEndOf(object));
      return {
        kind: 'humanizer_canceled',
        to,
        idempotencyKey: key('humanizer_canceled:' + (accessUntil || 'period_end')),
        data: {
          ...shared,
          accessUntil
        }
      };
    }
    return {skip: 'humanizer_event'};
  }
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      if (object.payment_status !== 'paid') return {skip: 'payment_not_paid'};
      const to = recipientOf(object);
      if (!to) return {skip: 'no_customer_email'};
      return {
        kind: 'payment_succeeded',
        to,
        idempotencyKey: key('payment_succeeded'),
        data: {
          amount: object.amount_total,
          currency: object.currency,
          description: productLabel(object),
          reference: clean(object.id),
          eventId: clean(event.id),
          source: 'stripe'
        }
      };
    }
    case 'invoice.paid': {
      const to = recipientOf(object);
      if (!to) return {skip: 'no_customer_email'};
      const line = object.lines?.data?.[0]?.description;
      return {
        kind: 'payment_succeeded',
        to,
        idempotencyKey: key('payment_succeeded'),
        data: {
          amount: object.amount_paid,
          currency: object.currency,
          description: clean(line) || productLabel(object),
          reference: clean(object.number || object.id),
          eventId: clean(event.id),
          source: 'stripe'
        }
      };
    }
    case 'invoice.payment_failed': {
      const to = recipientOf(object);
      if (!to) return {skip: 'no_customer_email'};
      return {
        kind: 'payment_failed',
        to,
        idempotencyKey: key('payment_failed:attempt' + clean(object.attempt_count || '1')),
        data: {
          amount: object.amount_due,
          currency: object.currency,
          description: clean(object.lines?.data?.[0]?.description) || productLabel(object),
          nextAttempt: dateOnly(object.next_payment_attempt),
          eventId: clean(event.id),
          source: 'stripe'
        }
      };
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const status = clean(object.status);
      const active = status === 'active' || status === 'trialing';
      const to = recipientOf(object);
      if (!to) return {skip: 'no_customer_email'};
      if (event.type === 'customer.subscription.updated' && object.cancel_at_period_end === true) {
        return {
          kind: 'notification',
          to,
          idempotencyKey: key('subscription_cancel_scheduled:' + dateOnly(object.current_period_end)),
          subject: 'Your subscription will end on ' + (dateOnly(object.current_period_end) || 'the current period end'),
          data: {
            title: 'Your subscription will end soon',
            message: 'Your ' + (productLabel(object)) + ' subscription stays active until '
              + (dateOnly(object.current_period_end) || 'the end of the current period')
              + ' and will not renew. You can restart it any time from your account: https://aeogeosearch.com/account/',
            eventId: clean(event.id),
            source: 'stripe'
          }
        };
      }
      if (!active) return {skip: 'subscription_not_active'};
      return {
        kind: 'subscription_started',
        to,
        idempotencyKey: key('subscription_started'),
        data: {
          plan: productLabel(object),
          periodEnd: dateOnly(object.current_period_end),
          eventId: clean(event.id),
          source: 'stripe'
        }
      };
    }
    case 'customer.subscription.deleted': {
      const to = recipientOf(object);
      if (!to) return {skip: 'no_customer_email'};
      return {
        kind: 'subscription_canceled',
        to,
        idempotencyKey: key('subscription_canceled'),
        data: {
          plan: productLabel(object),
          periodEnd: dateOnly(object.current_period_end || object.ended_at),
          eventId: clean(event.id),
          source: 'stripe'
        }
      };
    }
    default:
      return {skip: 'event_without_customer_email'};
  }
}

function endpoint(env) {
  const url = clean(env.SUPABASE_URL).replace(/\/+$/, '');
  return url ? url + ENDPOINT_PATH : '';
}

async function sendCustomerEmail(payload, {env = process.env, fetchImpl = fetch} = {}) {
  const target = endpoint(env);
  const key = clean(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!target || !key) return {sent: false, reason: 'email_not_configured'};
  try {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + key
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (response.status === 200 || response.status === 202) {
      return {sent: true, duplicate: Boolean(body?.duplicate)};
    }
    return {sent: false, reason: 'email_http_' + response.status};
  } catch (error) {
    return {sent: false, reason: 'email_unreachable: ' + clean(error?.message).slice(0, 120)};
  }
}

/**
 * Send the customer email for one verified Stripe event.
 * @returns {Promise<{sent: boolean, kind?: string, duplicate?: boolean, reason?: string}>}
 */
async function notifyStripeEvent(event, deps = {}) {
  let plan;
  try {
    plan = describe(event);
  } catch {
    return {sent: false, reason: 'event_unreadable'};
  }
  // A subscription event knows the customer id but not the address. Ask Stripe
  // once, so a cancellation notice is not lost for want of an email field.
  if (plan?.skip === 'no_customer_email' && plan.customer && typeof deps.lookupCustomerEmail === 'function') {
    try {
      const recipient = await deps.lookupCustomerEmail(plan.customer);
      if (recipient) plan = describe(event, {recipient});
    } catch {
      // Keep the skip: a failed lookup must not fail the webhook.
    }
  }
  if (!plan || plan.skip) return {sent: false, reason: plan?.skip || 'event_without_customer_email'};
  const result = await sendCustomerEmail({
    kind: plan.kind,
    to: plan.to,
    idempotencyKey: plan.idempotencyKey,
    subject: plan.subject,
    data: plan.data
  }, deps);
  return {kind: plan.kind, ...result};
}

module.exports = {describe, endpoint, humanizerDescription, isHumanizerEvent, notifyStripeEvent, sendCustomerEmail, recipientOf};
