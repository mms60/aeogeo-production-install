# Authenticated UI checks runbook — Action Center, paid PDF, Keep-current

Prepared: 2026-12-01. **Status: prepared, not executed.** No live action has been run for this document.

Companion to `WORKSPACE-SMOKE-RUNBOOK.md` (which covers sign-in, dashboard, issue detail and the reversible status mutation). This runbook covers the three checks the rollout checklist still has open:

- **A — Action Center rendered items:** the added/updated/removed page-change items actually render, open, and point at the right tool and page.
- **B — paid report PDF:** the $49 Content Decay report downloads as a valid PDF, capped at 10 pages.
- **C — Keep-current:** the report's "Keep this report current every month" offer opens the gated Starter checkout.

Target: `aeogeosearch-test` (`55a3b7d0-59de-4dc8-9ec2-724310e94d6e`), test project `wmdlsetqrxygleletygl`, test-mode Stripe. Never production, never the owner's live account, never a customer.

## 0. Non-destructive contract

Reads only, on every path: page loads, DOM text, screenshots, downloads, and read-only Stripe `GET`s.

Writes are limited to four, each gated and recorded:

| Write | Why | Gate |
| --- | --- | --- |
| Test-mode `POST /.netlify/functions/create-checkout` (one call) | Check C must observe a real checkout response | Written approval for the check window; test mode only |
| `POST /v1/checkout/sessions/{cs_test_…}/expire` | Leave no open test session behind | Test key; the session id comes from the response |
| `update public.geo_subscriptions` on the test project | Check C needs an expired/canceled state to show the button | Test project only; before/after rows recorded |
| Restore of that same row | Return the fixture to its pre-check state | Immediate, verified in the same window |

Explicitly **not** in scope: running an audit, starting a verification scan, changing any issue status, saving a monitoring cadence, importing audits, or touching any live Stripe object or production flag.

## 1. Preconditions (all must hold before step 2)

1. **Deploy identified.** Record the test site's published deploy id and commit. It should be the current review head (`cecf49a`) once the redeploy is approved; if it is still `6b0dcbd7` (`1d90247`), every capture below is labelled with that commit and counts as partial evidence only.
2. **Flags** on the test site: `APP_WORKSPACE_ENABLED=true`, `MONITORING_ENABLED=true`, `BILLING_TEST_ENABLED=true`, `CONTENT_DECAY_TEST_MODE=true`; `LIVE_PAYMENTS_ENABLED` and `BILLING_ENABLED` absent.
3. **Schema:** migrations through 29 applied to the test project; `geo_plan_catalog` Starter approved.
4. **Paid report exists:** one purchased Content Decay scan from §4.4 (`98f2a5c7…` or `a207c2fb…`) with its entitlement row, plus its scan id and public token.
5. **Baseline snapshot** (read-only, before any click): the five `page_change:*` issue rows with `issue_key`, `status`, `verification`, `page_url`, `date_completed`; the `geo_subscriptions` row; the scan count; the website row. This is what makes the render comparison auditable.

## 2. Credentials needed

| Credential | Used for | Where it lives |
| --- | --- | --- |
| `TEST_USER_EMAIL` (`aeogeo-test-owner@example.com`) + its password | Sign-in for A, B and C | Local secret store or the git-ignored `.env.test.local`; never in Git, a chat message, CI logs or a screenshot |
| Browser session cookie from that sign-in | Report page and `create-checkout` bearer token | The browser only; do not export it |
| `STRIPE_SECRET_KEY_TEST` | Read-only session verification; the gated expire call | Environment secret; never printed — reference it by name only |
| Test Supabase service-role key | Before/after row snapshots and the gated subscription reset | `.env.test.local`; never printed |

Not needed: a Netlify UI session, the production owner account, `OTHER_USER_EMAIL`, or any live Stripe key.

## 3. Evidence convention

One directory per run: `artifacts/ui-checks-<YYYY-MM-DD>/`.

