# Read-only observations — checklist closures

**Date:** 2026-12-01. **Scope:** `aeogeosearch-test` only. **Secrets:** omitted.

This is a normalized record of values already captured in the checklist work and in `artifacts/scan2-initial-state-2026-12-01/` and `artifacts/rollback-drill-2026-12-01/`. It is not a new database, Stripe, or production query. Raw live auth response bodies were not retained.

## Current test deploy and state

- Site: `aeogeosearch-test` (`55a3b7d0-59de-4dc8-9ec2-724310e94d6e`)
- Published deploy: `6b0dcbd7b70be473744b8321`
- Commit: `1d90247054ae0374506792f25d55aeebf30d3461`
- Branch: `test/merged-19-20-21`
- Published: `2026-12-01T02:58:47.742Z`
- Previous published timestamp in `rollback-pre.json`: `2026-11-30T19:18:39.499Z`

Primary source: `artifacts/rollback-drill-2026-12-01/rollback-restored.json`; prior state in `rollback-pre.json` and `rollback-old.json`.

## Test environment

- `PUBLIC_SITE_URL=https://aeogeosearch-test.netlify.app`
- Test Supabase project: `wmdlsetqrxygleletygl`
- `TEST_DEPLOY=1`
- `BILLING_TEST_ENABLED=true`
- `APP_WORKSPACE_ENABLED=true` in all four contexts
- `MONITORING_ENABLED=true` in all four contexts
- Production billing/live flags: absent from the test environment

## November summary

- Row: `15878a84-ae6a-494f-9826-5181fa57debd`
- `generated_at=2026-12-01T00:01:28.184Z`
- `scan_count=7`
- `latest_scan_id=9c129e0c-18be-4a2d-8404-d6e697f7f12f`
- `state='skipped'`
- `sent_at=null`
- `notice_error=null`
- `updated_at=2026-12-01T00:01:30.503Z`

Deployed `monthly-summaries` log:

- Request: `f851c419…`
- Time: `2026-12-01T00:01:27.468Z`
- `generated=1`, `sent=0`, `skipped=1`, `failed=0`

## Auth and isolation

Prior authenticated run recorded in the checklist:

- Owner sign-in: HTTP 200; dashboard loaded.
- Other user sign-in: HTTP 200; 0 websites; owner site/report requests returned 404; no owner IDs in responses.
- Signed-out workspace API: 401 `sign_in_required`.

Raw live response bodies were not retained. Current source-level coverage: `tests/workspace-api.test.cjs`; full-suite result: `artifacts/evidence-2026-12-01/section47-npm-test.log`.

## Baseline counts

- Scans: **7**
- `scan_page_changes` events: **7**
- Latest scan: `9c129e0c-18be-4a2d-8404-d6e697f7f12f` (3 pages, complete)
- Page-change rows: **5**, all `completed`/`verified`

Primary source: `artifacts/rollback-drill-2026-12-01/rollback-post.json`, `rollback-old.json`, and `artifacts/scan2-initial-state-2026-12-01/scan2-issues.json`.
