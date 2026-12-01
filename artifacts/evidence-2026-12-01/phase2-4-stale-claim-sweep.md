# Phase 2–4 stale-claim sweep — read-only, 2026-12-01T17:07:45Z

Scope: the Phase 2–4 body of the rollout checklist, for three claim families — Stripe test
prices, webhook endpoints, and test-project rows. Read-only throughout: no price, endpoint,
environment variable, migration or row was created, changed or deleted. Production was not
contacted.

## Provenance

- Stripe reads: `GET /v1/prices`, `GET /v1/prices/{id}`, `GET /v1/webhook_endpoints` with the
  test-mode key from `.env.test.local` (`sk_test_…`, 107 chars; value not printed).
- Netlify reads: `GET /api/v1/accounts/{acct}/env?site_id=55a3b7d0-…` — script
  [netlify-env-stripe-sweep.mjs](netlify-env-stripe-sweep.mjs), output
  [netlify-env-stripe-sweep.txt](netlify-env-stripe-sweep.txt). Secret-shaped values are shown
  by prefix and length only.
- Test-project reads: PostgREST with the test service-role key from `.env.test.local`
  (`wmdlsetqrxygleletygl`). Values below are the rows as served at 2026-12-01T17:07:45Z.

## Stripe test prices — all seven verified

Every claim in the Phase 2 table holds: the ID exists, is `livemode=false`, `active`, `usd`,
`billing_scheme=per_unit`, and the recurring ones are `usage_type=licensed` at the stated amount
and interval.

| Price | Amount | Interval | Flags |
|---|---|---|---|
| `price_1UhVq2BIJX5f6WmhYjNgDOQ7` | 4900 | month | recurring, licensed, per_unit, active, test |
| `price_1UhVq2BIJX5f6Wmhga3qWB97` | 47040 | year | recurring, licensed, per_unit, active, test |
| `price_1UhVq2BIJX5f6WmhtaBTWvHs` | 14900 | month | recurring, licensed, per_unit, active, test |
| `price_1UhVq2BIJX5f6Wmh960V7GK5` | 143040 | year | recurring, licensed, per_unit, active, test |
| `price_1UhVq3BIJX5f6WmhGbPgTPGU` | 49900 | month | recurring, licensed, per_unit, active, test |
| `price_1UhVq3BIJX5f6WmhG9vcBwvQ` | 479040 | year | recurring, licensed, per_unit, active, test |
| `price_1UhVq3BIJX5f6Wmhdsy5o026` | 4999 | one-time | `one_time`, per_unit, active, test |

The test-mode account also holds seven unrelated test prices — `AI Visibility Starter` 34900/month,
`AI Search Growth` 64900/month, `AI Search Authority` 99900/month, `GEO Audit Starter`
4900/month, `Save 20% by paying yearly` 47040/year, and two `myproduct` one-time prices at
1500 — none referenced by the site's environment.

## Webhook endpoints — both verified

| Endpoint | URL | Status | Events |
|---|---|---|---|
| `we_1UhW67BIJX5f6WmhqLHsLILM` | `https://aeogeosearch-test.netlify.app/.netlify/functions/stripe-webhook` | enabled, test | 9: `checkout.session.completed`, `checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` |
| `we_1UhW68BIJX5f6Wmh6nNHYNFG` | `https://aeogeosearch-test.netlify.app/.netlify/functions/content-decay-webhook` | enabled, test | 6: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` |

Event lists match the checklist exactly. Neither URL is on `aeogeosearch.com` or the production
Netlify host.

**Not provable read-only:** that `STRIPE_WEBHOOK_SECRET` is the signing secret of
`we_1UhW67…` and `STRIPE_WEBHOOK_SECRET_TEST` of `we_1UhW68…`. Both secrets exist in the site's
environment, but binding a secret to an endpoint requires a signed delivery, which is a write.

## Netlify environment — values match, secrets are stored as plain variables

All seven price IDs in the test site's environment are byte-identical to the test-mode price
objects above: six plan prices plus `STRIPE_CONTENT_DECAY_PRICE_ID_TEST=price_1UhVq3…dsy5o026`.
`PUBLIC_SITE_URL=https://aeogeosearch-test.netlify.app`, `TEST_DEPLOY=1`,
`CONTENT_DECAY_TEST_MODE=true`, `BILLING_TEST_ENABLED=true`, and
`MONITORING_ENABLED`/`APP_WORKSPACE_ENABLED` are `true` in all four contexts.

**Finding:** `STRIPE_SECRET_KEY`, `STRIPE_SECRET_KEY_TEST`, `STRIPE_WEBHOOK_SECRET` and
`STRIPE_WEBHOOK_SECRET_TEST` are all `is_secret=false` — stored as plain environment values on
the test site, readable through the API. Values were read only in this site's scope, so whether
the same values exist elsewhere was not checked. The checklist's variable table does not record
the hygiene gap — same defect class as the production `STRIPE_MONTHLY_TEST_SECRET_KEY` finding.

## Test-project rows — what the re-read settles

| Claim in the body | Re-read at 2026-12-01T17:07:45Z | Verdict |
|---|---|---|
| **7 scans**, latest `9c129e0c-18be-4a2d-8404-d6e697f7f12f` | `scans` has exactly **7** rows, all `done`; `9c129e0c…` is the newest (`created_at 2026-11-30T22:52:49Z`) | matches |
| 5 page-change items, all `completed`/`verified` | **5** rows with `issue_key like 'page_change:*'`, all `completed`/`verified`, same five ids | matches |
| `notification_prefs.monthly_summary=false` | one row, `false` | matches |
| "exactly one `geo_usage_periods` row … all four counters 0" (Phase 1b) | **2 rows**: `2026-11-01→2026-12-01` (`used_pages=4`) and `2026-11-30T17:05→2026-12-30` (`used_pages=12`, `scans_used=1`) | **stale** |
| subscription `plan=starter`, `status=active`, `billing_mode=test` | one row, `plan=starter`, `billing_mode=test`, but **`status=canceled`**, `customer_id=cus_Vj5W1ioVzTnrRs`, `subscription_id=sub_1Uhe41BIJX5f6WmhIKgBz0xA` | **stale**. Stripe shows this subscription canceled at `2026-11-30T23:40:37Z`, i.e. during the §4.5 run — after §4.5b's recorded restore to `sub_1UhYth…`, so the row changed again and the record does not say why |
| page-change rows are `scan_page_changes` events | no table named `scan_page_changes` is exposed to PostgREST (**404**); the 5 rows are `issues` rows with `issue_key='page_change:*'` | **the name is not checkable**; the count of 5 is right |
| scan `9c129e0c…` "wrote … 3 `scan_health` rows" | table totals: `scan_health` **16**, `scan_pages` **16**, `scan_decay` **13** | the "3" is a per-scan write count, not a table total; the write at the time is not re-provable |

Not re-provable read-only: historical per-scan write counts (`scan_pages`, `scan_decay`,
`geo_jobs`), the deployed dashboard chip payloads, and any row deleted after the run. Those stay
records, not re-verified facts.

## What this sweep corrects

Stripe prices, endpoint URLs, event lists and the environment's price IDs need no correction.
Corrected: the one-usage-period claim, the "subscription still active" state, the
`scan_page_changes` table name, the `scan_health` table total, and the secret-storage gap.
A first pass of this file said five unrelated prices and two `scan_health` rows; both were
wrong (seven, and 16 — the second came from a query capped at `limit=2`) and are corrected here. Historical, dated observations are
left as history and labelled as such where they could be misread as current.
