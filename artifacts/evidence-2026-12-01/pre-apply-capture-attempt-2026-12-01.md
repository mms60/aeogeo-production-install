# Pre-apply capture attempt — `audit_runs.source` (test project)

**Date:** 2026-12-01T15:24:49Z · **Project:** `wmdlsetqrxygleletygl` (test) · **Branch:** `verify/21-merges-into-main`
**Result: partially captured. Provenance counts: yes. Constraint name and definition: NO — no SQL channel.**

This is the Phase C capture from §6a, attempted read-only. It is recorded here so §6a does not
carry an invented constraint name.

## What was captured (real, read-only)

`GET /rest/v1/audit_runs?select=source` paged with `Range` headers, `Prefer: count=exact` for the total.

```
content-range: 0-0/9        → 9 audit_runs
rows fetched: 9
{ "geo_audit_paid": 9 }
rows outside the 4-value set: 0
```

| `source` | rows |
|---|---|
| `geo_audit_paid` | 9 |
| `geo_audit_free` | 0 |
| `manual` | 0 |
| `import` | 0 |
| `<null>` or anything else | 0 |

**What this proves:** migration 29's new constraint
`check (source in ('geo_audit_free','geo_audit_paid','manual','import'))` cannot fail on existing
data — every one of the 9 rows is already in the set. It also means option B of the §6a narrowing
path (`select count(*) where source='import'`) would return **0** today, so the `import_rows > 0`
precondition is currently satisfied.

**What it does not prove:** anything about the constraint that exists *now*. A clean data set is
not evidence that a constraint is absent, narrow, or named what 29 expects.

## What could not be captured, and why

§6a needs `pg_constraint.conname` and `pg_get_constraintdef(oid)` for every check constraint whose
key includes `audit_runs.source`. That requires SQL. Every channel was tested:

| Channel | Result |
|---|---|
| `SUPABASE_ACCESS_TOKEN` (Management API `/database/query`) | **absent** from the environment |
| `DATABASE_URL` | **absent** |
| `SUPABASE_DB_PASSWORD` / `PGPASSWORD` | **absent** |
| `psql`, `supabase`, `pg_dump` | **not installed** in this workspace |
| PostgREST with `Accept-Profile: pg_catalog` | **406 `PGRST106`** — "Only the following schemas are exposed: public, graphql_public" |
| Service-role RPC surface (29 functions listed on `/rest/v1/`) | none executes arbitrary SQL (`sql-ish: none`) |

So the capture is blocked by the absence of a SQL channel, not by permissions on the objects.

## What must NOT be done to fill the gap

Do **not** substitute `audit_runs_source_check` from `database/29-import-source.sql`. That is the
constraint **29 creates**, not the one it replaces. A restore written against that name is
guessing: 29's own `do` block drops *every* check constraint whose key includes `audit_runs.source`,
precisely because the real name is unknown.

## The capture to run when a channel exists

```sql
-- 1. every check constraint currently guarding audit_runs.source
select conname, pg_get_constraintdef(oid) as def
from pg_constraint
where conrelid = 'public.audit_runs'::regclass
  and contype = 'c'
  and conkey is not null
  and (select attnum from pg_attribute
        where attrelid = 'public.audit_runs'::regclass
          and attname = 'source' and not attisdropped) = any(conkey);

-- 2. distinct provenance values with counts (already known: see table above)
select source, count(*) from public.audit_runs group by source order by 1;
```

Save the output verbatim beside the Phase 5 backup/PITR point. **A zero-row first result is a stop
condition**: it means 29 has nothing to revert to and is forward-only in this project.

## Unblock options

1. Add `SUPABASE_ACCESS_TOKEN` (a personal access token for the `wmdlsetqrxygleletygl` project) as a
   project secret — the agent can then run the two queries above and record the definition.
2. Or run the two queries in the Supabase SQL editor and paste the result; the agent records it in §6a.

Either way this stays a **read-only** capture; 29 is not applied by this step.
