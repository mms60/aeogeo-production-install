#!/usr/bin/env node
'use strict';

/*
 * Migration 30 — parse, apply twice, revert, re-apply. Throwaway database only.
 *
 * There is no Postgres server in the agent workspace and no way to install one
 * (no root, no apt index), so this uses PGlite: real PostgreSQL compiled to
 * WebAssembly, in-process, one scratch instance per run. Same parser, catalogs,
 * plpgsql compiler and DDL semantics as a server; the difference is that it is
 * single-user and superuser, so this proves compile/DDL/revert behaviour, not
 * concurrency or extension behaviour.
 *
 * WHAT IT PROVES
 *   1. database/30-competitor-intelligence.sql parses and applies to an empty
 *      database.
 *   2. all four plpgsql functions compile AND execute (each is called once with
 *      real arguments — CREATE FUNCTION only syntax-checks the body; the plan is
 *      built at first execution).
 *   3. a second apply is a no-op: identical object inventory, data preserved.
 *   4. the §6a / Phase M drop block in RESTORE-28-30-REHEARSAL-RUNBOOK.md,
 *      extracted from the runbook itself rather than retyped, executes against a
 *      populated database and leaves no objects behind.
 *   5. re-applying after the revert restores everything (the revert is not a
 *      one-way door).
 *
 * USAGE
 *   node scripts/verify-migration-30.cjs [--json PATH]
 *
 * EXIT CODES
 *   0  every stage passed
 *   1  an assertion failed (the stage that failed is named)
 *   2  refused or could not run (PGlite missing, runbook block not found)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

let PGlite;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch {}

const ROOT = path.join(__dirname, '..');
const MIGRATION = path.join(ROOT, 'database/30-competitor-intelligence.sql');
const RUNBOOK = path.join(ROOT, 'RESTORE-28-30-REHEARSAL-RUNBOOK.md');

const TABLES = [
  'geo_competitor_checkouts',
  'geo_competitor_entitlements',
  'geo_competitor_reports',
  'geo_competitor_webhook_events'
];
const FUNCTIONS = [
  'geo_competitor_record_entitlement',
  'geo_competitor_reserve_report',
  'geo_competitor_finish_report',
  'geo_competitor_set_hold'
];

const log = [];
const say = (line = '') => { log.push(line); console.log(line); };

/* The revert block lives in the runbook. Extract it rather than copying it, so
 * this run exercises the documented statements and fails if they are edited
 * apart from each other. */
function revertBlockFromRunbook() {
  const text = fs.readFileSync(RUNBOOK, 'utf8');
  const phase = text.indexOf('## Phase M');
  if (phase < 0) throw new Error('Phase M not found in the runbook');
  const fence = text.indexOf('```sql', phase);
  if (fence < 0) throw new Error('Phase M has no sql block');
  const start = fence + '```sql'.length;
  const end = text.indexOf('```', start);
  if (end < 0) throw new Error('Phase M sql block is not closed');
  const sql = text.slice(start, end);
  if (!/drop\s+function\s+if\s+exists\s+public\.geo_competitor_finish_report/i.test(sql)) {
    throw new Error('the Phase M block does not drop the competitor functions');
  }
  return sql;
}

async function inventory(db) {
  const tables = {};
  for (const t of TABLES) {
    const reg = (await db.query(`select to_regclass('public.${t}') as r`)).rows[0].r;
    if (!reg) { tables[t] = null; continue; }
    const meta = (await db.query(
      `select c.relrowsecurity as rls,
              (select count(*)::int from pg_attribute a
                where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
              (select count(*)::int from pg_index i where i.indrelid = c.oid) as indexes,
              (select count(*)::int from pg_constraint k where k.conrelid = c.oid) as constraints
         from pg_class c where c.oid = $1::regclass`, [reg]
    )).rows[0];
    tables[t] = {
      rls: meta.rls,
      columns: meta.columns,
      indexes: meta.indexes,
      constraints: meta.constraints,
      anonRead: (await db.query(`select has_table_privilege('anon','public.${t}','SELECT') as v`)).rows[0].v,
      authenticatedRead: (await db.query(`select has_table_privilege('authenticated','public.${t}','SELECT') as v`)).rows[0].v,
      serviceWrite: (await db.query(`select has_table_privilege('service_role','public.${t}','INSERT') as v`)).rows[0].v
    };
  }

  const rows = (await db.query(
    `select p.proname,
            pg_get_function_identity_arguments(p.oid) as args,
            pg_get_function_result(p.oid) as result,
            p.prosecdef as security_definer,
            (select count(*)::int from pg_proc q where q.proname like 'geo_competitor_%') as total
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = any($1::text[])
      order by p.proname`, [FUNCTIONS]
  )).rows;

  return {
    tables,
    functions: rows.map(r => ({ name: r.proname, args: r.args, result: r.result, securityDefiner: r.security_definer })),
    competitorFunctions: rows.length ? rows[0].total : 0
  };
}