- `run.json` — actor, UTC start/end, site id, deploy id, commit, flag values, browser + version, viewport.
- Screenshots named `<check>-<step>-<UTC>.png` (full page for lists, viewport for the report panel).
- **No HAR files and no copied request headers.** A HAR contains the bearer token. Instead record each relevant request as a plain row: method, path, status, `x-nf-request-id`, UTC time.
- Database evidence as the exact query plus its output rows, with ids.
- Every capture carries: URL, HTTP status, request id, UTC timestamp, and the row ids it refers to.

## 4. Check A — Action Center rendered items

**Steps**

1. Sign in at `/account/` as `TEST_USER_EMAIL`; confirm the workspace link appears.
2. Open `/app/dashboard/`; capture the website card chips (`N open`, `N completed`, the page-changes chip).
3. Open the website, then the Action Center list; capture the list.
4. Open each of the three fixture items: **added B** (`6f938554…`), **updated A** (`edabac47…`), **removed C** (`3aca201e…`). Record the URL, which includes the issue id.

**Evidence per item**

| Field | Expected source |
| --- | --- |
| URL and issue id | `/app/website/<website-id>/issue/<issue-id>/` — must match the row's `id`, not just the title |
| Title, severity, status, verification chips | The issue row: `status`, `verification` |
| Affected page | `page_url` from the row |
| "Recommended correction" button | Label **GEO Content Checker**, href `/tools/geo-content-checker/` — `lib/workspace.js` maps `content_checker` to that label and path, and `lib/page-changes.js` sets `recommended_tool: 'content_checker'` |
| Evidence block | Intro reads "Recorded by recurring monitoring…" when the item has no linked audit finding (`data.finding` absent), and "Imported from the saved audit…" when it does |
| Item details | Website, affected page, discovered, completed, verification, last updated |
| Console and network | No 5xx from `/.netlify/functions/workspace-api` |

**Stop conditions**

- Any 500, or the "Workspace setup is not complete" gate (`workspace_schema` error).
- An Evidence block is missing, or the tool link is not the Content Checker.
- A chip disagrees with the baseline row snapshot.
- An item opens a different issue id than the one in the URL.
- A rendered page URL differs from the row's `page_url`.

## 5. Check B — paid report PDF

**Steps**

1. With the same session, open `/content-decay/report/?scan=<paid scan id>`; confirm the paid report renders (findings, "Pages read", the paid sections).
2. Confirm the page shows the 10-page note ("Use Download PDF for an offline copy, capped at 10 pages").
3. Click `#cd-pdf` once. Do not click twice.
4. Capture the download, then the status line (`#cd-status`, expected "PDF downloaded.").

**Evidence**

| Item | Expected |
| --- | --- |
| Request | `GET /.netlify/functions/content-decay-api?action=report.pdf&scan=<scan>` — status 200, `Content-Type: application/pdf`, a `Content-Length`, and `x-nf-request-id` |
| Filename | `Content-Disposition` value, pattern `content-decay-<host>-<YYYY-MM-DD>.pdf` (`pdfFileName()` in `content-decay-api.js`) |
| File | Byte size, `sha256sum`, and `pdfinfo` page count — **must be ≤ 10** (`MAX_PAGES = 10` in `lib/content-decay-pdf.js`); record the cap note if the last page carries it |
| Content | First-page text excerpt showing the same hostname and score as the on-screen report |
| Entitlement | The purchase row id for this scan, and `livemode=false` on the Stripe session that paid for it |
| Negative proof | Signed-out request to the same URL returns 401, not a PDF |

**Stop conditions**

- More than 10 pages, or a page count of 0.
- 200 with a non-PDF content type, or a body that is a JSON error.
- The PDF names a different host than the report or the scan row.
- Any 5xx, or a 402 on a scan that the entitlement row says is purchased.
- A second click was needed because the first silently failed — record it as a defect, not a retry.

## 6. Check C — Keep-current offer

The panel is `#cd-monitoring` on the same report page. Its state comes from `GET content-decay-api?action=monitoring`, which wraps `monitoringOffer()`:

