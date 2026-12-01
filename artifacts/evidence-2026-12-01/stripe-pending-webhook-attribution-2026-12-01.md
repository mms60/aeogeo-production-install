# Pending test-mode webhook events — per-event attribution (2026-12-01)

Read-only investigation. Sources: Stripe test-mode `GET /v1/events`, `GET /v1/webhook_endpoints`,
test Supabase `wmdlsetqrxygleletygl` rows in `geo_stripe_events` and
`content_decay_webhook_events`, and Netlify function logs for the test site
`55a3b7d0-59de-4dc8-9ec2-724310e94d6e`.

**Nothing was replayed. No Stripe endpoint, event or secret was changed.**

## Current endpoints

Both are test-origin, `livemode=false`, enabled. Created `2026-11-30T15:02:31Z` and
`2026-11-30T15:02:32Z` (snapshot: `stripe-test-webhooks-2026-12-01.json`).

| Endpoint | Function | Events subscribed |
|---|---|---|
| `we_1UhW67BIJX5f6WmhqLHsLILM` | `.netlify/functions/stripe-webhook` | 9 |
| `we_1UhW68BIJX5f6Wmh6nNHYNFG` | `.netlify/functions/content-decay-webhook` | 6 |

Aggregate at `2026-12-01T03:25:26Z`: 5 events with non-zero
`pending_webhooks`, 6 outstanding deliveries in total.

## Per-event attribution

`pending_webhooks` is Stripe's event-level outstanding-delivery counter. It is not
an endpoint-level delivery list, and it is not reset when an endpoint is disabled
or deleted. Attribution therefore comes from event creation time versus endpoint
creation time, plus the processed-event ledgers.

| Event | Type | Created (UTC) | `pending_webhooks` | Attribution |
|---|---|---|---|---|
| `evt_1UhXyQBIJX5f6Wmhix7CtQ9b` | `checkout.session.completed` | 2026-11-30T17:02:42Z | 1 | **Confirmed current shared-endpoint failure.** Row present in `content_decay_webhook_events`, processed `17:02:44Z`; the Content Decay endpoint succeeded. The shared `stripe-webhook` failed it: `Database request failed 404 geo_competitor_checkouts` / `PGRST205`, then `Stripe webhook reconciliation failed evt_1UhXyQ… 503` at `17:02:43Z`. Cause: the handler calls competitor intelligence before billing sync, and the test project lacks the `geo_competitor_*` tables. **No delivery attempt since `2026-11-30T17:02:43Z`;** `pending_webhooks` re-read as **1** on 2026-12-01 — the failure is not currently reproducing. |
| `evt_1UhWHBBIJX5f6WmhtEcBQEeq` | `invoice.paid` | 2026-11-30T15:13:56Z | 2 | **Already processed; stale history.** Row present in `geo_stripe_events`, processed `15:14:00Z`; the shared `stripe-webhook` succeeded. The 2 outstanding deliveries belong to the two endpoints since removed (the production-URL endpoints disabled, then deleted, on 2026-11-30). No live failure. |
| `evt_1UhUN8BIJX5f6WmhRD1KcoSX` | `customer.subscription.deleted` | 2026-11-30T13:11:58Z | 1 | **Historical to a removed endpoint.** No ledger row. Created 13:11Z, before the current endpoints existed (15:02Z), so it cannot be a delivery to `we_1UhW67…` or `we_1UhW68…`. |
| `evt_1UhBuVBIJX5f6WmhpTmGDEhU` | `invoice.paid` | 2026-11-29T17:29:10Z | 1 | **Historical to a removed endpoint.** No ledger row; one day before the current endpoints were created. |
| `evt_1UhAyDBIJX5f6WmhOVdcFoat` | `customer.subscription.updated` | 2026-11-29T16:28:56Z | 1 | **Historical to a removed endpoint.** No ledger row; predates the current endpoints. |

## Current state of `evt_1UhXyQ` (re-read 2026-12-01)

Read-only `GET /v1/events/evt_1UhXyQBIJX5f6Wmhix7CtQ9b`: `type=checkout.session.completed`,
`created=1796058162` (`2026-11-30T17:02:42Z`), `livemode=false`, `pending_webhooks=1`.

