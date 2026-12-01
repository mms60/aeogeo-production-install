# Current-head redeploy and rollback drill — preflight and abort

Recorded 2026-12-01. Read-only. No test-site, flag, deploy, migration or production
change was made. No secret, token or key value appears in this file.

## Approval

- Approver: Michelle, in chat, quoting the §8 signature line of "Approval request —
  test-site current-head redeploy and rollback drill" (`01a22f8c-3864-75fd-ae3c-6a1cd4d752e3`).
- Approved at: **2026-12-01T15:54Z**. Conditions: none ("approved"); no narrowing.
- Window computed by the request's own rule (first full 45-minute slot after approval):
  T = 16:00Z, build deadline T+15 = 16:15Z, drill cutoff T+25 = 16:25Z,
  restore-or-escalate T+45 = 16:45Z.

## Preflight captures (read-only)

| Item | Value | Source |
|---|---|---|
| Test site | `aeogeosearch-test` (`55a3b7d0-59de-4dc8-9ec2-724310e94d6e`) | Netlify API |
| Published deploy | `6b0dcbd7b70be473744b8321` | Netlify API |
| Deploy branch | `test/merged-19-20-21` | Netlify API |
| Deploy commit | `1d90247054ae0374506792f25d55aeebf30d3461` | Netlify API |
| Deploy state / context | `ready` / `production` (test site only) | Netlify API |
| Published at | `2026-12-01T02:58:47.742Z` | Netlify API |
| Site `repo_branch` | `test/merged-19-20-21` | Netlify API |
| Site repo | `https://github.com/mms60/aeogeo-production-install` | Netlify API |
| `MONITORING_ENABLED` | `true` in `dev`, `branch-deploy`, `deploy-preview`, `production` (env entry present, scopes builds/functions/post_processing/runtime) | Netlify API |
| Remote `main` | `e478a9f053c575a2d2caa1d1e27d78fd9b035cf3` | GitHub API |
| Remote `test/merged-19-20-21` | `1d90247054ae0374506792f25d55aeebf30d3461` | GitHub API |
| Remote `cecf49a…` | **absent** — `422 No commit found for SHA` | GitHub API |
| Local HEAD (review line) | `bc27c6c` on `verify/21-merges-into-main` | `git rev-parse` |
| Local `cecf49a…` | present (`git rev-parse cecf49a^{commit}` = `cecf49a93773b1dbbd229d6bb634bd66af0e6347`) | `git rev-parse` |
| Baseline scan/event counts | not re-measured in this run — `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are unset in this workspace. The request's recorded baseline (7 scans, 7 `scan_page_changes` events, latest scan `9c129e0c…`) stands as last verified, not as a fresh capture | environment check |

## Why the run did not start

Two independent blockers, both at the request's own source precondition (§4.1 "prove the
deploy source is a clean tree at that commit" and §4.4 "push only
`test/current-head-redeploy-2026-12-01` at `cecf49a`"):

1. **The approved commit is not in the remote repository.** `GITHUB_GET_A_COMMIT` for
   `cecf49a93773b1dbbd229d6bb634bd66af0e6347` returns HTTP 422 "No commit found for SHA",
   while `1d90247…` (the deployed commit) and the branch that carries it resolve normally.
   The review line that contains `cecf49a` exists only in this workspace, so no branch on
   GitHub can point at it — not even one created through the API.
2. **This workspace cannot push.** `git push --dry-run origin
   cecf49a:refs/heads/test/current-head-redeploy-2026-12-01` fails with
   `could not read Username for 'https://github.com'`: `origin` is HTTPS, no credential
   helper is configured, and `GITHUB_TOKEN`/`GH_TOKEN`/`GIT_ASKPASS` are unset.
   `cloud_git` can only send the current HEAD (`bc27c6c`), not an arbitrary commit.

§6 of the request lists "If the dedicated branch push fails, or would require a
force-push, abort" and "If a clean tree at `cecf49a` cannot be produced … abort before any
flag or deploy change". Both apply. The run aborted at 15:58Z, before T, before the first
flag change.

## State at abort (verified, unchanged)

- `MONITORING_ENABLED` = `true` in all four contexts.
- Published deploy still `6b0dcbd7` / `1d90247`, `published_at` still `2026-12-01T02:58:47.742Z`.
- Site `repo_branch` still `test/merged-19-20-21`.
- Nothing read from or written to production; no migration applied or reverted; no Stripe
  object touched; no branch created or deleted; no repository history changed.

## What would unblock a rerun

1. **Push the source from a machine with credentials**: `git push origin
   cecf49a93773b1dbbd229d6bb634bd66af0e6347:refs/heads/test/current-head-redeploy-2026-12-01`,
   then re-approve a window; the run can then follow §4 as written.
2. **Give this workspace push access** (a token in project secrets) and rerun — the
   commit already exists locally at `cecf49a`.
3. **Amend the approved method** to a local build deployed without GitHub (Netlify CLI
   `deploy`), which needs `netlify-cli` installed and a build step that produces the same
   artifacts as the site build. This is a scope change and needs explicit approval.
4. **Approve a different source commit that is already remote** (for example `1d90247`),
   noting that a redeploy of the currently published commit proves the pipeline but does
   not exercise new code.
