'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

test('workspace migration imports saved audits without exposing tables to browser roles',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
 for(const f of ['01-accounts.sql','02-audit-limit.sql','03-product-and-billing.sql','04-checkout-locks.sql','05-billing-review-and-holds.sql','16-scan-allowances.sql','17-recover-audit-jobs.sql','18-approved-plan-allowances.sql','19-platform-workspace.sql','20-finding-verification.sql'])await db.exec(fs.readFileSync(path.join(__dirname,'../database',f),'utf8'));

 const report=JSON.parse(fs.readFileSync(path.join(__dirname,'../site/assets/sample-report.json'),'utf8'));
 const owner=crypto.randomUUID(),other=crypto.randomUUID();
 await db.query('insert into auth.users(id) values($1),($2)',[owner,other]);
 await db.query("insert into public.geo_domains(user_id,hostname) values($1,'sample.example')",[owner]);
 await db.query("insert into public.geo_domains(user_id,hostname) values($1,'empty.example')",[other]);
 await db.query("insert into public.geo_jobs(user_id,request_id,target_url,hostname,status,credit_source,reserved_pages,page_count,report,finished_at) values($1,$2,$3,$4,'completed','free',25,$5,$6::jsonb,now())",[owner,crypto.randomUUID(),'https://sample.example/', 'sample.example', report.pageCount, JSON.stringify(report)]);

 await t.test('schema is additive, enabled for service role and closed to browser roles',async()=>{
  const tables=(await db.query("select table_name from information_schema.tables where table_schema='public' and table_name=any($1) order by table_name",[['websites','audit_runs','findings','issues','activity','verification_runs']])).rows.map(r=>r.table_name);
  assert.deepEqual(tables,['activity','audit_runs','findings','issues','verification_runs','websites']);
  for(const role of ['anon','authenticated']){
   const r=(await db.query("select has_table_privilege($1,'public.websites','SELECT') as websites,has_table_privilege($1,'public.issues','SELECT') as issues,has_table_privilege($1,'public.verification_runs','SELECT') as verification,has_function_privilege($1,'public.workspace_import_completed_jobs(uuid)','EXECUTE') as execute",[role])).rows[0];
   assert.deepEqual(r,{websites:false,issues:false,verification:false,execute:false});
  }
  assert.equal((await db.query("select has_table_privilege('service_role','public.verification_runs','SELECT') as can")).rows[0].can,true);
  const rls=(await db.query("select relrowsecurity from pg_class where oid='public.issues'::regclass")).rows[0].relrowsecurity;
  assert.equal(rls,true);
 });

 await t.test('completed audit becomes a website, audit run, findings and Action Center issues',async()=>{
  const result=(await db.query('select public.workspace_import_completed_jobs($1) as r',[owner])).rows[0].r;
  assert.equal(result.auditsImported,1);
  assert.equal(result.issuesCreated,report.fixes.length);
  const counts=(await db.query("select (select count(*)::int from public.websites where owner_id=$1) as websites,(select count(*)::int from public.audit_runs where website_id in (select id from public.websites where owner_id=$1)) as audits,(select count(*)::int from public.findings where website_id in (select id from public.websites where owner_id=$1)) as findings,(select count(*)::int from public.issues where website_id in (select id from public.websites where owner_id=$1)) as issues",[owner])).rows[0];
  assert.deepEqual(counts,{websites:1,audits:1,findings:report.fixes.length,issues:report.fixes.length});
  const issue=(await db.query('select title,severity,status,verification,recommended_tool from public.issues where website_id in (select id from public.websites where owner_id=$1) order by title limit 1',[owner])).rows[0];
  assert.equal(issue.status,'new');
  assert.equal(issue.verification,'unverified');
  assert.ok(['critical','high','medium','low'].includes(issue.severity));
  assert.ok(issue.recommended_tool);
  assert.ok((await db.query("select count(*)::int as n from public.issues where recommended_tool='schema_studio'")).rows[0].n>0,'entity recommendations link to Schema Studio');
 });

 await t.test('verification runs are closed to browser roles and allow one active run per issue',async()=>{
  assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.verification_runs'::regclass")).rows[0].relrowsecurity,true);
  const index=(await db.query("select indexdef from pg_indexes where indexname='verification_runs_one_active'")).rows[0];
  assert.match(index.indexdef,/UNIQUE/);
  assert.match(index.indexdef,/queued/);
  assert.match(index.indexdef,/running/);
  const issue=(await db.query("select id,website_id from public.issues where website_id in (select id from public.websites where owner_id=$1) limit 1",[owner])).rows[0];
  await db.query("insert into public.verification_runs(issue_id,website_id,status) values($1,$2,'queued')",[issue.id,issue.website_id]);
  await assert.rejects(db.query("insert into public.verification_runs(issue_id,website_id,status) values($1,$2,'queued')",[issue.id,issue.website_id]));
  await db.query("update public.verification_runs set status='failed' where issue_id=$1 and status='queued'",[issue.id]);
  await db.query("insert into public.verification_runs(issue_id,website_id,status) values($1,$2,'queued')",[issue.id,issue.website_id]);
 });

 await t.test('re-import is idempotent and preserves an existing issue status',async()=>{
  const issue=(await db.query('select id from public.issues where website_id in (select id from public.websites where owner_id=$1) order by title limit 1',[owner])).rows[0];
  await db.query("update public.issues set status='in_progress' where id=$1",[issue.id]);
  const again=(await db.query('select public.workspace_import_completed_jobs($1) as r',[owner])).rows[0].r;
  assert.deepEqual(again,{auditsImported:0,issuesCreated:0});
  assert.equal((await db.query('select status from public.issues where id=$1',[issue.id])).rows[0].status,'in_progress');
  assert.equal((await db.query("select count(*)::int as n from public.issues where website_id in (select id from public.websites where owner_id=$1)",[owner])).rows[0].n,report.fixes.length);
 });

 await t.test('second owner gets only their own domain and no imported audit',async()=>{
  const result=(await db.query('select public.workspace_import_completed_jobs($1) as r',[other])).rows[0].r;
  assert.deepEqual(result,{auditsImported:0,issuesCreated:0});
  const counts=(await db.query("select (select count(*)::int from public.websites where owner_id=$1) as websites,(select count(*)::int from public.audit_runs where website_id in (select id from public.websites where owner_id=$1)) as audits",[other])).rows[0];
  assert.deepEqual(counts,{websites:1,audits:0});
 });

 await t.test('issue status enum exposes the full lifecycle',async()=>{
  const statuses=(await db.query("select e.enumlabel from pg_enum e join pg_type t on t.oid=e.enumtypid where t.typname='issue_status' order by e.enumsortorder")).rows.map(r=>r.enumlabel);
  assert.deepEqual(statuses,['new','in_progress','completed','needs_rechecking','resolved','reopened']);
 });
 await db.close();
});
