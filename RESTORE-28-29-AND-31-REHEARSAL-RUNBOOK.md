# Rehearsal runbook — 28–29 restore path with optional 31 (test project only)

**Status: draft. Nothing in this runbook has been run.** No production object, flag, deploy or
database is touched by any step here. Written 2026-12-01 against test project
`wmdlsetqrxygleletygl` and test deploy `6b0dcbd7` (`1d90247`).

This is the step-level procedure for the restore path summarised in §6a of the rollout
checklist. It exists because a rehearsal is what converts that draft into closing evidence for
the Phase 5 gate "28–29 restore path unproven". It covers 28 and 29 throughout, and Phase M optionally reverts 31 (drop-only) when 31 was applied first — so the runbook tracks 28, 29 and the optional 31 even though the gate that needs it is still named for 28 and 29.

`database/30-search-performance.sql` is already applied and is **not** part of this restore path:
no phase below re-applies, reverts or otherwise touches it.

## Why this cannot run from the agent workspace

The workspace holds only `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_URL`. PostgREST cannot run
DDL; there is no `DATABASE_URL`, database password or `SUPABASE_ACCESS_TOKEN`, and no `psql` or
Supabase CLI. Before any phase below, one of these must be true:

1. A named operator runs each `sql` block in the Supabase SQL editor for the test project
   (preferred: no credential leaves the dashboard), or
2. `SUPABASE_ACCESS_TOKEN` **or** `DATABASE_URL` is saved under Settings → Project settings →
   Secrets, and the agent runs the same blocks through the Management API or a direct
   connection.

Until then every phase is **blocked**, and the rehearsal must not be started halfway.

## Ground truth at draft time (2026-12-01T15:14:34Z, read-only)

| Probe | Result | Meaning |
|---|---|---|
| `scans?select=robots_hash` | **400 `42703`** | 28 not applied |
| `scan_health?select=schema_properties,identity` | **400 `42703`** | 28 not applied |
| `notification_prefs?select=monitoring_cadence` | **400 `42703`** | 28 not applied |
| `website_revisions?select=id` | **404 `PGRST205`** | 28 not applied |
| `processed_events?select=id` | **404 `PGRST205`** | 28 not applied |
| `entitlements` / `usage_counters` | **404 `PGRST205`** | 28 not applied |
| `geo_stripe_events?select=id` | **200**, has rows | backfill source for `processed_events` |
| `audit_runs?select=source` | **200** | column exists (base schema); 29's constraint state is unknown until Phase C |

So the rehearsal starts from "28 and 29 absent" and must end with them applied again — the
rehearsal is an apply → verify → roll back → verify → re-apply cycle.

## Phase A — preconditions and approval

- [ ] Written approval naming: test project ref `wmdlsetqrxygleletygl`, the window, the operator,
      the rollback owner, and the explicit statement that production is out of scope.
- [ ] A DDL channel from the list above, tested with `select 1;` before anything else.
- [ ] Confirmed `MONITORING_ENABLED` on the test site is whatever the approval says it is, and
      that setting it to `false` is permitted (Phase G needs it).
- [ ] A known-good previous deploy recorded for the code rollback — `6b0dc925` / `4a84a93` is the
      value used by the 2026-12-01 rollback drill; re-record it rather than copy it.
- [ ] No production credential, URL or project in reach of the session.

**Stop here** if any box is unchecked.

## Phase B — baseline capture

Read-only, from the workspace (replace nothing; the variables already exist in `.env.test.local`):

