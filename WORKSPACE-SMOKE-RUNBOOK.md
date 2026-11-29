# Authenticated workspace smoke runbook

Last updated: 2026-11-28

Script: `scripts/workspace-auth-smoke.cjs`
Command: `npm run smoke:workspace`
Default target: `https://aeogeosearch.com`

## What it verifies

The smoke signs in through the real production login page and checks:

- the signed-in workspace dashboard renders;
- the account has a website and an Action Center item;
- the issue detail renders the verification status and status controls;
- **Resolved** is offered only for completed/rechecking issues marked verified;
- the workspace API returns no 5xx response during the flow.

It does not run an audit, start a verification scan, or test mobile layout. The API and database tests cover ownership isolation and migration behavior.

## Dedicated account requirements

Use a dedicated smoke account, not the owner account or a customer account.

- The account email is confirmed and sign-in has no MFA challenge.
- `APP_WORKSPACE_ENABLED=true` is set for the target environment.
- Migrations 19 and 20 are applied to the target database.
- The account owns at least one imported website with at least one Action Center item.
- For the opt-in mutation path, the account owns a **dedicated smoke issue** in `New`, `In progress`, or `Reopened`.
- Keep the credentials in a local secret store or CI secret, never in Git.

Do not use a smoke issue in `Completed`, `Needs rechecking`, or `Resolved` for the mutation path. Restoring those statuses would rewrite completion or verification state.

## Install

```bash
npm ci
npx playwright install chromium
```

If Chromium is missing required Linux libraries:

```bash
npx playwright install --with-deps chromium
```

## Environment variables

Required:

| Variable | Meaning |
| --- | --- |
| `WORKSPACE_SMOKE_EMAIL` | Dedicated smoke account email |
| `WORKSPACE_SMOKE_PASSWORD` | Dedicated smoke account password |

Optional:

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKSPACE_SMOKE_BASE_URL` | `https://aeogeosearch.com` | HTTPS origin to test |
| `WORKSPACE_SMOKE_TIMEOUT_MS` | `45000` | Per-action timeout, 5000-180000 |
| `WORKSPACE_SMOKE_HEADLESS` | headless | Set to `0` to watch locally |
| `WORKSPACE_SMOKE_ISSUE_ID` | first issue encountered | Dedicated issue UUID to open |
| `WORKSPACE_SMOKE_MUTATE` | off | Set to `1` for the reversible status check |

Read-only run:

```bash
WORKSPACE_SMOKE_EMAIL='...' WORKSPACE_SMOKE_PASSWORD='...' npm run smoke:workspace
```

Opt-in mutation run:

```bash
WORKSPACE_SMOKE_EMAIL='...' \
WORKSPACE_SMOKE_PASSWORD='...' \
WORKSPACE_SMOKE_ISSUE_ID='<dedicated-issue-uuid>' \
WORKSPACE_SMOKE_MUTATE=1 \
npm run smoke:workspace
```

`WORKSPACE_SMOKE_MUTATE=1` is rejected unless `WORKSPACE_SMOKE_ISSUE_ID` is set.

## Read-only behavior

The default run:

- opens a fresh browser context with no saved session;
- signs in and reads the dashboard, website, and issue detail;
- selects a status option and resets it without submitting;
- does **not** submit a status change;
- does **not** click **Verify fix** or start a verification scan.

Loading the dashboard also runs the existing idempotent completed-audit import RPC. That can create missing workspace rows for newly completed audits; it does not change issue status or verification.

## Opt-in mutation behavior

With `WORKSPACE_SMOKE_MUTATE=1`, the smoke changes one dedicated issue:

- `New` -> `In progress` -> `New`
- `In progress` -> `New` -> `In progress`
- `Reopened` -> `In progress` -> `Reopened`

It waits for the UI status chip to update, reloads from the server, restores the original status, and checks the original status again. If the forward change fails, it still attempts restoration. The run leaves two normal status-change activity records.

## Interpreting failures

| Message or symptom | Action |
| --- | --- |
| `Set WORKSPACE_SMOKE_EMAIL and WORKSPACE_SMOKE_PASSWORD` | Configure the two required variables. This is not a product failure. |
| Playwright Chromium is not installed | Run `npx playwright install chromium` (or `--with-deps` on Linux). |
| `Sign-in did not reach the workspace` | Check the smoke account password, email confirmation, MFA, and auth rate limits. The login page message is included in the error. |
| Workspace gate mentioning setup or migration | Confirm `APP_WORKSPACE_ENABLED=true` and migrations 19 and 20 are applied. Apply the migration before testing issue detail. |
| `The workspace app did not become visible` | Check the production deploy, browser console, and Netlify function logs. |
| `The smoke account has no website workspace` | Import or run an audit for the dedicated account. |
| No Action Center items | Use an account with an imported audit and open/completed findings. |
| Issue detail has no verification block | The verification UI may not be deployed, or migration 20 is missing. Do not test mutation until this loads. |
| `Resolved was ...` assertion | The resolved gating is wrong. Capture the issue status and verification value; do not mark the issue resolved manually to bypass the test. |
| `Verify fix is visible but disabled` | Check for an active verification run or stale UI state. |
| `The dedicated smoke issue is "..."` | Change the dedicated issue to `New`, `In progress`, or `Reopened`; completed/rechecking/resolved cannot be restored exactly. |
| `Status "..." is not offered` | The issue changed state during the test or the transition is no longer available. Re-check the issue before retrying. |
| `The status restoration failed` | Restore the original status manually from the issue status menu. Check Recent activity for the attempted changes. Do not rerun mutation until the original status is restored. |
| Uncaught JavaScript error | Treat it as a deploy regression; inspect the browser console and the workspace asset versions. |
| Workspace API 5xx | Inspect Netlify function logs and database migration state. The UI is expected to show an error rather than fail silently. |
| Timeout | Retry once with `WORKSPACE_SMOKE_TIMEOUT_MS=90000`. If auth or the dashboard remains slow, investigate before increasing further. |

## Do not

- Put smoke credentials in Git, a chat message, or a public CI log.
- Run mutation mode against the owner account or a customer issue.
- Leave a smoke issue in a changed status.
- Treat a passing smoke as proof that audits, verification scans, email delivery, or billing work.