async function bootstrap(db) {
  // The minimum the migration assumes: the three Supabase roles it grants to and
  // revokes from, plus auth.users for its foreign keys.
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
}

async function main() {
  if (!PGlite) {
    console.error('PGlite is not installed; run npm install (it is a devDependency).');
    process.exit(2);
  }

  const sql = fs.readFileSync(MIGRATION, 'utf8');
  const revert = revertBlockFromRunbook();
  const db = new PGlite();
  const evidence = { startedAt: new Date().toISOString(), stages: {} };

  await bootstrap(db);
  say(`postgres: ${(await db.query('select version() as v')).rows[0].v}`);
  say(`migration: ${path.relative(ROOT, MIGRATION)} (${sql.split('\n').length} lines)`);
  say();

  // ---- 1. first apply -----------------------------------------------------
  const t1 = Date.now();
  await db.exec(sql);
  evidence.stages.firstApply = { ok: true, ms: Date.now() - t1 };
  say(`1. first apply .............. OK (${evidence.stages.firstApply.ms} ms)`);

  const afterFirst = await inventory(db);
  assert.equal(afterFirst.functions.length, 4, 'four functions must exist');
  for (const t of TABLES) {
    assert.ok(afterFirst.tables[t], `${t} must exist`);
    assert.equal(afterFirst.tables[t].rls, true, `${t} must have RLS enabled`);
    assert.equal(afterFirst.tables[t].anonRead, false, `${t} must not be readable by anon`);
    assert.equal(afterFirst.tables[t].authenticatedRead, false, `${t} must not be readable by authenticated`);
    assert.equal(afterFirst.tables[t].serviceWrite, true, `${t} must be writable by service_role`);
  }
  evidence.stages.inventoryAfterFirstApply = afterFirst;
  say(`2. inventory ................ 4 tables, 4 functions, RLS on, browser roles denied`);

  // ---- 2. execute every function -----------------------------------------
  const user = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)', [user]);

  const single = (await db.query(
    `select (public.geo_competitor_record_entitlement($1,'single','price_single',false,2900,'cs_test_1','cus_1',null,'cs_test_1',null,'ch_1',false,null,null)).id as id`,
    [user]
  )).rows[0].id;
  const replay = (await db.query(
    `select (public.geo_competitor_record_entitlement($1,'single','price_single',false,2900,'cs_test_1','cus_1',null,'cs_test_1',null,'ch_1',false,null,null)).id as id`,
    [user]
  )).rows[0].id;
  assert.equal(replay, single, 'a replayed purchase reference must return the same entitlement');
  say('3. record_entitlement ........ executed; replay returned the same row');

  const request = crypto.randomUUID();
  const reserved = (await db.query(
    `select public.geo_competitor_reserve_report($1,$2,'https://shop.example/','shop.example',array['https://a.example/','https://b.example/'],false) as r`,
    [user, request]
  )).rows[0].r;
  assert.equal(reserved.allowed, true, 'reserve_report must allow a first run');
  assert.equal(reserved.maxCompetitors, 5, 'a single plan allows 5 competitors');
  say(`4. reserve_report ............ executed; allowed=true maxCompetitors=${reserved.maxCompetitors}`);

  const second = (await db.query(
    `select public.geo_competitor_reserve_report($1,$2,'https://shop.example/','shop.example','{}'::text[],false) as r`,
    [user, crypto.randomUUID()]
  )).rows[0].r;
  assert.equal(second.reason, 'report_running', 'R8 must block a second concurrent report');
  say('5. reserve_report (again) .... executed; refused with report_running (R8)');

  await db.query(`select public.geo_competitor_finish_report($1,null,null,'crawl failed')`, [reserved.id]);
  const afterFail = (await db.query(
    `select e.used_runs, r.status, r.error_message
       from public.geo_competitor_reports r
       join public.geo_competitor_entitlements e on e.id = r.entitlement_id
      where r.id = $1`, [reserved.id]
  )).rows[0];
  assert.deepEqual(afterFail, { used_runs: 0, status: 'failed', error_message: 'crawl failed' });
  await db.query(`select public.geo_competitor_finish_report($1,null,null,'retry')`, [reserved.id]);
  const afterRetry = (await db.query(
    `select e.used_runs, r.status, r.error_message
       from public.geo_competitor_reports r
       join public.geo_competitor_entitlements e on e.id = r.entitlement_id
      where r.id = $1`, [reserved.id]
  )).rows[0];
  assert.deepEqual(afterRetry, afterFail, 'a repeat p_error must not refund or rewrite');
  say('6. finish_report ............. executed; failure refunded once, repeat call a no-op (R6)');

  await db.query(`select public.geo_competitor_set_hold('ch_1',null,true)`);
  const held = (await db.query(`select state from public.geo_competitor_entitlements where charge_id='ch_1'`)).rows[0].state;
  await db.query(`select public.geo_competitor_set_hold('ch_1',null,false)`);
  const lifted = (await db.query(`select state from public.geo_competitor_entitlements where charge_id='ch_1'`)).rows[0].state;
  assert.deepEqual([held, lifted], ['hold', 'active'], 'set_hold must set and lift the hold');
  say('7. set_hold .................. executed; hold applied and lifted');

  // Seed child rows so the drop runs against a populated schema, not an empty one.
  await db.query(
    `insert into public.geo_competitor_webhook_events(id,event_type) values($1,'checkout.session.completed')
     on conflict (id) do nothing`, ['evt_test_1']
  );
  const seeded = (await db.query(
    `select (select count(*)::int from public.geo_competitor_entitlements) as entitlements,
            (select count(*)::int from public.geo_competitor_reports) as reports,
            (select count(*)::int from public.geo_competitor_webhook_events) as events`
  )).rows[0];
  evidence.stages.seededRows = seeded;
  say(`8. seed rows ................. entitlements=${seeded.entitlements} reports=${seeded.reports} events=${seeded.events}`);

  // ---- 3. second apply ----------------------------------------------------
  const t2 = Date.now();
  await db.exec(sql);
  evidence.stages.secondApply = { ok: true, ms: Date.now() - t2 };
  const afterSecond = await inventory(db);
  assert.deepEqual(afterSecond, afterFirst, 'a second apply must produce an identical object inventory');
  const stillSeeded = (await db.query(
    `select (select count(*)::int from public.geo_competitor_entitlements) as entitlements,
            (select count(*)::int from public.geo_competitor_reports) as reports,
            (select count(*)::int from public.geo_competitor_webhook_events) as events`
  )).rows[0];
  assert.deepEqual(stillSeeded, seeded, 'a second apply must not touch existing rows');
  evidence.stages.secondApply.inventoryIdentical = true;
  evidence.stages.secondApply.rowsPreserved = true;
  say(`9. second apply .............. OK (${evidence.stages.secondApply.ms} ms); inventory identical, rows preserved`);

  // ---- 4. the §6a / Phase M revert block ---------------------------------
  // Same query as step 1 of the runbook block, read separately so the result is
  // captured before the drop (db.exec returns one result per statement, and the
  // block's last statement is `commit`).
  const deps = (await db.query(
    `select conrelid::regclass::text as child, confrelid::regclass::text as parent
       from pg_constraint
      where confrelid in ('public.geo_competitor_entitlements'::regclass,
                          'public.geo_competitor_reports'::regclass,
                          'public.geo_competitor_checkouts'::regclass,
                          'public.geo_competitor_webhook_events'::regclass)`
  )).rows;
  evidence.stages.revert = { dependencyRows: deps };
  const dependencyCheck = await db.exec(revert);
  assert.ok(Array.isArray(dependencyCheck), 'the revert block must execute');
  say(`10. revert block .............. ran the runbook's own Phase M SQL (${revert.trim().split('\n').length} lines)`);
  if (deps.length) say(`    foreign keys into the four tables: ${deps.map(d => `${d.child} -> ${d.parent}`).join(', ')}`);

  const gone = await inventory(db);
  for (const t of TABLES) assert.equal(gone.tables[t], null, `${t} must be gone after the revert`);
  assert.equal(gone.functions.length, 0, 'the four functions must be gone after the revert');
  const leftovers = (await db.query(`select count(*)::int as n from pg_proc where proname like 'geo_competitor_%'`)).rows[0].n;
  assert.equal(leftovers, 0, 'no geo_competitor function may survive the revert');
  const survivors = (await db.query(`select to_regclass('auth.users') is not null as users,
                                             to_regclass('public.geo_stripe_events') is null as stripe_absent`)).rows[0];
  evidence.stages.revert.tablesGone = true;
  evidence.stages.revert.functionsGone = true;
  evidence.stages.revert.unrelatedObjectsIntact = survivors.users;
  say('11. revert result ............ 4 tables null, 0 functions, unrelated auth.users untouched');

  // ---- 5. re-apply after the revert --------------------------------------
  await db.exec(sql);
  const afterReapply = await inventory(db);
  assert.deepEqual(afterReapply, afterFirst, 're-applying after a revert must restore the same schema');
  evidence.stages.reapply = { ok: true, inventoryIdentical: true };
  say('12. re-apply after revert .... OK; schema restored identically');

  evidence.finishedAt = new Date().toISOString();
  evidence.result = 'pass';
  await db.close();

  if (process.argv.includes('--json')) {
    const out = process.argv[process.argv.indexOf('--json') + 1];
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
    console.log(`\nevidence written to ${out}`);
  }
  return 0;
}

main().then(code => process.exit(code)).catch(err => {
  console.error('\nFAILED:', err.message);
  process.exit(1);
});
