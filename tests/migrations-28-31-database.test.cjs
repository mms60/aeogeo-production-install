'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

// 28 is documented as running after 27, so the workspace chain comes first. The
// four migrations under test are always the last four applied, in this order.
const BASE=['01-accounts.sql','02-audit-limit.sql','03-product-and-billing.sql','04-checkout-locks.sql','05-billing-review-and-holds.sql','16-scan-allowances.sql','17-recover-audit-jobs.sql','18-approved-plan-allowances.sql','19-platform-workspace.sql','20-finding-verification.sql','22-monitoring-scans.sql','23-monthly-summaries.sql','25-content-decay-monitoring.sql','26-page-content-hashes.sql','27-technical-health-monitoring.sql'];
const CHAIN=['28-workspace-completion.sql','29-import-source.sql','30-search-performance.sql','31-competitor-intelligence.sql'];

test('migrations 28, 29, 30 and 31 apply in order and leave the combined schema',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const migration=name=>fs.readFileSync(path.join(__dirname,'../database',name),'utf8');
 const db=new PGlite();
 await db.exec('create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;');

 const applied=[];
 for(const file of [...BASE,...CHAIN]){await db.exec(migration(file));applied.push(file);}
 assert.deepEqual(applied.slice(-4),CHAIN,'the four migrations must be applied last, in this order');

 const columns=async(table,names)=>{
  const found=(await db.query("select column_name from information_schema.columns where table_schema='public' and table_name=$1",[table])).rows.map(row=>row.column_name);
  for(const name of names)assert.ok(found.includes(name),`${table}.${name} must exist`);
 };
 const access=async table=>{
  const row=(await db.query("select c.relrowsecurity as rls,has_table_privilege('anon',$1,'SELECT') as anon,has_table_privilege('authenticated',$1,'SELECT') as authenticated,has_table_privilege('service_role',$1,'INSERT') as service from pg_class c where c.oid=$1::regclass",[`public.${table}`])).rows[0];
  assert.deepEqual(row,{rls:true,anon:false,authenticated:false,service:true},`${table} must be service-only with RLS`);
 };
 const functions=async names=>(await db.query("select p.proname,p.prosecdef from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname=any($1::text[]) order by p.proname",[names])).rows;
 const constraints=async(table,type)=>(await db.query("select pg_get_constraintdef(oid) as def from pg_constraint where conrelid=$1::regclass and contype=$2",[`public.${table}`,type])).rows.map(row=>row.def);
 const exists=async name=>Boolean((await db.query('select to_regclass($1) as r',[`public.${name}`])).rows[0].r);

 await t.test('28 adds cadence, revisions, scan facts and compatibility names',async()=>{
  await columns('notification_prefs',['monitoring_cadence']);
  assert.equal((await db.query("select count(*)::int as n from pg_constraint where conrelid='public.notification_prefs'::regclass and conname='notification_prefs_monitoring_cadence'")).rows[0].n,1,'the cadence guard must exist');
  await columns('scan_health',['schema_properties','schema_required_missing','identity']);
  await columns('scans',['robots_hash','robots_status','structure_hash','sitemap_urls','structure_pages']);
  for(const table of ['website_revisions','processed_events'])await access(table);
  for(const view of ['entitlements','usage_counters']){
   assert.ok(await exists(view),`${view} view must exist`);
   assert.equal((await db.query("select has_table_privilege('authenticated',$1,'SELECT') as can",[`public.${view}`])).rows[0].can,false,`${view} must not be readable by authenticated`);
  }
  assert.deepEqual(await functions(['processed_events_mirror']),[{proname:'processed_events_mirror',prosecdef:true}],'the mirror function must be security definer');
  assert.equal((await db.query("select count(*)::int as n from pg_trigger where tgrelid='public.geo_stripe_events'::regclass and tgname='geo_stripe_events_mirror' and not tgisinternal")).rows[0].n,1,'the mirror trigger must be attached');
 });

 await t.test('29 leaves exactly one source guard that accepts import',async()=>{
  const guards=(await db.query("select conname,pg_get_constraintdef(oid) as def from pg_constraint where conrelid='public.audit_runs'::regclass and contype='c' and conname like '%source%'")).rows;
  assert.deepEqual(guards.map(row=>row.conname),['audit_runs_source_check'],'the old guard must be replaced, not duplicated');
  assert.match(guards[0].def,/'import'/,`the guard must accept import: ${guards[0].def}`);
 });

 await t.test('30 adds the OAuth connection and snapshot tables',async()=>{
  await columns('search_connections',['refresh_token_cipher','access_token_cipher','access_token_expires_at','property','property_options']);
  await columns('search_performance_snapshots',['window_start','window_end','compared_start','compared_end','rows','totals']);
  await access('search_connections');
  await access('search_performance_snapshots');
  assert.deepEqual(await constraints('search_connections','u'),['UNIQUE (website_id, provider)'],'one connection per website and provider');
  assert.deepEqual(await constraints('search_performance_snapshots','u'),['UNIQUE (website_id, provider, window_end)'],'one snapshot per website, provider and window');
 });

 await t.test('31 adds the competitor tables and their four RPCs',async()=>{
  for(const table of ['geo_competitor_checkouts','geo_competitor_entitlements','geo_competitor_reports','geo_competitor_webhook_events'])await access(table);
  assert.deepEqual(
   (await functions(['geo_competitor_record_entitlement','geo_competitor_reserve_report','geo_competitor_finish_report','geo_competitor_set_hold'])).map(row=>[row.proname,row.prosecdef]),
   [['geo_competitor_finish_report',true],['geo_competitor_record_entitlement',true],['geo_competitor_reserve_report',true],['geo_competitor_set_hold',true]],
   'every competitor RPC must exist as security definer'
  );
  assert.deepEqual(await constraints('geo_competitor_entitlements','u'),['UNIQUE (reference)'],'a replayed webhook must resolve to one purchase');
  assert.equal((await db.query("select count(*)::int as n from pg_constraint where conrelid='public.geo_competitor_reports'::regclass and contype='f' and confrelid='public.geo_competitor_entitlements'::regclass")).rows[0].n,1,'reports must still reference entitlements');
 });

 await t.test('all four migrations are present in the same database',async()=>{
  const tables=['website_revisions','processed_events','search_connections','search_performance_snapshots','geo_competitor_checkouts','geo_competitor_entitlements','geo_competitor_reports','geo_competitor_webhook_events'];
  const present=(await db.query("select t.name,to_regclass('public.'||t.name) is not null as present from unnest($1::text[]) as t(name)",[tables])).rows;
  assert.deepEqual(present.filter(row=>!row.present),[],'every table from 28, 30 and 31 must exist at once');
  for(const view of ['entitlements','usage_counters'])assert.ok(await exists(view),`${view} view must exist`);
  assert.equal((await db.query("select count(*)::int as n from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'geo_competitor_%'")).rows[0].n,4,'only the four competitor functions may match');
  assert.equal((await db.query("select count(*)::int as n from pg_constraint where conrelid='public.audit_runs'::regclass and contype='c' and conname='audit_runs_source_check'")).rows[0].n,1,'29 must have replaced the source guard');
  await db.close();
 });
});
