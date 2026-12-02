# AEOGEO platform build status

**Last updated: 2 December 2026**, against the deployed site commit `c4f1d45`, whose
single-Organization schema change and corrected pricing copy are live. Live deployment, environment and database
state was read directly from Netlify, Supabase and Stripe test mode on 2 December;
§1.1 records the method and what it cannot prove.
This supersedes the 28 October 2026 draft, which still described the workspace, monitoring and
Search Console work as unbuilt; older text is in git history, not silently deleted.

**Status in one line:** the website workspace, Action Center, recurring monitoring, monthly
summaries, Search Console/GA4 code and Stripe-bound entitlements are built and **deployed to
production** from site commit `c4f1d45`, where the workspace and monitoring run with every billing gate
open. Actual AI answer/citation monitoring and the agency layer are not built, and Search
Console/GA4 cannot connect because two OAuth variables are missing.

## 1. Where things stand

| Environment | State | Evidence / limits |
|---|---|---|
| Repository (this project) | Built and tested: `npm test` = 835 tests, 834 pass, 0 fail, 1 pre-existing skip. Schema, nav, sitemap, Bing, meta and function-copy gates pass. | Run 2 December 2026; see §6 |
| Test site `aeogeosearch-test` | Older build: published deploy `6b0f0f04bef1cd58218b7f25` (2026-12-01T18:18:04Z, no commit ref, 46 functions). Workspace and monitoring flags on, sandbox billing only. Test database `wmdlsetqrxygleletygl` has migrations 22, 23, 25, 26, 27 and 31; 28, 29 and 30 are absent, and `search-performance` is not deployed (`/app/websites/` 404s). | Netlify API + PostgREST, read 2 December; §1.1 |
| Production `aeogeosearch.com` | Live from site commit `c4f1d45` (deploy `6b109ac9b0d7c1657f799e5d`, 2026-12-02T22:26:13Z, 50 functions, auto-published by `main`). Workspace, monitoring, Search refresh and all billing gates are `true`. Database `ftwohoenimegsmtliqgz` has migrations 19, 22, 23, 25, 26, 27, 28, 30 and 31; 32 is absent, and 24/29 could not be verified read-only. | Netlify API + PostgREST, read 2 December; §1.1 |

The test site was demonstrated with seven completed scans, five page-change issues moved to
`completed`/`verified`, one stored monthly summary whose delivery was skipped (the test user's
monthly-summary preference is off), signed-out `workspace-api` returning 401 `sign_in_required`,
and the scheduled endpoints returning 403 to unauthenticated calls.

### 1.1 How the live state was verified

Read-only for production throughout: no deploy, Stripe change or production database write was
made, and no secret value was printed. The only database write was migration 31 on the test
project on 2 December, recorded in §6. Sources:

- **Netlify API** (`/sites`, `/sites/{id}/deploys`, account env for both sites): published deploy,
  commit, publish time, function count, and flag/variable values for non-secret configuration.
- **Supabase PostgREST**: the production project through its publishable key, where a table that
  exists but is not granted answers 401 `42501` and a table that does not exist answers 404
  `PGRST205` (which distinguishes present from absent objects); the test project through its
  stored service-role key.
- **Stripe test mode**: active prices and webhook endpoints.
- **Public HTTP**: homepage, `/app/*` routes, signed-out function responses, and each site's
  JSON-LD.

Not provable this way: production column-level details (24 is a function replacement and 29 a
constraint), RLS enforcement as a non-superuser, live-mode Stripe objects, cron expressions, or
any signed-in UI flow. Those remain open verification items.

## 2. What is built

### 2.1 Website workspace (Phase 1)

- `/app/dashboard/` is the signed-in landing view: website cards with latest score, open and
  high-priority counts, completed improvements, content-freshness, technical-health and
  page-change chips, a cross-site "Fix these first" queue, recent activity, add-website and
  monitoring-cadence forms, and the "what changed / improved / still open / what's next" headline
  the brief asked for.
- `/app/websites/:id`, `/app/websites/:id/issues/:issueId`, `/app/websites/:id/history` and
  `/app/settings/billing` are client routes over the same private shell
  (`site/app/dashboard/index.html`, `site/assets/workspace.js`, `site/assets/workspace.css`).
