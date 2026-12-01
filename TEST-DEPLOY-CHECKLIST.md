# Separate test deployment — what to create

Production is untouched by the test-site steps below. The branch `fix/checkout-expired-mode-reconciliation`
carries the durable checkout fix (migration `database/24-checkout-expiry-reconciliation.sql`)
plus the test-project plumbing added in this branch.

> **Do not merge or deploy from this checklist.** These steps create an isolated test site.
> Production still has the rollout blockers recorded below, and merging PR #21 would publish
> production automatically.

## Production findings (rollout blockers)

These findings describe the current production state. This checklist does not change them.
Do not apply migration 24, merge PR #21, or deploy production until each item is resolved.

- [ ] **Migration 24 is missing in production.**
      `database/24-checkout-expiry-reconciliation.sql` has not been applied to the production
      database, so production does not have the checkout-expiry reconciliation behaviour.
- [ ] **There is no production backup or PITR.** No verified backup or point-in-time
      recovery exists for production. Establish and test a restore path before applying any
      migration or schema change.
- [ ] **The production billing flags are already true.** Do not assume checkout is gated
      closed by `BILLING_ENABLED`, `BILLING_REVIEW_COMPLETE` or `PLAN_LIMITS_APPROVED`.
      Review the live billing state before any release.
- [x] **The two required fixes are now ported onto the feature branch.** `4a84a93`
      (shared Stripe webhook skips competitor events its store cannot serve) and `1d90247`
      (complete decay issues from the open issue list, not the previous scan's rows) are now
      `257be37` and `b5d41a3` on `feat/content-decay-monitoring`. No push was made as part of
      this checklist update. The branch is not local-only: `origin/feat/content-decay-monitoring`
      is already at `b5d41a3`, so PR #21 includes both commits. `npm test` still has the
      Playwright host-library failure (705/706 passing), so the test run is not fully green
      until those host libraries are installed.
- [ ] **Merging PR #21 auto-deploys production.** Netlify auto publishing is enabled for the
      production site, so the merge itself is the production release. Complete every check
      before merging; there is no separate manual publish step to catch a bad merge.

## What the branch already handles

- Server database calls read `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`, and the website
  session check now reads `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`) instead of
  only the built-in public key.
- `npm run build:site` runs `scripts/apply-test-supabase-config.cjs` before the usual
  `ci:site` checks. With `TEST_DEPLOY=1` and the test project's public values it repoints
  the browser assets; without them it changes nothing, so the live build is identical.
- `npm run test:schema` writes `test-build/test-schema.sql`: migrations `01`–`24` in order,
  ready to paste into the test project once.

## 1. Supabase (new project)

- [ ] Create a **new** Supabase project (not the production one). Note its URL
      `https://<ref>.supabase.co`.
- [ ] Copy from Project Settings → API: the **service role** key (server only) and the
      **publishable/anon** key (public).
- [ ] Run `npm run test:schema`, open the test project's SQL editor and run
      `test-build/test-schema.sql` once. It ends with migration 24, so the reconciliation
      behaviour is present from the start.
- [ ] Authentication → Providers → Email: enable it, and turn **off** "Confirm email" or
      create the user pre-confirmed below.
- [ ] Create one test user (email + password). Use a fresh address: it lives only in the
      test project, so the production test account cannot be reused. Record it.
- [ ] Seed the exact case being fixed (expired open checkout row, no subscription, stale
      LIVE customer). Replace the email and Stripe customer id:

```sql
-- Run in the TEST project only. user_id is the primary key of
-- geo_checkout_sessions, so the ON CONFLICT target is backed by a unique constraint.
insert into public.geo_checkout_sessions (
  user_id, state, plan, interval, livemode, customer_id, expires_at
)
select id, 'open', 'professional', 'month', true, 'cus_test_stale_customer', now() - interval '1 day'
from auth.users where email = 'TEST_USER_EMAIL'
on conflict (user_id) do update
  set state = 'open', plan = 'professional', interval = 'month', livemode = true,
      customer_id = 'cus_test_stale_customer', expires_at = now() - interval '1 day',
      lock_id = null, lock_until = null;
```

