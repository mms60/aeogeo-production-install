'use strict';
const {test} = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
let PGlite;
try { ({PGlite} = require('@electric-sql/pglite')); } catch {}

test('page hash migration stores one row per scan page and records crawl completeness', {skip: !PGlite && 'Install dev dependencies for the PostgreSQL integration test.'}, async t => {
  const db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
  for (const file of ['01-accounts.sql', '02-audit-limit.sql', '03-product-and-billing.sql', '04-checkout-locks.sql', '05-billing-review-and-holds.sql', '16-scan-allowances.sql', '17-recover-audit-jobs.sql', '18-approved-plan-allowances.sql', '19-platform-workspace.sql', '20-finding-verification.sql', '22-monitoring-scans.sql', '26-page-content-hashes.sql']) {
    await db.exec(fs.readFileSync(path.join(__dirname, '../database', file), 'utf8'));
  }

  const owner = crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)', [owner]);
  const [website] = (await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://pages.example/','pages.example') returning id", [owner])).rows;
  const [first] = (await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key,crawl_complete,finished_at) values($1,'monitor','done','2026-11-01','pages-lock-1',true,now()) returning id", [website.id])).rows;
  const [second] = (await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key,finished_at) values($1,'monitor','done','2026-11-02','pages-lock-2',now()) returning id", [website.id])).rows;

  await t.test('scan_pages exists, has RLS and is closed to browser roles', async () => {
    assert.equal((await db.query("select to_regclass('public.scan_pages') as table_name")).rows[0].table_name, 'scan_pages');
    assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.scan_pages'::regclass")).rows[0].relrowsecurity, true);
    const privileges = (await db.query("select has_table_privilege('anon','public.scan_pages','SELECT') as anon_read,has_table_privilege('authenticated','public.scan_pages','INSERT') as auth_write,has_table_privilege('service_role','public.scan_pages','SELECT') as service_read")).rows[0];
    assert.deepEqual(privileges, {anon_read: false, auth_write: false, service_read: true});
  });

  await t.test('crawl_complete defaults to unknown and can be recorded per scan', async () => {
    assert.equal((await db.query('select crawl_complete from public.scans where id=$1', [first.id])).rows[0].crawl_complete, true);
    assert.equal((await db.query('select crawl_complete from public.scans where id=$1', [second.id])).rows[0].crawl_complete, null);
    await db.query('update public.scans set crawl_complete=false where id=$1', [second.id]);
    assert.equal((await db.query('select crawl_complete from public.scans where id=$1', [second.id])).rows[0].crawl_complete, false);
  });

  await t.test('a scan records the URLs it skipped without making itself incomplete', async () => {
    assert.equal((await db.query('select skipped_urls from public.scans where id=$1', [first.id])).rows[0].skipped_urls, null);
    await db.query('update public.scans set skipped_urls=$2 where id=$1', [first.id, ['https://pages.example/private', 'https://pages.example/large']]);
    const row = (await db.query('select crawl_complete,skipped_urls from public.scans where id=$1', [first.id])).rows[0];
    assert.equal(row.crawl_complete, true, 'a skip does not clear completeness');
    assert.deepEqual(row.skipped_urls, ['https://pages.example/private', 'https://pages.example/large']);
  });

  await t.test('one page row per scan and URL, with a valid word count', async () => {
    await db.query("insert into public.scan_pages(scan_id,website_id,url,content_hash,title,word_count) values($1,$2,'https://pages.example/','hash-1','Home',120)", [first.id, website.id]);
    await assert.rejects(db.query("insert into public.scan_pages(scan_id,website_id,url,content_hash) values($1,$2,'https://pages.example/','hash-2')", [first.id, website.id]), /duplicate key/);
    await assert.rejects(db.query("insert into public.scan_pages(scan_id,website_id,url,content_hash,word_count) values($1,$2,'https://pages.example/a','hash-3',-1)", [first.id, website.id]), /scan_pages_word_count_check/);
    // The same URL in a later scan is a different row, which is what the diff reads.
    await db.query("insert into public.scan_pages(scan_id,website_id,url,content_hash,title,word_count) values($1,$2,'https://pages.example/','hash-9','Home updated',130)", [second.id, website.id]);
    assert.equal((await db.query('select count(*)::int as n from public.scan_pages where url=$1', ['https://pages.example/'])).rows[0].n, 2);
  });

  await t.test('deleting the website removes its page rows', async () => {
    await db.query('delete from public.websites where id=$1', [website.id]);
    assert.equal((await db.query('select count(*)::int as n from public.scan_pages')).rows[0].n, 0);
  });
});