- Existing audits are imported into the workspace automatically and by
  `scripts/backfill-workspace.cjs` (tagged `source='import'`, migration 29); the dashboard also
  links each saved report back to `/geo-audit/run/?report=…`.
- The workspace is behind `APP_WORKSPACE_ENABLED`. When the flag is off, or the schema is
  missing, customers see an explicit gate instead of a broken page.

### 2.2 Action Center and verification (Phase 2)

- Issue records carry title, affected page, severity, evidence, explanation, recommended
  correction, recommended existing tool, status, discovery/completion dates and verification
  state (migration 19).
- All six statuses are implemented with validated transitions:
  `new → in_progress → completed → needs_rechecking → resolved → reopened`
  (`netlify/functions/lib/workspace.js`, mirrored in the UI). `resolved` is only offered after a
  verification pass.
- Every recommendation deep-links to the tool that owns the fix (Robots Text Generator, AI
  Visibility & Schema Studio, Content Decay, GEO Audit, GEO Content Checker). The workspace does
  not reimplement audit or content-tool functionality.
- A customer can paste revised content or a URL and have it compared with the evidence that
  produced the issue (`website_revisions`, migration 28); comparison summaries are stored
  server-side.
- Verification runs (`verification_runs`, migration 20, `verify-issue-background.js`) re-crawl the
  page, set `verified`/`failed`, and reopen the item when the problem is still present. There is
  no write-back to customer websites.

### 2.3 Recurring monitoring (Phase 3)

- `schedule-monitor` (hourly) queues due scans inside the plan's scan allowance and respects the
  customer's `auto` / `weekly` / `monthly` cadence ceiling (migration 28); a preference can slow
  monitoring down but never exceed the allowance.
- `run-scan-background` / `lib/scan-runner.js` claim one queued scan, crawl up to the page
  allowance, write per-fingerprint `scan_results`, diff against the previous scan into
  `scan_comparisons`, reopen recurring issues and log activity. `job_lock_key` prevents duplicate
  background jobs.
- Detection covers: page changes (`scan_pages` content hashes, migration 26), content decay
  (migration 25), technical health (migration 27), schema types/properties and required-property
  gaps, business-identity facts (name, phone, email, address), robots.txt and site-structure
  fingerprints, and improvement progress from issue state (migration 28).
- `monthly-summaries` (daily) stores one summary per website per month answering what changed,
  what was found, what was fixed, what got worse and what to do next, then delivers it through
  the existing owner-notice path for opted-in users. Delivery is retried; a month already sent is
  skipped.

### 2.4 Google Search Console and GA4 (Priority 4)

- OAuth start/callback (`netlify/functions/google-oauth-callback.js`), connection and property
  selection, per-website storage (migration 30), and a daily refresh
  (`search-performance-refresh`, gated by `SEARCH_REFRESH_ENABLED`).
- Refresh tokens are sealed with AES-256-GCM; the browser never sees them. The workspace shows
  pages losing/gaining clicks and impressions (Search Console) or sessions (GA4), with the
  comparison window and a disclaimer that a fix is not proof of causation.
- Dormant in practice. Production has `SEARCH_REFRESH_ENABLED=true`, `SEARCH_TOKEN_SECRET`,
  `GOOGLE_OAUTH_STATE_SECRET` and the migration-30 tables, but **`GOOGLE_OAUTH_CLIENT_ID` and
  `GOOGLE_OAUTH_CLIENT_SECRET` are absent**, so the connector reports "not configured" and no
  Google account has been connected. The test site has none of those variables and does not deploy
  the function. Code-complete, unexercised in a connected environment.

### 2.5 Entitlements and billing (Phase 4)

- `geo_plan_catalog` is the runtime source of truth; `netlify/functions/lib/plans.js` mirrors it
  and `tests/database.test.cjs` fails if the two drift. `geo_reserve_job` reads `per_audit`,
  `monthly_pages`, `domains` and `approved`; migration 18 applies the approved allowances and 21
  approves the rows.
- `entitlements` and `usage_counters` compatibility views (migration 28) read the existing
  subscription and usage tables rather than renaming them.