- **No retry since `17:02:43Z` on 2026-11-30.** The single outstanding delivery is the
  failed attempt recorded in the logs; no later attempt appears, so the handler has not
  been exercised for this event type since.
- **Not currently reproducing.** The 503 is a record of one attempt against a build that
  predated the guard, not an ongoing loop or a live failure of the current code.
- **The guard is uncommitted.** `configurationFailure` / `product()` exists only as a
  working-tree change to `netlify/functions/stripe-webhook.js` (+38/−8) with an untracked
  test; `cecf49a` contains 0 occurrences and no commit adds it. Separately, the deployed
  build `1d90247` carries the `upstreamStatus` decline (`db.js` 1 occurrence) that
  `cecf49a` lacks (0), and `1d90247` is not an ancestor of `cecf49a`.

## Retry window for `evt_1UhXyQ`

Stripe retries an undelivered event for **up to three days** after creation. `evt_1UhXyQ` was
created `2026-11-30T17:02:42Z` and its first (and so far only) attempt failed at
`2026-11-30T17:02:43Z`, so the automatic-retry path stays open only until
**≈2026-12-03T17:02:42Z** — three days from creation.

- **Before that moment:** a build that answers 200 for `checkout.session.completed` clears
  `pending_webhooks` to 0 with no resend. That requires the guard to be committed and
  deployed first; the guard is **not** in `cecf49a`, so waiting alone cannot succeed on the
  current reviewed head.
- **After that moment:** option 1 (observe the automatic retry) no longer exists. The
  remaining paths are shipping the guard and then an explicitly approved single-event
  resend, or applying the `geo_competitor_*` migrations so the handler succeeds outright.
- This makes the decision time-bound rather than open-ended: either the guard ships before
  `2026-12-03T17:02Z`, or the event is handled deliberately (approved resend) instead of by
  an automatic retry that will never come.

**Date correction, 2026-12-01T15:29Z.** The per-event table was re-read against
`GET /v1/events/{id}`. Three rows previously showed a `2026-12-01` creation date; every one
of them was created `2026-11-30` (`evt_1UhXyQ` `17:02:42Z` = `created=1796058162`,
`evt_1UhWHB` `15:13:56Z` = `1796051636`, `evt_1UhUN8` `13:11:58Z` = `1796044318`). Corrected in the table above; the 2026-11-29 rows
were already right.

## Conclusions

1. **Only `evt_1UhXyQ` is a confirmed failure of a current endpoint** — the shared
   `stripe-webhook` on the test origin, on the `geo_competitor_checkouts` lookup. It has
   not been retried since `17:02:43Z` on 2026-11-30 and is **not currently reproducing**.
2. **`evt_1UhWHB` was processed successfully**; its counter is residual history
   from endpoints that no longer exist.
3. **The remaining three counters are historical**, tied to removed endpoints and
   predating the current pair. They are not evidence of a live handler failure.
4. **The guard is not in the reviewed head.** `configurationFailure` / `product()` is an
   **uncommitted** working-tree change to `netlify/functions/stripe-webhook.js` (+38/−8),
   with an untracked `tests/stripe-webhook-config-skip.test.cjs`; `cecf49a` has 0
   occurrences and `git log -S` finds no commit. The `Competitor Intelligence webhook
   declined … backend_database` lines come from the deployed build `1d90247`, which carries
   the separate `upstreamStatus` decline (`db.js` 1 occurrence) that `cecf49a` also lacks
   (0), and `1d90247` is not an ancestor of `cecf49a`. So the narrower failure mode is a
   property of the deployed test build, **not** of the reviewed head.
5. No replay was performed, so no counter was driven to 0 by this investigation.

## Limits

- Netlify's historical log API returned only the latest 100 `stripe-webhook`
  entries; the 2026-11-29 logs are outside retention.
- Stripe exposes `pending_webhooks` per event, not the per-endpoint delivery
  targets, so the removed-endpoint attribution rests on creation times and
  ledgers rather than a delivery list.
- Stripe also exposes no per-attempt retry history through the API: "no retry since
  `17:02:43Z` on 2026-11-30" rests on the absent later log entries and the still-1
  counter, not on a retrieved attempt list.
