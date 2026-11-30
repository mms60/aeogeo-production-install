'use strict';
const {test} = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch {}

test('technical health migration stores one fact row per scan page and stays service-only', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
  for (const file of ['01-accounts.sql', '02-audit-limit.sql', '03-product-and-billing.sql', '04-checkout-locks.sql', '05-billing-review-and-holds.sql', '16-scan-allowances.sql', '17-recover-audit-jobs.sql', '18-approved-plan-allowances.sql', '19-platform-workspace.sql', '20-finding-verification.sql', '22-monitoring-scans.sql', '26-page-content-hashes.sql', '27-technical-health-monitoring.sql']) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../database', file), 'utf8'));
  }

  const owner = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)', [owner]);
  const [website] = (await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://health.example/','health.example') returning id", [owner])).rows;
  const [scan] = (await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key,finished_at) values($1,'monitor','done','2026-11-01','health-lock-1',now()) returning id", [website.id])).rows;

  await t.test('scan_health exists, has RLS and is closed to browser roles', async () => {
    assert.equal((await db.query("select to_regclass('public.scan_health') as table_name")).rows[0].table_name, 'scan_health');
    assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.scan_health'::regclass")).rows[0].relrowsecurity, true);
    const privileges = (await db.query("select has_table_privilege('anon','public.scan_health','SELECT') as anon_read,has_table_privilege('authenticated','public.scan_health','INSERT') as auth_write,has_table_privilege('service_role','public.scan_health','SELECT') as service_read")).rows[0];
    assert.deepEqual(privileges, {anon_read: false, auth_write: false, service_read: true});
  });

  await t.test('facts are stored per page, with schema types as an array', async () => {
    await db.query("insert into public.scan_health(scan_id,website_id,url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,jsonld_blocks,jsonld_invalid,schema_types,images,images_missing_alt) values($1,$2,'https://health.example/',true,true,true,true,false,true,true,1,0,$3,2,1)", [scan.id, website.id, ['Article', 'FAQPage']]);
    const row = (await db.query('select noindex,schema_types,images_missing_alt from public.scan_health where scan_id=$1', [scan.id])).rows[0];
    assert.equal(row.noindex, false);
    assert.deepEqual(row.schema_types, ['Article', 'FAQPage']);
    assert.equal(row.images_missing_alt, 1);
  });

  await t.test('a URL is recorded once per scan and counts cannot be negative', async () => {
    await assert.rejects(db.query("insert into public.scan_health(scan_id,website_id,url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present) values($1,$2,'https://health.example/',true,true,true,true,false,true,true)", [scan.id, website.id]), /duplicate key/);
    await assert.rejects(db.query("insert into public.scan_health(scan_id,website_id,url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,jsonld_invalid) values($1,$2,'https://health.example/b',true,true,true,true,false,true,true,-1)", [scan.id, website.id]), /scan_health_jsonld_invalid_check/);
  });

  await t.test('deleting the website removes its health rows', async () => {
    await db.query('delete from public.websites where id=$1', [website.id]);
    assert.equal((await db.query('select count(*)::int as n from public.scan_health')).rows[0].n, 0);
  });
});
