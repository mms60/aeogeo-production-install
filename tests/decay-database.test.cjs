'use strict';
const {test} = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch {}

test('decay monitoring migration stores per-scan findings and a stable issue key', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
  for (const file of ['01-accounts.sql', '02-audit-limit.sql', '03-product-and-billing.sql', '04-checkout-locks.sql', '05-billing-review-and-holds.sql', '16-scan-allowances.sql', '17-recover-audit-jobs.sql', '18-approved-plan-allowances.sql', '19-platform-workspace.sql', '20-finding-verification.sql', '22-monitoring-scans.sql', '25-content-decay-monitoring.sql']) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../database', file), 'utf8'));
  }

  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1),($2)', [owner, other]);

  const [website] = (await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://decay.example/','decay.example') returning id", [owner])).rows;
  const [otherWebsite] = (await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Other','https://other.example/','other.example') returning id", [other])).rows;
  const [scan] = (await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','running','2026-11-01','decay-lock-1') returning id", [website.id])).rows;

  await t.test('scan_decay exists, has RLS and is closed to browser roles', async () => {
    const exists = (await db.query("select to_regclass('public.scan_decay') as table_name")).rows[0].table_name;
    assert.equal(exists, 'scan_decay');
    assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.scan_decay'::regclass")).rows[0].relrowsecurity, true);
    const privileges = (await db.query("select has_table_privilege('anon','public.scan_decay','SELECT') as anon_read,has_table_privilege('authenticated','public.scan_decay','INSERT') as auth_write,has_table_privilege('service_role','public.scan_decay','SELECT') as service_read")).rows[0];
    assert.deepEqual(privileges, {anon_read: false, auth_write: false, service_read: true});
  });

  await t.test('a decay finding is unique per scan and constrained to real severities and bands', async () => {
    await db.query("insert into public.scan_decay(scan_id,website_id,url,fingerprint,code,severity,band,title,detail,evidence,recommendation,page_score,age_days) values($1,$2,'https://decay.example/services','fp-1','outdated_data_copyright_year','medium','decayed','Copyright line names an earlier year','detail','© 2023','Update the year',88,50)", [scan.id, website.id]);
    await assert.rejects(db.query("insert into public.scan_decay(scan_id,website_id,url,fingerprint,code,severity,band,title) values($1,$2,'https://decay.example/services','fp-1','outdated_data_copyright_year','medium','decayed','dup')", [scan.id, website.id]), /duplicate key/);
    await assert.rejects(db.query("insert into public.scan_decay(scan_id,website_id,url,fingerprint,code,severity,band,title) values($1,$2,'https://decay.example/services','fp-2','x','medium','nonsense','t')", [scan.id, website.id]), /scan_decay_band_check/);
    await assert.rejects(db.query("insert into public.scan_decay(scan_id,website_id,url,fingerprint,code,severity,band,title) values($1,$2,'https://decay.example/services','fp-3','x','severe','stale','t')", [scan.id, website.id]), /scan_decay_severity_check/);
    await assert.rejects(db.query("insert into public.scan_decay(scan_id,website_id,url,fingerprint,code,severity,band,title,page_score) values($1,$2,'https://decay.example/services','fp-4','x','medium','decayed','t',101)", [scan.id, website.id]), /scan_decay_page_score_check/);
    const row = (await db.query('select url,band,page_score,age_days from public.scan_decay where fingerprint=$1', ['fp-1'])).rows[0];
    assert.deepEqual(row, {url: 'https://decay.example/services', band: 'decayed', page_score: 88, age_days: 50});
  });

  await t.test('issue_key gives scan issues one row per website and leaves audit issues unaffected', async () => {
    // Audit-imported issues carry no key, and any number of them may coexist.
    await db.query("insert into public.issues(website_id,title,severity) values($1,'Imported finding','high')", [website.id]);
    await db.query("insert into public.issues(website_id,title,severity) values($1,'Another imported finding','medium')", [website.id]);
    await db.query("insert into public.issues(website_id,title,severity,issue_key) values($1,'Decayed page','medium','fp-1')", [website.id]);
    await assert.rejects(db.query("insert into public.issues(website_id,title,severity,issue_key) values($1,'Decayed page again','medium','fp-1')", [website.id]), /duplicate key/);
    // The same fingerprint on a different website is a different issue.
    await db.query("insert into public.issues(website_id,title,severity,issue_key) values($1,'Decayed page','medium','fp-1')", [otherWebsite.id]);
    const count = (await db.query('select count(*)::int as n from public.issues where issue_key=$1', ['fp-1'])).rows[0].n;
    assert.equal(count, 2);
  });

  await t.test('deleting the website removes its decay rows', async () => {
    await db.query('delete from public.websites where id=$1', [website.id]);
    const remaining = (await db.query('select count(*)::int as n from public.scan_decay')).rows[0].n;
    assert.equal(remaining, 0);
  });
});
