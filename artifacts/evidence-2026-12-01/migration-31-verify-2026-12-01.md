# Migration 31 — parsed, applied twice, reverted, re-applied (throwaway database)

**Run 2026-12-01, agent workspace. Throwaway instance only. No test or production Supabase
project was contacted, and nothing was applied anywhere that survives this run.**

**Renumbered 2026-12-02:** two migrations shared the 30 prefix. The applied one is
`30-search-performance.sql`; this is the unapplied competitor migration, now 31.
The run date and results below are unchanged.

Harness: [`scripts/verify-migration-31.cjs`](../../scripts/verify-migration-31.cjs)
(committed alongside this record; re-runnable)
Machine-readable output: [`migration-31-verify.json`](migration-31-verify.json)

## What was executed

```
node scripts/verify-migration-31.cjs --json artifacts/evidence-2026-12-01/migration-31-verify.json
```

```
postgres: PostgreSQL 17.5 on aarch64-unknown-linux-gnu, compiled by emcc ... 32-bit
migration: database/31-competitor-intelligence.sql (renumbered from 30; 610 lines at verification)

 1. first apply .............. OK (31 ms)
 2. inventory ................ 4 tables, 4 functions, RLS on, browser roles denied
 3. record_entitlement ........ executed; replay returned the same row
 4. reserve_report ............ executed; allowed=true maxCompetitors=5
 5. reserve_report (again) .... executed; refused with report_running (R8)
 6. finish_report ............. executed; failure refunded once, repeat call a no-op (R6)
 7. set_hold .................. executed; hold applied and lifted
 8. seed rows ................. entitlements=1 reports=1 events=1
 9. second apply .............. OK (11 ms); inventory identical, rows preserved
10. revert block .............. ran the runbook's own Phase M SQL (21 lines)
    foreign keys into the four tables: geo_competitor_reports -> geo_competitor_entitlements
11. revert result ............ 4 tables null, 0 functions, unrelated auth.users untouched
12. re-apply after revert .... OK; schema restored identically
```

Exit code **0**. Every stage is an assertion, not a printout: the harness fails at the stage that
fails and exits 1.

## What each stage establishes

| Question | Answer | How it was proved |
|---|---|---|
| Does the file parse and apply to an empty database? | Yes | Applied to a fresh instance with only the Supabase roles and `auth.users` bootstrap: 31 ms |
| Does every plpgsql body compile? | Yes | `create or replace function` ran; `CREATE FUNCTION` syntax-checks a plpgsql body |
| Do the bodies actually **execute**? | Yes, all four | Each called once with real arguments. A plpgsql body is only planned at first execution, so compiling alone would not have proved this |
| Is a replay of the same purchase a no-op? | Yes | `record_entitlement` called twice with `reference='cs_test_1'` returned the **same** entitlement id |
| Does R8 hold? | Yes | Second `reserve_report` returned `report_running` |
| Does R6 refund exactly once? | Yes | `finish_report(p_error)` → `used_runs` 1→0; repeat call → still 0, original `error_message` kept |
| Is a second apply safe? | Yes | Inventory deep-equal to the first apply; seeded rows (1 entitlement, 1 report, 1 event) unchanged |
| Does the §6a revert execute? | Yes | The **runbook's own** Phase M SQL block, extracted from `RESTORE-28-29-AND-31-REHEARSAL-RUNBOOK.md` at runtime — not retyped — ran against a populated schema |
| Does the revert actually remove everything? | Yes | `to_regclass` null for all four tables, 0 `geo_competitor_%` functions, `auth.users` untouched |
| Is the revert reversible? | Yes | Re-applying restored an inventory identical to the first apply |

The only FK pointing into the four tables is
`geo_competitor_reports → geo_competitor_entitlements`, which matches the runbook's step 1
prediction ("expect the four tables only" — the other three reference `auth.users`). No `cascade`
was needed and none was used.

## Caveats — what this run does not prove

- **Not a server.** No Postgres binary is installable in this workspace: no root (`sudo` is blocked
  by the no-new-privileges flag), `apt-get` has no package index and no network for packages, and
  there is no `postgres`/`initdb`/`psql`. The instance is **PGlite 0.3.14 — PostgreSQL 17.5 compiled
  to WebAssembly**, in-process and disposable. Same parser, catalogs, plpgsql compiler and DDL
  semantics; it is single-user, so nothing here exercises concurrency, locking or parallel plans.
- **`auth.users` is a stub** (`id uuid primary key` plus `auth.uid()` returning null), so the foreign
  keys resolve but Supabase's own auth schema is not represented.
- **RLS is checked as grants, not as enforcement.** The run asserts RLS is enabled on all four tables
  and that `anon`/`authenticated` lack `SELECT` while `service_role` has `INSERT`. PGlite runs as
  superuser, so a non-superuser policy test is not possible here; the tables carry no policies and
  rely on the revokes, exactly as the migration states.
- **The revert was proved on a database with one row per table**, not on production volume. It is a
  drop; row count does not change its behaviour, but the runbook's step 0 export is still the step
  that makes the rows recoverable.
- This does **not** satisfy the Phase 5 gate or authorise applying 30 anywhere. It closes the
  narrower question "nobody has ever parsed this file".