`geo_checkout_sessions` is the table migration `database/04-checkout-locks.sql` creates
(there is no `geo_checkouts`). The insert matches zero rows if the email is not in
`auth.users`, so check that the user exists before moving on.

## 2. Stripe (test mode)

- [ ] In test mode, copy the secret key (`sk_test_…`).
- [ ] Create the six test prices with the lookup keys the code resolves:
      `aeogeo-starter-month`, `aeogeo-starter-year`, `aeogeo-professional-month`,
      `aeogeo-professional-year`, `aeogeo-agency-month`, `aeogeo-agency-year`.
      Their product names may be anything; the lookup keys must match.
- [ ] Add a webhook endpoint `https://<test-site>/.netlify/functions/stripe-webhook` with
      `checkout.session.completed`, `checkout.session.expired`,
      `customer.subscription.updated`, `customer.subscription.deleted`. Copy the signing
      secret.

## 3. Netlify (new site)

- [ ] Add a new site from the same repository, branch
      `fix/checkout-expired-mode-reconciliation`. Leave the build command from
      `netlify.toml` (`npm run build:site`) alone.
- [ ] Environment variables (Site configuration → Environment variables):

| Variable | Value |
| --- | --- |
| `TEST_DEPLOY` | `1` |
| `TEST_SUPABASE_URL` | test project URL |
| `TEST_SUPABASE_PUBLISHABLE_KEY` | test project publishable key |
| `TEST_SUPABASE_ANON_KEY` | test project anon key (if different) |
| `SUPABASE_URL` | test project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | test project service role key |
| `SUPABASE_PUBLISHABLE_KEY` | test project publishable key |
| `STRIPE_SECRET_KEY` | test-mode secret key |
| `STRIPE_WEBHOOK_SECRET` | test-mode webhook signing secret |
| `BILLING_TEST_ENABLED` | `true` |
| `BILLING_TEST_EMAILS` | the test user's email |
| `ENTITY_SIGNING_SECRET` | any random string, 32+ characters |
| `CONTENT_DECAY_SIGNING_SECRET` | any random string, 32+ characters |
| `PUBLIC_SITE_URL` | the test site URL |

- [ ] On the test site, do **not** set `LIVE_PAYMENTS_ENABLED`, `BILLING_ENABLED`,
      `BILLING_REVIEW_COMPLETE` or `PLAN_LIMITS_APPROVED` to `true`. Sandbox checkout requires
      them to stay closed there.
- [ ] `STRIPE_PRICE_*` variables are optional: checkout falls back to the lookup keys.

## 4. Verify on the test site

- [ ] Build log shows `apply-test-supabase-config: repointed …` and `ci:site` passes.
- [ ] The test site's browser assets reference the test project ref, not
      `ftwohoenimegsmtliqgz`.
- [ ] Sign in as the test user, then start a Starter checkout (sandbox mode is Starter
      only). Before the fix this returns "Test and live billing records must be reviewed…";
      with migration 24 it should proceed and clear the stale LIVE customer id.
- [ ] Confirm in the test project that the row switched to the test mode and the old
      `customer_id` was cleared, and that no `geo_subscriptions` row was created.

## Limitations

- `owner-billing-check`, `owner-monthly-test` and the `product-api` config flag still
  compare against the production Supabase project and production prices, so those
  owner-only diagnostics report configuration errors on the test site. They are not on the
  checkout path and were left unchanged.
- The AI Visibility Studio page keeps a separate anon-key literal; the build step rewrites
  it, but its serverless functions (`avss-*`) are production-only and not exercised here.
- The test-site steps do not deploy production. However, merging PR #21 into the production
  branch triggers Netlify auto publishing, so the merge is a production release. Do not merge
  as part of test setup.