```bash
set -a; . ./.env.test.local; set +a
S="$SUPABASE_URL/rest/v1"
H1="apikey: $SUPABASE_SERVICE_ROLE_KEY"; H2="Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY"

# absence baseline (expect the 400/404s in the table above)
for q in "scans?select=robots_hash&limit=1" "scan_health?select=schema_properties&limit=1" \
         "notification_prefs?select=monitoring_cadence&limit=1" \
         "website_revisions?select=id&limit=1" "processed_events?select=id&limit=1" \
         "entitlements?select=user_id&limit=1" "usage_counters?select=user_id&limit=1"; do
  printf '%s ' "$q"; curl -s -o /dev/null -w '%{http_code}\n' -H "$H1" -H "$H2" "$S/$q"
done

# row counts that the rollback must reconcile against
for q in "scans?select=id" "scan_health?select=id" "audit_runs?select=id" \
         "geo_stripe_events?select=id" "websites?select=id" "issues?select=id"; do
  printf '%s ' "$q"; curl -s -H "$H1" -H "$H2" -H "Prefer: count=exact" -I "$S/$q&limit=1" \
    | grep -i content-range
done
```

In the SQL editor, capture the same counts with one result set and save it as
`rehearsal-28-29/baseline-counts.json`:

```sql
select 'scans' t, count(*) from public.scans
union all select 'scan_health', count(*) from public.scan_health
union all select 'audit_runs', count(*) from public.audit_runs
union all select 'geo_stripe_events', count(*) from public.geo_stripe_events;
```

Also record: test deploy id + commit (Netlify API or dashboard), the four flags, and the SQL
editor's server version (`select version();`).

## Phase C — pre-apply capture (the basis for reverting 29)

This is the §6a gate. Without it, 29 must not be applied at all.

```sql
-- every check constraint on audit_runs that touches source, with its definition
select conname, pg_get_constraintdef(oid) as def
from pg_constraint
where conrelid = 'public.audit_runs'::regclass
  and contype = 'c'
  and conkey is not null
  and (select attnum from pg_attribute
        where attrelid = 'public.audit_runs'::regclass
          and attname = 'source' and not attisdropped) = any(conkey);

-- current distinct values, so 29's new constraint can be proven non-breaking
select source, count(*) from public.audit_runs group by source order by 1;
```

Save both result sets verbatim as `rehearsal-28-29/pre-apply-constraints.txt` and
`rehearsal-28-29/pre-apply-source-values.json`. A zero-row first result is a **stop condition**:
it means 29 has nothing to revert to and the migration is forward-only in this project.

## Phase D — apply 28 and verify

Paste `database/28-workspace-completion.sql` into the SQL editor and run it whole (it is one
transaction; `create ... if not exists` makes a re-run harmless).

Verify, in the same session:

```sql
select to_regclass('public.website_revisions') is not null as revisions,
       to_regclass('public.processed_events') is not null as processed,
       to_regclass('public.entitlements') is not null as entitlements_view,
       to_regclass('public.usage_counters') is not null as usage_view;

select table_name, column_name from information_schema.columns
where table_schema='public'
  and ((table_name='scans' and column_name in ('robots_hash','robots_status','structure_hash','sitemap_urls','structure_pages'))
    or (table_name='scan_health' and column_name in ('schema_properties','schema_required_missing','identity'))
    or (table_name='notification_prefs' and column_name='monitoring_cadence'))
order by 1,2;

select tgname from pg_trigger where tgrelid='public.geo_stripe_events'::regclass and not tgisinternal;

select count(*) as backfilled from public.processed_events;
```

Expected: four `true`; 9 columns; trigger `geo_stripe_events_mirror`; backfilled equals the
`geo_stripe_events` count captured in Phase B. Anything else is a stop condition.

## Phase E — apply 29 and verify

Paste `database/29-import-source.sql` and run it.

```sql
select conname, pg_get_constraintdef(oid)
from pg_constraint
where conrelid='public.audit_runs'::regclass and contype='c' and conname like 'audit_runs_source%';

select count(*) from public.audit_runs
where source not in ('geo_audit_free','geo_audit_paid','manual','import');
```

Expected: exactly one constraint named `audit_runs_source_check`, definition listing the four
values; zero violating rows. A different constraint set means the drop loop found an unexpected
constraint — stop and record it.

## Phase F — post-migration smoke (no writes that cost money)

- `GET /.netlify/functions/workspace-api` signed out → **401** `sign_in_required`.
- The dashboard with a test session, if one is available, returns **200** (this step stays
  blocked if it is not — record it as blocked, do not substitute a production account).