- Stripe is the billing source of truth: signed webhook with replay protection
  (`geo_stripe_events` mirrored into `processed_events`), price-ID/lookup-key resolution, and
  server-side domain, page and scan enforcement. Overage is disabled; limits block new runs.
- Checkout gating is configuration, and in production it is **open**: `BILLING_ENABLED`,
  `BILLING_REVIEW_COMPLETE`, `PLAN_LIMITS_APPROVED`, `ADVANCED_PLANS_READY` and
  `LIVE_PAYMENTS_ENABLED` are all `true`, with live price IDs configured. The test site keeps
  them closed and allows Starter sandbox checkout only, restricted to an allowlisted email. The
  gates therefore protect the test environment, not production; the unresolved refund/dispute
  policy is a live-product risk, not a blocked switch.

### 2.6 Security and reliability (Phase 5)

- Browser roles have no table privileges; every read and write goes through a Netlify function
  that authenticates the account and scopes by owner through the service role. Signed-out
  workspace calls return 401; foreign websites return 404, verified with a second account.
- SSRF-hardened crawler: http/https only, private/reserved address rejection, re-validation on
  every redirect hop, redirect/time/size caps, robots rules, no client-supplied crawler options.
- Webhook signature verification, event idempotency, durable audit rate limits (migration 11),
  scan reservations and refunds, stale-job recovery (migration 17), checkout-expiry
  reconciliation (migration 24), and `scripts/secret-audit.cjs` for key hygiene.

## 3. Approved plans and allowances

| Plan | Monthly | Annual, paid once | Domains | Pages/audit | Pages/month | Monitoring scans/month |
|---|---:|---:|---:|---:|---:|---:|
| Free (verified account) | $0 | — | 1 | 25 | 25, once | 0 |
| Starter | $49 | $470.40 | 1 | 25 | 300 | 2 |
| Professional | $149 | $1,430.40 | 3 | 25 | 1,500 | 6 |
| Agency | $499 | $4,790.40 | 10 | 25 | 5,000 | 20 |

USD; annual saves 20%. History retention is at least 24 months on paid plans. Unused paid
allocation expires each month. Single domains over 5,000 pages need custom scoping.

## 4. Not built, or built but not finished

1. **AI visibility monitoring** (document Priority 5). No customer-defined AI queries, no
   brand/citation capture by platform and model, no historical answer tracking. Migration 28
   states this explicitly; the existing AI Visibility Snapshot is a self-reported checklist and
   the `ai-visibility-starter` monthly service is a managed service, not monitoring.
2. **Agency expansion** (document Phase 5). No client sub-accounts, team roles or invitations,
   white-label exports, portfolio dashboard, client task assignment or agency usage controls.
   There is no agency-specific code in the workspace, API or schema.
3. **Migration status differs by environment.** Production has the objects from 19, 22, 23, 25,
   26, 27, 28, 30 and 31; 32 is absent. The test project has 22, 23, 25, 26, 27 and 31, so 28, 29
   and 30 are absent there (no revisions, cadence, `processed_events`, entitlement views or
   Search Console tables; the dashboard degrades to "not scanned"). Migration 31 was applied to
   the test project on 2026-12-02 and its four tables, four functions, RLS and grants were verified;
   on production its four tables were verified read-only and its functions were not independently
   checked. Migration 24
   (function replacement) and 29 (constraint) are not verifiable through
   PostgREST and need a SQL check.
4. **Search Console/GA4 are unconfigured.** Schema (30), the refresh flag and the token/state
   secrets exist in production, but `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` do
   not, so no Google account can be connected and no reading has been taken. Add the two client
   variables to exercise it.
5. **Billing is open in production, with policy gaps.** The gates are all `true`, so real
   subscriptions can be started (subject to the service-role-only catalog approval rows, which
   were not readable with the public key; a completed purchase was not exercised).
   Refund/dispute revocation and reconciliation, dunning and grace
   policy, invoice proration/downgrade scenarios, portal configuration and the customer-support
   procedure are still unresolved. Test mode verifies the six plan prices and two webhook
   endpoints; live-mode Stripe objects were not queried (no live key here).
