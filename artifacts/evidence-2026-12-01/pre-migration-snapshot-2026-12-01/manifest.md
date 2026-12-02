# Pre-migration snapshot — production `ftwohoenimegsmtliqgz`

Captured 2026-12-01T19:50Z, read-only, before any DDL from the 25–30 plan.
PITR is disabled and no managed backups exist (`pitr_enabled: false`, backup
schedule endpoint returns HTTP 402), so the backup is an exact in-database copy.

## Backup tables (production, `public`)

| Table | Rows | MD5 of `string_agg(t::text, '|' order by t::text)` |
|---|---|---|
| `backup_20261201_audit_runs` | 1 | `29a94cd1497fa6a55ba61f4b639a53f4` |
| `backup_20261201_issues` | 10 | `1af3c38911970a6c31b23684122459b1` |
| `backup_20261201_websites` | 1 | `457118604225b5f673eea41e512c2a81` |

Each digest matched its source table at capture time. `scans` and
`notification_prefs` were empty and needed no copy.

## Object state before DDL

- Present: `scans`, `issues`, `notification_prefs`, `websites`, `audit_runs`,
  and all of migration 31 (renumbered from 30; `geo_competitor_checkouts`, `_entitlements`,
  `_reports`, `_webhook_events`; four `geo_competitor_*` functions).
- Absent: `scan_health`, `scan_decay`, `scan_pages`, `website_revisions`,
  `processed_events`, the `entitlements`/`usage_counters` views, and every
  column added by 25–28 (`issue_key`, `crawl_complete`, `skipped_urls`,
  `monitoring_cadence`, `schema_properties`, `schema_required_missing`,
  `identity`).
- Row counts: `audit_runs` 1, `issues` 10, `websites` 1, `scans` 0,
  `notification_prefs` 0.

## Restore

1. Re-create a row from its backup, e.g.
   `insert into public.issues select * from public.backup_20261201_issues
    where id = '<id>';`
2. Drop objects created by the applied migrations (the §6.2 revert list).
3. Drop the three `backup_20261201_*` tables once verification is complete.

No PITR restore point exists; R2 in the plan is unavailable.
