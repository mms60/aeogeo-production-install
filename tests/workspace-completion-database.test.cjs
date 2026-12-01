'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

test('workspace completion migration adds cadence, revisions, signals and compatibility views',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const db=new PGlite();
 await db.exec('create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;');
 const files=['01-accounts.sql','02-audit-limit.sql','03-product-and-billing.sql','04-checkout-locks.sql','05-billing-review-and-holds.sql','16-scan-allowances.sql','17-recover-audit-jobs.sql','18-approved-plan-allowances.sql','19-platform-workspace.sql','20-finding-verification.sql','22-monitoring-scans.sql','23-monthly-summaries.sql','25-content-decay-monitoring.sql','26-page-content-hashes.sql','27-technical-health-monitoring.sql','28-workspace-completion.sql','29-import-source.sql'];
 const migration=name=>fs.readFileSync(path.join(__dirname,'../database',name),'utf8');
 for(const file of files)await db.exec(migration(file));
 // 28 and 29 are safe to re-run over their own objects and data.
 for(const file of ['28-workspace-completion.sql','29-import-source.sql'])await db.exec(migration(file));

 const owner=crypto.randomUUID();
 await db.query('insert into auth.users(id) values($1)',[owner]);
 await db.query("update public.geo_plan_catalog set approved=true where id='starter'");
 const [website]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://complete.example/','complete.example') returning id",[owner]).then(result=>result.rows);
 const [scan]=await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key,finished_at) values($1,'monitor','done','2026-12-01','complete-1',now()) returning id",[website.id]).then(result=>result.rows);

 await t.test('cadence defaults to auto and rejects an invented value',async()=>{
  const row=(await db.query('select monitoring_cadence from public.notification_prefs where user_id=$1',[owner])).rows[0];
  assert.equal(row,undefined);
  await db.query('insert into public.notification_prefs(user_id) values($1)',[owner]);
  assert.equal((await db.query('select monitoring_cadence from public.notification_prefs where user_id=$1',[owner])).rows[0].monitoring_cadence,'auto');
  await assert.rejects(db.query("update public.notification_prefs set monitoring_cadence='hourly' where user_id=$1",[owner]),/notification_prefs_monitoring_cadence/);
  await db.query("update public.notification_prefs set monitoring_cadence='weekly' where user_id=$1",[owner]);
 });

 await t.test('website revisions are service-only and cascade with the website',async()=>{
  assert.equal((await db.query("select relrowsecurity from pg_class where oid='public.website_revisions'::regclass")).rows[0].relrowsecurity,true);
  assert.equal((await db.query("select has_table_privilege('authenticated','public.website_revisions','SELECT') as can")).rows[0].can,false);
  const [revision]=await db.query("insert into public.website_revisions(website_id,submitted_by,page_url,similarity,changed_words,summary) values($1,$2,'https://complete.example/page',0.5,4,'{\"added\":[]}'::jsonb) returning id",[website.id,owner]).then(result=>result.rows);
  assert.ok(revision.id);
  await db.query('delete from public.websites where id=$1',[website.id]);
  assert.equal((await db.query('select count(*)::int as n from public.website_revisions')).rows[0].n,0);
 });

 await t.test('scan health facts and scan signal columns accept the new fields',async()=>{
  const [site]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Second','https://second.example/','second.example') returning id",[owner]).then(result=>result.rows);
  const [healthScan]=await db.query("insert into public.scans(website_id,kind,status,period_start,job_lock_key,finished_at,robots_hash,robots_status,structure_hash,sitemap_urls,structure_pages) values($1,'monitor','done','2026-12-01','complete-2',now(),'abc',200,'def',12,20) returning id",[site.id]).then(result=>result.rows);
  const row=(await db.query("insert into public.scan_health(scan_id,website_id,url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,schema_properties,schema_required_missing,identity) values($1,$2,'https://second.example/',true,true,true,true,false,true,true,'{\"Organization\":[\"name\",\"url\"]}'::jsonb,array['LocalBusiness.address'],'{\"name\":\"Second\"}'::jsonb) returning schema_properties,schema_required_missing,identity",[healthScan.id,site.id])).rows[0];
  assert.deepEqual(row.schema_properties,{Organization:['name','url']});
  assert.deepEqual(row.schema_required_missing,['LocalBusiness.address']);
  assert.deepEqual(row.identity,{name:'Second'});
  assert.equal((await db.query('select robots_hash,robots_status,structure_hash,sitemap_urls,structure_pages from public.scans where id=$1',[healthScan.id])).rows[0].robots_hash,'abc');
 });

 await t.test('29 replaces a source guard even when its constraint name drifted',async()=>{
  await db.exec('alter table public.audit_runs drop constraint audit_runs_source_check');
  await db.exec("alter table public.audit_runs add constraint audit_runs_source_guard check(source in ('geo_audit_free','geo_audit_paid','manual'))");
  await db.exec(migration('29-import-source.sql'));
  const [site]=await db.query('select id from public.websites where owner_id=$1 limit 1',[owner]).then(result=>result.rows);
  const row=(await db.query("insert into public.audit_runs(website_id,source) values($1,'import') returning source",[site.id])).rows[0];
  assert.equal(row.source,'import');
  await assert.rejects(db.query("insert into public.audit_runs(website_id,source) values($1,'invented')",[site.id]),/audit_runs_source_check/);
  const guards=(await db.query("select conname from pg_constraint where conrelid='public.audit_runs'::regclass and contype='c' and conname like '%source%' order by conname")).rows.map(row=>row.conname);
  assert.deepEqual(guards,['audit_runs_source_check']);
 });

 await t.test('the backfill source tag is allowed and still rejects an invented source',async()=>{
  const [site]=await db.query("select id from public.websites where owner_id=$1 limit 1",[owner]).then(result=>result.rows);
  const row=(await db.query("insert into public.audit_runs(website_id,source) values($1,'import') returning source",[site.id])).rows[0];
  assert.equal(row.source,'import');
  await assert.rejects(db.query("insert into public.audit_runs(website_id,source) values($1,'invented')",[site.id]),/audit_runs_source_check/);
 });

 await t.test('the backfill script retags a historical import after 29',async()=>{
  const {backfill}=require('../scripts/backfill-workspace.cjs');
  const backfillUser=crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1)',[backfillUser]);
  await db.query('insert into public.aeogeo_audit_accounts(user_id) values($1) on conflict(user_id) do nothing',[backfillUser]);
  const [job]=await db.query("insert into public.geo_jobs(user_id,request_id,target_url,hostname,status,credit_source,reserved_pages,page_count,finished_at,report) values($1,$2,'https://backfill.example/','backfill.example','completed','free',1,1,now(),$3::jsonb) returning id",[backfillUser,crypto.randomUUID(),JSON.stringify({target:'https://backfill.example/',score:81,pageCount:1,pillars:[],fixes:[]})]).then(result=>result.rows);
  const [site]=await db.query('select id from public.websites where owner_id=$1 limit 1',[owner]).then(result=>result.rows);
  const [manual]=await db.query("insert into public.audit_runs(website_id,source) values($1,'manual') returning id",[site.id]).then(result=>result.rows);
  const database=async(path,opts={})=>{
   const [table,query='']=path.split('?');
   if(table==='aeogeo_audit_accounts'){
    const params=new URLSearchParams(query);
    const limit=Number(params.get('limit')||500),offset=Number(params.get('offset')||0);
    return (await db.query('select user_id from public.aeogeo_audit_accounts order by user_id asc limit $1 offset $2',[limit,offset])).rows;
   }
   if(table==='rpc/workspace_import_completed_jobs'){
    return (await db.query('select public.workspace_import_completed_jobs($1) as r',[opts.body.p_user])).rows[0].r;
   }
   if(table==='websites'){
    const ownerMatch=query.match(/owner_id=in\.\(([^)]*)\)/);
    return (await db.query('select id from public.websites where owner_id = any($1::uuid[])',[ownerMatch[1].split(',')])).rows;
   }
   if(table==='audit_runs'&&query.includes('source=in.')){
    const sourceMatch=query.match(/source=in\.\(([^)]*)\)/);
    const websiteMatch=query.match(/website_id=in\.\(([^)]*)\)/);
    await db.query("update public.audit_runs set source='import' where source = any($1::text[]) and website_id = any($2::uuid[])",[sourceMatch[1].split(','),websiteMatch[1].split(',')]);
    return null;
   }
   throw new Error('Unexpected database path: '+path);
  };
  const result=await backfill({database,log:()=>{}});
  assert.ok(result.imported>=1,'the completed job should be imported');
  const row=(await db.query('select source from public.audit_runs where source_job_id=$1',[job.id])).rows[0];
  assert.equal(row.source,'import','the backfill should retag the imported audit row');
  assert.equal((await db.query('select source from public.audit_runs where id=$1',[manual.id])).rows[0].source,'manual','manual rows must not be retagged');
 });

 await t.test('--limit only tags historical audits for accounts it processed',async()=>{
  const {backfill}=require('../scripts/backfill-workspace.cjs');
  const processedUser='00000000-0000-4000-8000-000000000001';
  const untouchedUser='ffffffff-ffff-4fff-8fff-ffffffffffff';
  await db.query('insert into auth.users(id) values($1),($2) on conflict(id) do nothing',[processedUser,untouchedUser]);
  await db.query('insert into public.aeogeo_audit_accounts(user_id) values($1),($2) on conflict(user_id) do nothing',[processedUser,untouchedUser]);
  const [job]=await db.query("insert into public.geo_jobs(user_id,request_id,target_url,hostname,status,credit_source,reserved_pages,page_count,finished_at,report) values($1,$2,'https://limit.example/','limit.example','completed','free',1,1,now(),$3::jsonb) returning id",[processedUser,crypto.randomUUID(),JSON.stringify({target:'https://limit.example/',score:82,pageCount:1,pillars:[],fixes:[]})]).then(result=>result.rows);
  const [untouchedSite]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Untouched','https://untouched.example/','untouched.example') returning id",[untouchedUser]).then(result=>result.rows);
  const [untouchedAudit]=await db.query("insert into public.audit_runs(website_id,source) values($1,'geo_audit_free') returning id",[untouchedSite.id]).then(result=>result.rows);
  const database=async(path,opts={})=>{
   const [table,query='']=path.split('?');
   if(table==='aeogeo_audit_accounts'){
    const params=new URLSearchParams(query);
    const limit=Number(params.get('limit')||500),offset=Number(params.get('offset')||0);
    return (await db.query('select user_id from public.aeogeo_audit_accounts order by user_id asc limit $1 offset $2',[limit,offset])).rows;
   }
   if(table==='rpc/workspace_import_completed_jobs'){
    return (await db.query('select public.workspace_import_completed_jobs($1) as r',[opts.body.p_user])).rows[0].r;
   }
   if(table==='websites'){
    const ownerMatch=query.match(/owner_id=in\.\(([^)]*)\)/);
    return (await db.query('select id from public.websites where owner_id = any($1::uuid[])',[ownerMatch[1].split(',')])).rows;
   }
   if(table==='audit_runs'&&query.includes('source=in.')){
    const sourceMatch=query.match(/source=in\.\(([^)]*)\)/);
    const websiteMatch=query.match(/website_id=in\.\(([^)]*)\)/);
    await db.query("update public.audit_runs set source='import' where source = any($1::text[]) and website_id = any($2::uuid[])",[sourceMatch[1].split(','),websiteMatch[1].split(',')]);
    return null;
   }
   throw new Error('Unexpected database path: '+path);
  };
  const result=await backfill({limit:1,database,log:()=>{}});
  assert.equal(result.accounts,1);
  assert.equal((await db.query('select source from public.audit_runs where source_job_id=$1',[job.id])).rows[0].source,'import','the processed account should be tagged');
  assert.equal((await db.query('select source from public.audit_runs where id=$1',[untouchedAudit.id])).rows[0].source,'geo_audit_free','an unprocessed account must not be tagged');
 });

 await t.test('compatibility names expose the same entitlement and usage facts',async()=>{
  const [event]=await db.query("insert into public.geo_stripe_events(id) values('evt_1') on conflict(id) do nothing returning id").then(result=>result.rows);
  assert.equal(event?.id||'evt_1','evt_1');
  assert.equal((await db.query("select count(*)::int as n from public.processed_events where id='evt_1'")).rows[0].n,1,'the trigger mirrors a new Stripe event');
  assert.equal((await db.query("insert into public.processed_events(id) values('evt_1') on conflict(id) do nothing returning id")).rows.length,0,'reapplying does not duplicate an event');
  const entitlement=(await db.query("select plan,domains,scans_per_month from public.entitlements where user_id=$1",[owner])).rows[0];
  assert.equal(entitlement,undefined,'no subscription yet');
  await db.query("insert into public.geo_subscriptions(user_id,plan,status,paid_through) values($1,'starter','active',now()+interval '1 day')",[owner]);
  assert.deepEqual((await db.query("select plan,domains,pages_per_audit,monthly_pages,scans_per_month from public.entitlements where user_id=$1",[owner])).rows[0],{plan:'starter',domains:1,pages_per_audit:25,monthly_pages:300,scans_per_month:2});
  const usage=(await db.query('select count(*)::int as n from public.usage_counters where user_id=$1',[owner])).rows[0];
  assert.equal(usage.n,0);
  assert.equal((await db.query("select has_table_privilege('authenticated','public.entitlements','SELECT') as can")).rows[0].can,false);
 });

 await t.test('a rolled-back compatibility table does not block billing events',async()=>{
  await db.exec('drop table public.processed_events');
  const [event]=await db.query("insert into public.geo_stripe_events(id) values('evt_after_rollback') returning id").then(result=>result.rows);
  assert.equal(event.id,'evt_after_rollback');
  await db.exec(migration('28-workspace-completion.sql'));
  assert.equal((await db.query("select count(*)::int as n from public.processed_events where id in ('evt_1','evt_after_rollback')")).rows[0].n,2,'reapplying 28 recreates and backfills the compatibility table');
 });

 await t.test('29 restores the previous guard when the new constraint cannot validate',async()=>{
  await db.exec('alter table public.audit_runs drop constraint audit_runs_source_check');
  await db.exec("alter table public.audit_runs add constraint audit_runs_source_guard check(source in ('geo_audit_free','geo_audit_paid','manual','import','legacy_unknown'))");
  const [site]=await db.query('select id from public.websites where owner_id=$1 limit 1',[owner]).then(result=>result.rows);
  await db.query("insert into public.audit_runs(website_id,source) values($1,'legacy_unknown')",[site.id]);
  await assert.rejects(db.exec(migration('29-import-source.sql')),/audit_runs_source_check/);
  await db.exec('rollback');
  const guards=(await db.query("select conname from pg_constraint where conrelid='public.audit_runs'::regclass and contype='c' and conname like '%source%' order by conname")).rows.map(row=>row.conname);
  assert.deepEqual(guards,['audit_runs_source_guard'],'the failed migration must not leave the table unguarded');
  assert.equal((await db.query("select count(*)::int as n from public.audit_runs where source='legacy_unknown'")).rows[0].n,1);
 });

 await db.close();
});
