# Website email system (Supabase Edge Functions + Resend)

This document lists what the email system does, what is already set up, what is
left, and the test results.

## 1. How it works

| Message | Trigger | Sent to |
| --- | --- | --- |
| Contact form message | Contact page → `send-email` function | `EMAIL_TO` (business inbox), reply-to the visitor |
| Welcome message | Login callback page → `send-email` | The customer |
| Payment received | Stripe webhook (verified) → `send-email` | The customer |
| Payment failed | Stripe webhook (verified) → `send-email` | The customer |
| Subscription started | Stripe webhook (verified) → `send-email` | The customer |
| Subscription ended | Stripe webhook (verified) → `send-email` | The customer |
| Subscription will end | Stripe webhook (verified) → `send-email` | The customer |
| Password reset, email confirmation | Supabase Auth SMTP to Resend | The customer |

The browser never holds the Resend key. Only the function holds it.

## 2. Files

New:

- `supabase/functions/send-email/index.ts` – function entry point (Deno).
- `supabase/functions/send-email/core.js` – all logic. Plain ESM, so the Node
  tests run the same code the function runs.
- `supabase/functions/send-email/bundle.ts` – generated single file that is
  uploaded to Supabase. Rebuild with `npm run email:bundle`.
- `database/34-email-system.sql` – `email_log` and `contact_submissions`.
- `netlify/functions/lib/email-events.js` – Stripe event to customer email.
- `site/assets/contact-form.js` – contact form client.
- `scripts/build-email-function.mjs` – bundle builder.
- `tests/email-system.test.cjs` – 19 unit tests.
- `tests/email-system-database.test.cjs` – 1 PostgreSQL test.

Changed:

- `netlify/functions/stripe-webhook.js` – calls the email bridge after the
  signature check.
- `site/contact.html` – subject field, status message, script tag.
- `site/assets/geo.js` – one welcome request after email validation.
- `tests/contact-form.test.cjs` – checks the script tag and the status region.
- `package.json` – new test files in `ci:site`, plus `email:bundle` scripts.
- `site/sitemap.xml` – contact lastmod.

## 3. What is already set up in production

- Database: `email_log` and `contact_submissions` exist, Row Level Security is
  on, and the browser roles have no privilege on either table.
- Function `send-email` is deployed, active, version 2, `verify_jwt` false so the
  public contact form can reach it. The code checks sign-in and server keys
  itself.
- Supabase secrets: `RESEND_API_KEY` (already there), `EMAIL_FROM`
  (`Client Services <clientservices@send.aeogeosearch.com>`), `EMAIL_TO`
  (`michellesilerschmidt@gmail.com`).
- Netlify already has `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` for the
  Stripe bridge. No new Netlify variable is needed.

## 4. What is left

1. Deploy the site on Netlify (commit and push, then a production build). Until
   then the live contact form still uses Netlify forms, and the Stripe bridge
   code is not live.
2. Check one welcome email with a real new sign-up, and one Stripe test payment.

## 5. Safety rules in the code

- **Signature first.** `stripe-webhook.js` verifies the Stripe signature before
  the email bridge runs.
- **No duplicate email.** Every message has an idempotency key, and `email_log`
  has a unique index on it. A Stripe retry or a double click finds the old row
  and sends nothing.
- **No lost message.** A failed row goes back to `failed` and can be claimed
  again.
- **Server-only kinds.** `payment_*`, `subscription_*` and `notification` need a
  key that can read the private email tables. A browser key gets 401.
- **Welcome needs a real account.** The function checks the sign-in token with
  Supabase Auth and requires a confirmed email.
- **Spam protection.** Hidden honeypot field, minimum fill time, 5 messages per
  10 minutes and 20 per day for one connection; the same message twice inside 15
  minutes is dropped.
- **Rate limit data is hashed.** The visitor IP address is stored only as a
  sha256 hash with a server salt.
- **No lost contact message.** If the function is missing (404) or not
  configured (503), `contact-form.js` hands the form back to Netlify, which
  keeps the old behaviour.

## 6. Test results (after deploy)

Run: `node --test tests/email-system.test.cjs tests/email-system-database.test.cjs`
20 tests pass, 0 fail. `npm run ci:site` exits 0.

Live calls against the deployed function:

| Test | Result |
| --- | --- |
| Contact form, allowed origin | 202, Resend delivered to the business inbox |
| Reply-to on the contact email | The visitor address |
| Same message again | 200 `duplicate: true`, no second email |
| Honeypot filled | 200 ignored, no email |
| Bad email address | 400 with a clear message |
| Foreign origin | 403 |
| Browser preflight | 204 with the live-site origin only |
| Payment email from a server key | 202, Resend delivered `Payment received — $49.00` |
| Same payment event again | 200 `duplicate: true`, one row in `email_log` |
| Payment email from a browser key | 401 |
| `email_log` rows | kind, status `sent`, provider id, reply-to stored |
| `contact_submissions` rows | stored with hashed IP and a link to the log row |

Not tested from here: the welcome email with a real sign-up, and a live Stripe
test payment through the Netlify webhook. Both need step 4.1.