- One scan on the test site, if the approval covers it, reaches `done` with
  `crawl_complete` recorded. Checkout is **not** exercised; no Stripe event is created.

## Phase G — code rollback first

1. Set `MONITORING_ENABLED=false` on the test site; if the workspace is being closed for the
   drill, `APP_WORKSPACE_ENABLED=false` too.
2. Republish the previous known-good deploy recorded in Phase A (`6b0dc925` / `4a84a93`).
3. Read the flags and the published deploy back from the API and save them.

Why first: the current code selects `monitoring_cadence`, `website_revisions`,
`schema_properties`, `robots_hash` and `audit_runs.source`. Dropping those columns under a live
build turns the dashboard and scan runner into `42703`/`PGRST205` failures instead of a clean
rollback.

## Phase H — exports before any drop

In the SQL editor, with the code already rolled back:

```sql
\copy (select * from public.website_revisions) to 'website_revisions.csv' csv header
\copy (select * from public.processed_events) to 'processed_events.csv' csv header
```

If the editor does not support `\copy`, run `copy (...) to stdout with (format csv, header true);`
and save the output. Then verify each file opens and has the row count recorded in Phase D.
An unreadable or missing export is a stop condition — `website_revisions` may hold customer
evidence that cannot be reconstructed.

## Phase I — reverse 29, then 28

Never `cascade`. Run each block separately and read its result before the next.

```sql
-- 29 first: restore exactly what Phase C captured.
-- If Phase C showed a constraint, re-add its definition verbatim, e.g.:
begin;
alter table public.audit_runs drop constraint if exists audit_runs_source_check;
alter table public.audit_runs add constraint <captured_name> <captured_definition>;
commit;

-- 28 next, in dependency order: trigger, function, views, tables, columns.
begin;
drop trigger if exists geo_stripe_events_mirror on public.geo_stripe_events;
drop function if exists public.processed_events_mirror();
drop view if exists public.entitlements;
drop view if exists public.usage_counters;
drop table if exists public.processed_events;   -- only after Phase H export
drop table if exists public.website_revisions;  -- only after Phase H export
alter table public.notification_prefs drop constraint if exists notification_prefs_monitoring_cadence;
alter table public.notification_prefs drop column if exists monitoring_cadence;
alter table public.scan_health
  drop column if exists schema_properties,
  drop column if exists schema_required_missing,
  drop column if exists identity;
alter table public.scans
  drop column if exists robots_hash,
  drop column if exists robots_status,
  drop column if exists structure_hash,
  drop column if exists sitemap_urls,
  drop column if exists structure_pages;
commit;
```

## Phase J — rollback verification

