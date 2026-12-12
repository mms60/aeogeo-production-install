'use strict';
// Integration test for database/28-competitor-intelligence.sql.
//
// Runs the migration itself in PostgreSQL (PGlite), then exercises the paths the
// Competitor Intelligence functions call: a monthly renewal must add its own
// allowance, a failed run must return exactly one run, an abandoned report must
// be swept (or it blocks every later report), and a refund hold must be liftable
// subscription-wide without stranding rows in 'hold'.
const {test} = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch {}

const MIGRATION = path.join(__dirname, '../database/28-competitor-intelligence.sql');
const MONTHLY_PRICE = 'price_1Ub0LgBIJX5f6WmhUcdLG4K7';
const SINGLE_PRICE = 'price_1Ub0LgBIJX5f6WmhPvKzFPLm';
const SUB = 'sub_competitor_test';
// Far-future periods keep the test independent of the day it runs.
const PERIOD_1 = ['2099-01-01T00:00:00Z', '2099-02-01T00:00:00Z'];
const PERIOD_2 = ['2099-02-01T00:00:00Z', '2099-03-01T00:00:00Z'];

test('competitor intelligence migration supports renewal, refund, stale sweep and hold', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = new PGlite();
  const owner = crypto.randomUUID();
  await db.exec(`
    create role anon;create role authenticated;create role service_role;
    create schema auth;create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
  `);
  // PGlite ships no pgcrypto contrib; Supabase has it and gen_random_uuid() is
  // built into PostgreSQL, so only that line is skipped for this test.
  await db.exec(fs.readFileSync(MIGRATION, 'utf8').replace(/create extension if not exists pgcrypto;/i, ''));
  await db.query('insert into auth.users(id) values($1)', [owner]);

  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const recordMonthly = ({reference, charge, intent, period}) => one(
    `select public.geo_competitor_record_entitlement(
       $1::uuid,'monthly',$2::text,false,4600,null,'cus_competitor',$3::text,
       $4::text,$5::text,$6::text,false,$7::timestamptz,$8::timestamptz) as r`,
    [owner, MONTHLY_PRICE, SUB, reference, intent, charge, period[0], period[1]]
  ).then(row => row.r);
  const reserve = (request, userId = owner) => one(
    `select public.geo_competitor_reserve_report($1::uuid,$2::uuid,'https://competitor.example',
       'competitor.example','["https://rival.example"]'::jsonb,false) as r`,
    [userId, request]
  ).then(row => row.r);
  const finish = (report, error) => one(
    'select public.geo_competitor_finish_report($1::uuid,$2::jsonb,$3::integer,$4::text) as r',
    [report, null, null, error]
  ).then(row => row.r);

  await t.test('the migration creates closed tables the service role can use', async () => {
    const table = await one("select to_regclass('public.geo_competitor_entitlements') as name");
    assert.equal(table.name, 'geo_competitor_entitlements');
    assert.equal((await one("select relrowsecurity from pg_class where oid='public.geo_competitor_reports'::regclass")).relrowsecurity, true);
    const privileges = await one(`select has_table_privilege('anon','public.geo_competitor_entitlements','SELECT') as anon_read,
      has_table_privilege('authenticated','public.geo_competitor_reports','INSERT') as auth_write,
      has_table_privilege('service_role','public.geo_competitor_entitlements','SELECT') as service_read`);
    assert.deepEqual(privileges, {anon_read: false, auth_write: false, service_read: true});
    const rpc = await one("select has_function_privilege('anon','public.geo_competitor_reserve_report(uuid,uuid,text,text,jsonb,boolean)','EXECUTE') as anon_exec");
    assert.equal(rpc.anon_exec, false);
  });

  await t.test('a monthly renewal adds a second row with its own three runs', async () => {
    const first = await recordMonthly({reference: 'in_competitor_1', charge: 'ch_competitor_1', intent: 'pi_competitor_1', period: PERIOD_1});
    const replay = await recordMonthly({reference: 'in_competitor_1', charge: 'ch_competitor_1', intent: 'pi_competitor_1', period: PERIOD_1});
    const renewal = await recordMonthly({reference: 'in_competitor_2', charge: 'ch_competitor_2', intent: 'pi_competitor_2', period: PERIOD_2});

    assert.equal(replay.id, first.id, 'the same invoice is idempotent');
    assert.notEqual(renewal.id, first.id, 'a renewal invoice is a new entitlement');
    const rows = (await db.query(
      'select subscription_id,plan,state,allowance_runs,used_runs from public.geo_competitor_entitlements order by period_start'
    )).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => [row.subscription_id, row.plan, row.state, row.allowance_runs]), [
      [SUB, 'monthly', 'active', 3],
      [SUB, 'monthly', 'active', 3]
    ]);
  });

  await t.test('a single purchase is idempotent across session, intent and charge', async () => {
    const bySession = await one(
      `select public.geo_competitor_record_entitlement($1::uuid,'single',$2::text,false,2600,
         'cs_competitor_1','cus_competitor',null,'cs_competitor_1','pi_single_1','ch_single_1',false,null,null) as r`,
      [owner, SINGLE_PRICE]
    ).then(row => row.r);
    const byCharge = await one(
      `select public.geo_competitor_record_entitlement($1::uuid,'single',$2::text,false,2600,
         null,null,null,null,'pi_single_1','ch_single_1',false,null,null) as r`,
      [owner, SINGLE_PRICE]
    ).then(row => row.r);
    assert.equal(byCharge.id, bySession.id);
  });

  await t.test('a failed run is returned exactly once and blocks no later report', async () => {
    const firstRequest = crypto.randomUUID();
    const reservation = await reserve(firstRequest);
    assert.equal(reservation.allowed, true);
    assert.equal(reservation.status, 'queued');
    assert.equal(reservation.maxCompetitors, 8, 'a monthly reservation reports the monthly competitor limit');

    const second = await reserve(crypto.randomUUID());
    assert.deepEqual([second.allowed, second.reason], [false, 'report_running']);

    const ent = await one('select entitlement_id from public.geo_competitor_reports where id=$1', [reservation.id]);
    assert.equal((await one('select used_runs from public.geo_competitor_entitlements where id=$1', [ent.entitlement_id])).used_runs, 1);

    assert.deepEqual(await finish(reservation.id, 'crawl failed'), {ok: true, status: 'failed'});
    assert.deepEqual(await finish(reservation.id, 'crawl failed'), {ok: false, reason: 'not_running'}, 'a second finish cannot refund twice');
    assert.equal((await one('select used_runs from public.geo_competitor_entitlements where id=$1', [ent.entitlement_id])).used_runs, 0);

    const retry = await reserve(crypto.randomUUID());
    assert.equal(retry.allowed, true, 'the refunded run can be used again');
  });

  await t.test('an abandoned queued report is swept and its run returned', async () => {
    await db.query("update public.geo_competitor_reports set status='completed' where status in ('queued','running')");
    const orphan = await one(
      `insert into public.geo_competitor_reports(user_id,entitlement_id,plan,request_id,target_url,target_domain,competitor_urls,status,created_at)
       select $1::uuid,id,plan,$2::uuid,'https://competitor.example','competitor.example','[]'::jsonb,'queued',now() - interval '20 minutes'
         from public.geo_competitor_entitlements where period_end > now() order by period_start limit 1
       returning id,entitlement_id`,
      [owner, crypto.randomUUID()]
    );
    await db.query('update public.geo_competitor_entitlements set used_runs=1 where id=$1', [orphan.entitlement_id]);

    const next = await reserve(crypto.randomUUID());
    assert.equal(next.allowed, true, 'the stuck report did not lock the account out');
    const swept = await one('select status,error_message from public.geo_competitor_reports where id=$1', [orphan.id]);
    assert.equal(swept.status, 'failed');
    assert.match(swept.error_message, /allowance was restored/);
    assert.equal((await one('select used_runs from public.geo_competitor_entitlements where id=$1', [orphan.entitlement_id])).used_runs, 0);
  });

  await t.test('a refund hold is subscription-wide and the release lifts all of it', async () => {
    await one("select public.geo_competitor_set_hold('ch_competitor_1',$1::text,true) as r", [SUB]);
    const held = (await db.query('select state from public.geo_competitor_entitlements where subscription_id=$1', [SUB])).rows;
    assert.equal(held.length, 2);
    assert.ok(held.every(row => row.state === 'hold'), 'every period row is held');

    await one("select public.geo_competitor_set_hold('ch_competitor_1',null,false) as r");
    const released = (await db.query('select state from public.geo_competitor_entitlements where subscription_id=$1', [SUB])).rows;
    assert.ok(released.every(row => row.state === 'active'), 'a charge-only release lifts the subscription-wide hold');
  });

  await t.test('a lapsed period is neither held nor left blocking', async () => {
    // Close the report from the previous subtest so the next reservation is decided
    // by entitlement state alone.
    await db.query("update public.geo_competitor_reports set status='completed' where status in ('queued','running')");
    await db.query("update public.geo_competitor_entitlements set period_start='2020-01-01Z',period_end='2020-02-01Z',used_runs=0,state='active' where period_end > now()");
    await db.query("update public.geo_competitor_entitlements set used_runs=allowance_runs where plan='single'");
    await one("select public.geo_competitor_set_hold(null,$1::text,true) as r", [SUB]);
    const lapsed = (await db.query("select state from public.geo_competitor_entitlements where period_end <= now()")).rows;
    assert.ok(lapsed.every(row => row.state !== 'hold'), 'a hold cannot revive an expired period');

    await one("select public.geo_competitor_set_hold('ch_competitor_1',null,false) as r");
    const stranded = await one("select count(*)::int as n from public.geo_competitor_entitlements where subscription_id=$1 and state='hold'", [SUB]);
    assert.equal(stranded.n, 0, 'no row is stranded on hold after release');

    // With only lapsed rows left, the answer is "buy again", never "billing hold".
    const refused = await reserve(crypto.randomUUID());
    assert.equal(refused.allowed, false);
    assert.equal(refused.reason, 'competitor_limit_exceeded');
  });
});
