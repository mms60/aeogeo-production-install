'use strict';
const {test} = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch {}

async function freshDb() {
  const db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);`);
  await db.exec(fs.readFileSync(path.join(__dirname, '../database/30-competitor-intelligence.sql'), 'utf8'));
  return db;
}

test('competitor intelligence finish_report refunds one failure exactly once', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = await freshDb();

  const owner = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)', [owner]);

  const entitlement = async (usedRuns, reference) => (await db.query(
    "insert into public.geo_competitor_entitlements(user_id,plan,price_id,amount,allowance_runs,used_runs,max_competitors,reference) values($1,'monthly','price_monthly',2900,3,$2,8,$3) returning id",
    [owner, usedRuns, reference]
  )).rows[0].id;

  const report = async (entitlementId, status, extra = {}) => (await db.query(
    `insert into public.geo_competitor_reports(user_id,entitlement_id,request_id,plan,target_url,target_domain,status,report,page_count)
     values($1,$2,$3,'monthly','https://shop.example/','shop.example',$4,$5,$6) returning id`,
    [owner, entitlementId, crypto.randomUUID(), status, extra.report ?? null, extra.pageCount ?? null]
  )).rows[0].id;

  const usedRuns = async id => (await db.query('select used_runs from public.geo_competitor_entitlements where id=$1', [id])).rows[0].used_runs;

  await t.test('a failed run is refunded, and a repeat p_error refunds nothing', async () => {
    // Two runs used: this failed report's, plus one belonging to another report
    // that is still in flight. Starting from a single run would hide a double
    // refund behind the greatest(used_runs - 1, 0) floor, so the second run is
    // what a retried p_error would steal.
    const ent = await entitlement(2, 'in_refund_once');
    const rep = await report(ent, 'running');

    await db.query('select public.geo_competitor_finish_report($1,null,null,$2)', [rep, 'crawl failed']);
    assert.equal(await usedRuns(ent), 1, 'the first p_error must return exactly the consumed run');

    const first = (await db.query('select status,error_message,completed_at from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.equal(first.status, 'failed');

    // A retried invocation (Netlify timeout, manual re-dispatch) must be a no-op.
    await db.query('select public.geo_competitor_finish_report($1,null,null,$2)', [rep, 'retry']);
    assert.equal(await usedRuns(ent), 1, 'a second p_error must not refund a second run');

    const second = (await db.query('select status,error_message,completed_at from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.deepEqual(second, first, 'the repeat call must not rewrite the stored failure');
    assert.equal(second.error_message, 'crawl failed');
  });

  await t.test('used_runs can never be pushed below zero by repeated failures', async () => {
    const ent = await entitlement(0, 'in_floor');
    const rep = await report(ent, 'queued');
    await db.query("select public.geo_competitor_finish_report($1,null,null,'boom')", [rep]);
    await db.query("select public.geo_competitor_finish_report($1,null,null,'boom again')", [rep]);
    assert.equal(await usedRuns(ent), 0);
  });

  await t.test('an error after completion leaves the completed report and the allowance untouched', async () => {
    const ent = await entitlement(2, 'in_completed_first');
    const payload = JSON.stringify({ summary: 'kept' });
    const rep = await report(ent, 'completed', { report: payload, pageCount: 4 });

    await db.query("select public.geo_competitor_finish_report($1,null,null,'late failure')", [rep]);

    assert.equal(await usedRuns(ent), 2, 'a terminal report must never be refunded');
    const row = (await db.query('select status,report,page_count,error_message from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.deepEqual(row, { status: 'completed', report: { summary: 'kept' }, page_count: 4, error_message: null });
  });

  await t.test('late p_data after a failure cannot complete the refunded report', async () => {
    // The timeout ordering: the run fails and is refunded, then the crawl's data
    // arrives. Completing the row here would hand out a report whose run was
    // already returned, so the success path has to be guarded like the refund.
    const ent = await entitlement(2, 'in_late_data');
    const rep = await report(ent, 'running');

    await db.query("select public.geo_competitor_finish_report($1,null,null,'crawl failed')", [rep]);
    assert.equal(await usedRuns(ent), 1, 'the failure must refund its run first');
    const failed = (await db.query('select status,report,page_count,error_message,completed_at from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.equal(failed.status, 'failed');

    await db.query('select public.geo_competitor_finish_report($1,$2::jsonb,7,null)', [rep, JSON.stringify({summary: 'late'})]);

    assert.equal(await usedRuns(ent), 1, 'late data must neither consume nor refund a run');
    const after = (await db.query('select status,report,page_count,error_message,completed_at from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.deepEqual(after, failed, 'the refunded failure must not be reopened by late data');
    assert.equal(after.status, 'failed');
    assert.equal(after.report, null, 'no report may be stored for a run that was refunded');
  });

  await t.test('a queued report still completes, and a repeated success keeps the first outcome', async () => {
    const ent = await entitlement(2, 'in_success_once');
    const rep = await report(ent, 'queued');

    await db.query('select public.geo_competitor_finish_report($1,$2::jsonb,5,null)', [rep, JSON.stringify({summary: 'first'})]);
    assert.equal(await usedRuns(ent), 2, 'completing a report does not touch the allowance');
    const first = (await db.query('select status,report,page_count,error_message from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.deepEqual(first, { status: 'completed', report: { summary: 'first' }, page_count: 5, error_message: null });

    await db.query('select public.geo_competitor_finish_report($1,$2::jsonb,9,null)', [rep, JSON.stringify({summary: 'second'})]);
    const second = (await db.query('select status,report,page_count,error_message from public.geo_competitor_reports where id=$1', [rep])).rows[0];
    assert.deepEqual(second, first, 'a repeated success must not rewrite the stored outcome');
  });

  await t.test('an unknown report id is a silent no-op', async () => {
    const ent = await entitlement(1, 'in_unknown_report');
    await db.query("select public.geo_competitor_finish_report($1,null,null,'nobody')", [crypto.randomUUID()]);
    assert.equal(await usedRuns(ent), 1);
  });
});

test('competitor intelligence spends the soonest-expiring run first and reports a hold before a running job', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = await freshDb();
  const owner = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)', [owner]);

  // createdAt is passed explicitly so R5's ordering can be controlled; a null
  // falls back to now().
  const grant = async (plan, reference, {usedRuns = 0, periodEnd = null, createdAt = null, state = 'active'} = {}) => (await db.query(
    `insert into public.geo_competitor_entitlements
       (user_id,plan,price_id,amount,allowance_runs,used_runs,max_competitors,reference,period_end,created_at,state)
     values($1,$2,'price_x',2900,$3,$4,$5,$6,$7::timestamptz,coalesce($8::timestamptz, now()),$9)
     returning id`,
    [owner, plan, plan === 'monthly' ? 3 : 1, usedRuns, plan === 'monthly' ? 8 : 5, reference, periodEnd, createdAt, state]
  )).rows[0].id;

  const used = async id => (await db.query('select used_runs from public.geo_competitor_entitlements where id=$1', [id])).rows[0].used_runs;
  const reserve = async (request) => (await db.query(
    `select public.geo_competitor_reserve_report($1,$2,'https://shop.example/','shop.example','{}'::text[],false) as r`,
    [owner, request]
  )).rows[0].r;

  // Oldest single (never expires) plus two monthly rows; the nearest period_end
  // belongs to the newest of the three.
  const single = await grant('single', 'in_single_old', {createdAt: new Date(Date.now() - 2 * 864e5).toISOString()});
  const expiresSoon = await grant('monthly', 'in_monthly_soon', {periodEnd: new Date(Date.now() + 10 * 864e5).toISOString(), createdAt: new Date(Date.now() - 864e5).toISOString()});
  const expiresLate = await grant('monthly', 'in_monthly_late', {periodEnd: new Date(Date.now() + 40 * 864e5).toISOString()});

  await t.test('R5: the monthly row with the nearest period_end is spent before the older single', async () => {
    const first = await reserve(crypto.randomUUID());
    assert.equal(first.allowed, true);
    assert.deepEqual(
      { single: await used(single), soon: await used(expiresSoon), late: await used(expiresLate) },
      { single: 0, soon: 1, late: 0 },
      'the expiring run must be spent first, and the single must be kept'
    );

    // Clear the running report and spend again: still the soonest-expiring row.
    await db.query("update public.geo_competitor_reports set status='failed' where id=$1", [first.id]);
    const second = await reserve(crypto.randomUUID());
    assert.equal(second.allowed, true);
    assert.equal(await used(expiresSoon), 2, 'the same expiring row is spent until it runs out');
    assert.equal(await used(expiresLate), 0);
    assert.equal(await used(single), 0);
  });

  await t.test('R5: once the expiring row is exhausted the later monthly row is spent next', async () => {
    await db.query("update public.geo_competitor_reports set status='failed' where status in ('queued','running')");
    const third = await reserve(crypto.randomUUID());
    assert.equal(third.allowed, true);
    assert.equal(await used(expiresSoon), 3);
    await db.query("update public.geo_competitor_reports set status='failed' where status in ('queued','running')");
    const fourth = await reserve(crypto.randomUUID());
    assert.equal(fourth.allowed, true);
    assert.equal(await used(expiresLate), 1, 'the later-expiring monthly row is next');
    assert.equal(await used(single), 0, 'the non-expiring single is still kept');
  });

  await t.test('R10: a hold outranks the running-job check when both apply', async () => {
    // Leave a queued report in place, then put the account on hold: both reasons
    // are true at once, and the durable one must be reported.
    await db.query("update public.geo_competitor_entitlements set state='hold' where id=$1", [expiresLate]);
    const both = await reserve(crypto.randomUUID());
    assert.equal(both.allowed, false);
    assert.equal(both.reason, 'billing_hold', 'R10: the hold is reported ahead of report_running');

    // Lift the hold and the same request reports the transient blocker instead.
    await db.query("update public.geo_competitor_entitlements set state='active' where id=$1", [expiresLate]);
    const noHold = await reserve(crypto.randomUUID());
    assert.equal(noHold.allowed, false);
    assert.equal(noHold.reason, 'report_running', 'R8 still applies once the hold is lifted');
  });
});