1. The absence probes from Phase B return the same 400/404s.
2. Constraint state matches the Phase C capture (`select conname, pg_get_constraintdef(...)`).
3. `audit_runs` has no orphaned provenance:
   `select count(*) from public.audit_runs where source not in ('geo_audit_free','geo_audit_paid','manual');`
   returns 0 (or only the intended `import` rows if the capture's option kept them).
4. The rolled-back deploy answers: signed-out workspace API **401**, dashboard **200**, and it
   degrades to "not scanned / not compared" rather than 500 where the new columns are absent.
5. A Stripe insert still lands: insert one test-project row into `geo_stripe_events` and confirm
   no trigger error from the dropped mirror table; delete the fixture row afterwards.
6. A scan completes end to end on the rolled-back deploy with no `42703` from removed columns.
7. Row counts match Phase B apart from rows created by this rehearsal, each of which is listed.

## Phase K — return the project to its migrated state

Re-run Phase D then Phase E unchanged (both are safe to re-run), repeat their verification
queries, and record the final inventory. The rehearsal is only complete when the test project is
back on 28+29 and the site is back on the deploy the approval names — re-publishing `6b0dcbd7`
and restoring `MONITORING_ENABLED` if Phase G changed them, or leaving them as the approval
specifies.

## Phase L — evidence bundle

Save under `artifacts/rehearsal-28-29/` and link from §6a:

- `baseline-counts.json`, `pre-apply-constraints.txt`, `pre-apply-source-values.json`
- `28-applied.txt`, `29-applied.txt` (query output, timestamps)
- `flags-before.json`, `flags-after-code-rollback.json`, `deploy-history.json`
- `website_revisions.csv`, `processed_events.csv`
- `rollback-verification.txt` (the seven Phase J results)
- `final-state.json` (deploy, flags, inventory, row counts)
- one line per phase: who ran it, when, and the exact statement/command used

## Phase M — optional: revert 31 as well (drop-only)

Only if 31 was applied before this rehearsal. 31 altered nothing, so this phase has no
constraint decision and no backup restore in play — it is the drop block in the checklist's
§6a "Reverting migration 31". Run it **before Phase I**: the checklist order is 31 → 29 → 28,
and although nothing in 28 or 29 depends on 31's objects, keeping the order identical to §6a is
what makes the rehearsal evidence match the documented sequence. Skip it entirely if 31 is absent.

```sql
-- 0. Export first: these rows are not re-derivable from geo_stripe_events.
select * from public.geo_competitor_entitlements order by created_at;
select * from public.geo_competitor_reports order by created_at;
-- 1. Confirm nothing older depends on the four objects (expect the four tables only).
select conrelid::regclass, confrelid::regclass
  from pg_constraint
 where confrelid in ('public.geo_competitor_entitlements'::regclass,
                     'public.geo_competitor_reports'::regclass,
                     'public.geo_competitor_checkouts'::regclass,
                     'public.geo_competitor_webhook_events'::regclass);
-- 2. Drop in reverse order, no cascade.
begin;
drop function if exists public.geo_competitor_finish_report;
drop function if exists public.geo_competitor_set_hold;
drop function if exists public.geo_competitor_reserve_report;
drop function if exists public.geo_competitor_record_entitlement;
drop table if exists public.geo_competitor_reports;
drop table if exists public.geo_competitor_webhook_events;
drop table if exists public.geo_competitor_checkouts;
drop table if exists public.geo_competitor_entitlements;
commit;
```

Verification (read-only):

```sql
select to_regclass('public.geo_competitor_reports'),
       to_regclass('public.geo_competitor_entitlements'),
       to_regclass('public.geo_competitor_checkouts'),
       to_regclass('public.geo_competitor_webhook_events');   -- null, null, null, null
select count(*) from pg_proc where proname like 'geo_competitor_%';  -- 0
```

Record: the two CSVs, the dependency query output (empty table list), and the verification
rows plus timestamps. If step 1 returns any table outside 31, stop — that dependency is a
finding, not something to drop with `cascade`.

## Stop conditions

Stop and record, do not work around:

- no DDL channel, or the SQL editor session is not the test project;
- the Phase C capture is empty, or 29 has to be applied without it;
- a drop needs `cascade`, or a dependency appears that this runbook does not list;
- the Phase H export is missing or unreadable;
- any `23514` on constraint restore, or any 500/`42703` from the APIs after the code rollback;
- row counts differ from Phase B in a way the rehearsal does not explain;
- any step would touch production, a live Stripe object, or a real customer row;
- any temptation to replay `evt_1UhXyQ` — this runbook never needs a Stripe delivery.

## What this rehearsal does not prove

- Nothing about production: no backup, PITR, approval or customer traffic is exercised.
- Nothing about 24–27 and 30 (`database/30-search-performance.sql`), which are already applied
  elsewhere and are out of scope; only 24–27 are referenced by the ordering rule.
- Nothing about the *content* of migration 31: Phase M exercises only its drop and the absence
  checks, never its entitlement rules, its RPC behaviour or the competitor checkout path — those
  keep their own review in checklist §6a. If 31 is absent, Phase M is skipped and this bullet
  stands as written.
- That a *code* rollback is sufficient on its own: Phase G is deliberately followed by the DDL
  steps, because the new code and the new columns fail together.