6. **Production is not blocked the way the old checklist says.** `TEST-DEPLOY-CHECKLIST.md` still
   reads "production untouched, migration 24 missing, flags already true": the code is now live at
   HEAD, so that checklist is a historical record, not current state. Remaining production items
   are the migration-24/29 SQL check, the untested backup/PITR claim, the refund/dispute policy,
   a signed-in production smoke test, and the confirmed fact that every `main` merge
   auto-publishes (three deploys landed today: `9faa4d9`, `f16d5ce`, `22c5246`).
7. **Verification gaps recorded, not closed.** No signed-in UI run has exercised dashboard,
   Action Center, paid PDF download or the keep-current offer; the seven-scan redeploy could not
   verify the page-change count via PostgREST; cron expressions are inferred from the deploy plus
   403s, not read; large scans at the paid page allowance have not been load-tested (a three-page
   live crawl is the largest real run).
8. **Tier-specific feature gating** is still a product decision; simulator/templates/saved-report
   comparison ship with the report and must not be marketed as enforced paid-tier access yet.
9. **The new product pages are `noindex`.** Publication, canonical and robots review is required
   at launch, and privacy/accessibility/terms review for the subscription is outstanding.

## 5. Test-site deployment and its limits

- Site `aeogeosearch-test` (`55a3b7d0-59de-4dc8-9ec2-724310e94d6e`), test Supabase project
  `wmdlsetqrxygleletygl`, test-mode Stripe only.
- Published deploy `6b0f0f04bef1cd58218b7f25` (2026-12-01T18:18:04Z, no `commit_ref`, 46
  functions), replacing `6b0efd49bb45adb7c65a8a1d` (`0232ac2`) and the verified drill
  `6b0dcbd7b70be473744b8321` (`1d90247`). It serves older code than production: the
  `search-performance` function returns 404 (not deployed), `/app/websites/` 404s, and the
  homepage JSON-LD is the pre-LocalBusiness single-node shape.
- Flags observed: `APP_WORKSPACE_ENABLED=true`, `MONITORING_ENABLED=true`, `TEST_DEPLOY=1`,
  `BILLING_TEST_ENABLED=true`, `CONTENT_DECAY_TEST_MODE=true`; `BILLING_ENABLED`,
  `BILLING_REVIEW_COMPLETE`, `PLAN_LIMITS_APPROVED`, `ADVANCED_PLANS_READY`,
  `LIVE_PAYMENTS_ENABLED` and `SEARCH_REFRESH_ENABLED` are absent, and there are no Google OAuth
  or AI-provider keys.
- Database: migrations 22, 23, 25, 26, 27 and 31 applied; 28, 29 and 30 absent. One website row
  ("Rollout fixture site"), existing issues/scans and one monthly summary; the plan catalog is
  approved for Starter, Professional and Agency.
