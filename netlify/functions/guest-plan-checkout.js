'use strict';
// Guest purchase for the audit plans. No website sign-in is needed.
const {configuredGuestPlanCheckout} = require('./lib/guest-plan-checkout');
exports.handler = event => configuredGuestPlanCheckout().handler(event);
