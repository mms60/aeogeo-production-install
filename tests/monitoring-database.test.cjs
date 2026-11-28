'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

test('monitoring migration adds scans, results and comparisons closed to browser roles',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
 for(const f of ['01-accounts.sql','02-audit-limit.sql','03-product-and-billing.sql','04-checkout-locks.sql','05-billing-review-and-holds.sql','16-scan-allowances.sql','17-recover-audit-jobs.sql','18-approved-plan-allowances.sql','19-platform-workspace.sql','20-finding-verification.sql','22-monitoring-scans.sql'])await db.exec(fs.readFileSync(path.join(__dirname,'../database',f),'utf8'));

 const owner=crypto.randomUUID(),other=crypto.randomUUID();
 await db.query('insert into auth.users(id) values($1),($2)',[owner,other]);

 await t.test('tables exist, have RLS enabled and only the service role may touch them',async()=>{
  const tables=(await db.query("select table_name from information_schema.tables where table_schema='public' and table_name=any($1) order by table_name",[['scan_comparisons','scan_results','scans']])).rows.map(r=>r.table_name);
  assert.deepEqual(tables,['scan_comparisons','scan_results','scans']);
  for(const table of ['scans','scan_results','scan_comparisons']){
   assert.equal((await db.query("select relrowsecurity from pg_class where oid='public."+table+"'::regclass")).rows[0].relrowsecurity,true,table+' has RLS');
  }
  for(const role of ['anon','authenticated']){
   const r=(await db.query("select has_table_privilege($1,'public.scans','SELECT') as scans,has_table_privilege($1,'public.scan_results','SELECT') as results,has_table_privilege($1,'public.scan_comparisons','SELECT') as comparisons,has_table_privilege($1,'public.scans','INSERT') as insert",[role])).rows[0];
   assert.deepEqual(r,{scans:false,results:false,comparisons:false,insert:false});
  }
  assert.equal((await db.query("select has_table_privilege('service_role','public.scans','SELECT') as can")).rows[0].can,true);
 });

 await t.test('job_lock_key is unique and one scan may be active per website',async()=>{
  const [website]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://scan.example/','scan.example') returning id",[owner]).then(r=>r.rows);
  assert.ok(website.id);
  await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','queued','2026-11-01','lock-1')",[website.id]);
  await assert.rejects(db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','queued','2026-11-01','lock-1')",[website.id]),/duplicate key/);
  await assert.rejects(db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','queued','2026-11-01','lock-2')",[website.id]),/duplicate key/,'second active scan is refused');
  await db.query("update public.scans set status='failed',finished_at=now() where job_lock_key='lock-1'");
  await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','queued','2026-11-01','lock-2')",[website.id]);
 });

 await t.test('scan results are unique per scan and comparisons are one per scan',async()=>{
  const scanRow=(await db.query("select id from public.scans where job_lock_key='lock-2'")).rows[0];
  await db.query("insert into public.scan_results(scan_id,fingerprint,payload) values($1,'fp-1','{\"title\":\"Parseable JSON-LD\"}'::jsonb)",[scanRow.id]);
  await assert.rejects(db.query("insert into public.scan_results(scan_id,fingerprint) values($1,'fp-1')",[scanRow.id]),/duplicate key/);
  await db.query("insert into public.scan_comparisons(scan_id,newly_detected,resolved,recurring) values($1,array['fp-1'],array['fp-old'],array[]::text[])",[scanRow.id]);
  await assert.rejects(db.query("insert into public.scan_comparisons(scan_id) values($1)",[scanRow.id]),/duplicate key/);
  const row=(await db.query("select newly_detected,resolved,recurring from public.scan_comparisons where scan_id=$1",[scanRow.id])).rows[0];
  assert.deepEqual(row,{newly_detected:['fp-1'],resolved:['fp-old'],recurring:[]});
 });

 await t.test('a done scan must record when it finished',async()=>{
  const [website]=await db.query("select id from public.websites where owner_id=$1",[owner]).then(r=>r.rows);
  await assert.rejects(db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','done','2026-11-01','lock-3')",[website.id]),/scans_done_requires_finish/);
 });

 await t.test('deleting a website cascades to scans, results and comparisons',async()=>{
  const [website]=await db.query("select id from public.websites where owner_id=$1",[owner]).then(r=>r.rows);
  await db.query('delete from public.websites where id=$1',[website.id]);
  const counts=(await db.query("select (select count(*)::int from public.scans where website_id=$1) as scans,(select count(*)::int from public.scan_results) as results,(select count(*)::int from public.scan_comparisons) as comparisons",[website.id])).rows[0];
  assert.deepEqual(counts,{scans:0,results:0,comparisons:0});
 });

 await t.test('another owner cannot see the first owner rows through the service queries',async()=>{
  const [mine]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Other','https://other.example/','other.example') returning id",[owner]).then(r=>r.rows);
  await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key) values($1,'monitor','queued','2026-11-01','lock-4')",[mine.id]);
  const otherWebsites=(await db.query('select id from public.websites where owner_id=$1',[other])).rows;
  assert.equal(otherWebsites.length,0);
  const visible=(await db.query('select id from public.scans where website_id in (select id from public.websites where owner_id=$1)',[other])).rows;
  assert.equal(visible.length,0);
 });

 await db.close();
});