- Observed: homepage 200, signed-out workspace 401, `schedule-monitor` 403, 46 functions.
- **Known hygiene gap:** on the test site the four Stripe variables (`STRIPE_SECRET_KEY`,
  `STRIPE_SECRET_KEY_TEST`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET_TEST`) and
  `SUPABASE_SERVICE_ROLE_KEY` are stored as plain environment values (`is_secret=false`), readable
  through the Netlify API. Production stores those as secrets; its plain
  `STRIPE_MONTHLY_TEST_SECRET_KEY` remains the same defect class.

## 6. Validation performed on 2 December 2026

- `npm ci` then `npm test`: **835 tests, 834 pass, 0 fail, 1 skipped** (the skip is pre-existing).
  Coverage includes the workspace API and ownership scoping, issue lifecycle and verification,
  the approved plan catalog matching `plans.js`, migration 28–31 application in PGlite, monitoring
  scheduling inside the allowance, scan diffing and reopening, monthly summaries, Search Console
  refresh scheduling, page-change and technical-health monitoring, and the generated structured
  data on every public page.
- Repository gates: `node scripts/build-schema.mjs --check` (47 pages), plus `nav:check`,
  `sitemap:check`, `bing:check`, `meta:check` and `copies:check` all pass.
- Structured data now emits one brand node per page, typed `ProfessionalService` and carrying the
  business address, `geo` and `priceRange` itself; no page emits `LocalBusiness`. Six pages reference
  the same `#organization` `@id` from `publisher`/`seller`/`provider` as `@id`-only references,
  not second nodes.
- **Live state read on 2 December (read-only, §1.1):** production published site commit `c4f1d45`
  through deploy `6b109ac9b0d7c1657f799e5d` (2026-12-02T22:26:13Z) with 50 functions and all
  billing/workspace flags true; its database has migrations through 31. The homepage, `/pricing`
  and `/geo-audit/` each emit one `ProfessionalService` brand node and no `LocalBusiness`; the six
  pages that used to embed a second Organization now use `@id`-only references. The test site still serves
  the 2026-12-01 build `6b0f0f04`; its database has migrations 22, 23, 25, 26, 27 and 31, with 28–30
  absent. Stripe test mode has the six correct plan prices and both webhook endpoints.
- **Not run here:** Playwright browser checks, Netlify builds, authenticated signed-in UI flows,
  live-mode Stripe objects, cron-expression inspection, and any production write. Migration 31 was
  applied to the test project through the Supabase connection on 2 December and verified by catalog
  query and PostgREST; no production schema was changed. PGlite validates PostgreSQL SQL and
  function behaviour in a single-user process; it is not a substitute for multi-session Postgres
  locking or Supabase's full runtime. The local suite ran on Node 24.22.1; the project requires
  >= 22.13 and `netlify.toml` pins the deploy runtime to Node 22.

## 7. What the score means

The GEO Audit is AEOGEO's internal 22-check framework (Content, AI readiness, Technical, Trust,
weighted 35/30/15/20), not a certified standard, an actual AI ranking or a validated predictor of
citation lift. Unavailable checks are excluded rather than scored. Structured-data checks verify
parsing and declarations, not truth. External links are counted, not vetted. Robots permission is
not proof of indexing. No JavaScript rendering and no actual assistant citations are collected.
The simulator and templates are illustrative and contain placeholders requiring factual review.

## 8. Source organization

- `site/` — existing marketing site plus product, account, auth and workspace UI.
- `netlify/functions/` — customer endpoints, crawler, scanning, monitoring, billing and Search
  Console functions; `lib/` holds the shared logic.
- `database/` — additive migrations 01–31; the test project is at 27 plus 31 and production at 31.
- `scripts/` — schema/nav/sitemap generators, backfill, secret audit, deploy and load checks.
- `tests/` — 835 automated tests plus browser, smoke and runbook scripts.
- `artifacts/evidence-2026-12-01/` and `artifacts/current-head-redeploy-2026-12-01/` — recorded
  test-site state, rollback drill and migration verification.
- `TEST-DEPLOY-CHECKLIST.md`, `WORKSPACE-SMOKE-RUNBOOK.md`, `AUTH-UI-CHECKS-RUNBOOK.md`,
  `RESTORE-28-29-AND-31-REHEARSAL-RUNBOOK.md`, `ROLLBACK.md` — the open verification and release
  procedures referenced above.

## 9. Document history

- 28 October 2026 — first review build; workspace, monitoring and integrations listed as not
  built.
- 2 December 2026 — rewritten against HEAD `22c5246`: workspace/Action Center, monitoring,
  monthly summaries, Search Console/GA4 and entitlements described as built; AI visibility and
  agency work recorded as missing; test count refreshed after the structured-data fix.
- 2 December 2026 (later) — corrected after reading live state. The earlier line "production does
  not carry this work" was an assumption, not a check. Production is deployed at HEAD with the
  workspace and monitoring on and every billing gate true; production has migrations through 31;
  the test site served an older 46-function build and its database then lacked 28–31; Search
  Console is unconfigured for lack of the OAuth client id/secret.
- 2 December 2026 (final) — refreshed to production HEAD `f7bbaa0` (deploy
  `6b107a3592073ac5d07602be`), whose homepage, `/pricing` and `/geo-audit/` emit one
  `ProfessionalService` brand node and no `LocalBusiness`. Recorded migration 31 applied and
  verified on the test project (tables, functions, RLS and grants), whose database now has 22–27
  and 31 with 28–30 absent.
- 2 December 2026 (promotion) — verified production deploy `6b109ac9b0d7c1657f799e5d` from site
  commit `c4f1d45`: pricing, tools and GEO copy match the corrected catalog, the six pages use
  `@id`-only organization references, and no checked page shows `$19.99`.