- `purchased` must be true — the panel is hidden otherwise.
- `active` true → title becomes "Recurring monitoring is already on", the Start button is hidden and the Manage link shows.
- `active` false → title "Keep this report current every month" and the button "Start monitoring — $49/month".

**Important fixture fact:** the test project's subscription is currently **active** (`status=active`, `paid_through=2026-12-30T15:13:54Z` from the seeded test subscription). So today the report page can only show the *active* state. Two legitimate outcomes:

- **C1 (read-only):** capture the active state — title, hidden button, visible `Manage monitoring →` link, `action=monitoring` payload. This proves the offer is entitlement-gated and subscription-aware, and it closes the panel's *visibility* half.
- **C2 (gated write):** to exercise the button itself, the test subscription must be canceled/expired first.

**C2 gated sequence (test project only)**

1. Record the before row: `select user_id, plan, status, paid_through, billing_mode, customer_id, subscription_id from public.geo_subscriptions where user_id = '<test user id>';`
2. With the approval recorded, set the test fixture expired and record the exact statement: `update public.geo_subscriptions set status='canceled', paid_through=now() - interval '1 day', updated_at=now() where user_id = '<test user id>';`
3. Reload the report page; capture the panel with the Start button visible.
4. Click once and capture `POST /.netlify/functions/create-checkout` — request body `{plan:'starter', interval:'month', requestId:'<uuid>'}` and the response. The handler returns **only** `{url}` (`lib/checkout.js`), so the session id is parsed from the URL path `cs_test_…`; do not expect it in the body.
5. Read the session back read-only: `GET /v1/checkout/sessions/<cs_test_…>` — record `amount_total=4900`, `mode=subscription`, `livemode=false`, `metadata.plan=starter`, `metadata.user_id`, and `status=open`.
6. Expire it: `POST /v1/checkout/sessions/<cs_test_…>/expire`; confirm `status=expired`.
7. Restore the subscription row from the before snapshot and verify it matches, including `paid_through`.

**Evidence**

- The `action=monitoring` payload before and after (purchased/eligible/active, plan, interval, monthly, scansPerMonth).
- Panel title, button label, and Manage-link visibility in both states, with screenshots.
- `create-checkout` status 200 and `url` host exactly `checkout.stripe.com` — the page itself rejects anything else.
- Session id, amount, mode, `livemode=false`, and the expiry result.
- Before/after subscription rows, and the restored `paid_through`.

**Stop conditions**

- Any `livemode=true` in a session, response, or URL.
- `amount_total` is not 4900, or `mode` is not `subscription`.
- The returned URL is not `https://checkout.stripe.com/…`.
- The click creates a second subscription row instead of a checkout session.
- The panel does not return to the active state after restoration.
- The session is still `open` when the window ends (expire it before leaving, regardless).
- The subscription restore does not match the before snapshot field by field — stop and escalate; do not re-run the check.

## 7. Global stop conditions

- Any request returns 5xx twice in a row.
- Any page shows the workspace setup gate, or an auth error that is not a plain session expiry.
- The deploy id or commit changes mid-run (a redeploy landed; discard and restart).
- A capture would include a token, cookie, `whsec_`, `sk_` or customer personal data beyond the test account.
- Production, the owner's live account, or a real customer appears anywhere in a response.
- The test subscription or a page-change row is left changed.

## 8. What each check proves — and what it does not

| Check | Proves | Does not prove |
| --- | --- | --- |
| A | The page-change items render with the right tool, page and evidence, in the deployed UI | That verification scans fix them, or that the UI is correct on mobile |
| B | A paid report downloads as a real PDF within the 10-page cap, entitled per user | That every report shape (partial crawl, zero findings) fits the cap |
| C | The offer is gated by purchase and subscription state, and the button opens a real test-mode Starter checkout | That a completed payment reconciles — that is the webhook path, covered elsewhere |

Record the outcome of each check in the rollout checklist (revision at the time of the run), attaching the evidence directory. Until the captures exist, all three stay open.
