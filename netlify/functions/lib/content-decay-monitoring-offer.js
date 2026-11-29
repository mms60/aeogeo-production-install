'use strict';
// The last step of the Content Decay funnel: a paid $49 report is the entry
// point to recurring monitoring. Monitoring is not a separate product — it is
// the Starter plan's scheduled scan (2 a month at $49/month), which already runs
// the Content Decay rules and tracks the fixes.
//
// This module only turns two rows into the offer the report page renders. It
// never decides access: the report itself still goes through
// content_decay_access, and starting monitoring still goes through the same
// gated create-checkout that sells every plan.

const {PLANS} = require('./plans');

const PLAN_ID = 'starter';

function activeSubscription(subscription, now = new Date()) {
  if (!subscription?.subscription_id) return false;
  const paidThrough = Date.parse(subscription.paid_through || '');
  // A subscription row with no readable end date still blocks a second
  // checkout: create-checkout would refuse it too, and the browser must not
  // offer a start it cannot complete.
  if (!Number.isFinite(paidThrough)) return true;
  return paidThrough > now.getTime();
}

function monitoringOffer({purchase = null, subscription = null, now = new Date()} = {}) {
  const plan = PLANS[PLAN_ID];
  return {
    purchased: Boolean(purchase),
    eligible: Boolean(purchase),
    active: activeSubscription(subscription, now),
    plan: {
      id: PLAN_ID,
      name: plan.name,
      monthly: plan.monthly,
      monthlyPages: plan.monthlyPages,
      scansPerMonth: plan.scansPerMonth,
      domains: plan.domains
    },
    interval: 'month',
    manageUrl: '/account/',
    pricingUrl: '/pricing'
  };
}

module.exports = {
  PLAN_ID,
  activeSubscription,
  monitoringOffer
};
