-- Backfill source tag, additive only.
-- Run after 28-workspace-completion.sql.
--
-- The dashboard import RPC labels rows by the credit that paid for the audit.
-- The standalone backfill script (scripts/backfill-workspace.cjs) tags the same
-- historical imports with the document's explicit `source='import'` value.
begin;

-- The constraint may carry a different name on an older or hand-repaired
-- database. Drop every check constraint that references audit_runs.source so a
-- surviving old guard cannot keep rejecting source='import'. The transaction
-- restores them if adding the new constraint fails.
do $$
declare c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.audit_runs'::regclass
      and contype = 'c'
      and conkey is not null
      and (select attnum
           from pg_attribute
           where attrelid = 'public.audit_runs'::regclass
             and attname = 'source'
             and not attisdropped) = any(conkey)
  loop
    execute format('alter table public.audit_runs drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.audit_runs
  add constraint audit_runs_source_check
  check (source in ('geo_audit_free','geo_audit_paid','manual','import'));

commit;
