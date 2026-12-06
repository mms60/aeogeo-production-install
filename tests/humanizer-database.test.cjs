'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

const MIGRATION=fs.readFileSync(path.join(__dirname,'../database/32-humanizer-subscriptions.sql'),'utf8');
const USER='00000000-0000-4000-8000-000000000001';
const USER2='00000000-0000-4000-8000-000000000002';
const USER3='00000000-0000-4000-8000-000000000003';

test('migration 32 creates the humanizer subscription schema and enforces the confirmed rules',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const db=new PGlite();
 await db.exec("create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;");
 await db.exec(MIGRATION);

 const scalar=async(sql,params=[])=>(await db.query(sql,params)).rows[0];
 const val=async(sql,params=[])=>Object.values(await scalar(sql,params))[0];
 const json=async(sql,params=[])=>{const raw=await val(sql,params);return typeof raw==='string'?JSON.parse(raw):raw;};
 const reserve=(user,request,kind,words,ip=null)=>json('select public.humanizer_reserve($1::uuid,$2::uuid,$3::text,$4::integer,$5::text) as result',[user,request,kind,words,ip]);
 const commit=(request,words)=>db.query('select public.humanizer_commit($1::uuid,$2::integer)',[request,words]);
 const release=(request,code)=>db.query('select public.humanizer_release($1::uuid,$2::text)',[request,code]);
 const usage=(user)=>scalar('select requests_used,requests_reserved,words_used,words_reserved,period_start,period_end from public.humanizer_usage_periods where user_id=$1::uuid order by period_start desc limit 1',[user]);

 await t.test('tables are service-write with RLS and the expected browser reads',async()=>{
  const tables=['humanizer_plan_catalog','humanizer_subscriptions','humanizer_usage_periods','humanizer_requests','humanizer_free_claims','humanizer_stripe_events','humanizer_checkout_sessions'];
  for(const table of tables){
   const row=await scalar("select c.relrowsecurity as rls,has_table_privilege('anon',$1,'SELECT') as anon,has_table_privilege('authenticated',$1,'SELECT') as authenticated,has_table_privilege('service_role',$1,'INSERT') as service from pg_class c where c.oid=$1::regclass",[`public.${table}`]);
   assert.equal(row.rls,true,`${table} must enable RLS`);
   assert.equal(row.service,true,`${table} must allow service_role writes`);
   if(table==='humanizer_plan_catalog')assert.deepEqual([row.anon,row.authenticated],[true,true]);
   else assert.deepEqual([row.anon,row.authenticated],[false,table==='humanizer_subscriptions'||table==='humanizer_usage_periods'||table==='humanizer_requests']);
  }
  const approved=(await db.query('select id,approved from public.humanizer_plan_catalog order by id')).rows;
  assert.deepEqual(approved,[
   {id:'humanizer_premium',approved:false},
   {id:'humanizer_professional',approved:true},
   {id:'humanizer_starter',approved:true}
  ]);
  const funcs=(await db.query("select proname,prosecdef from pg_proc where proname like 'humanizer_%' and pronamespace='public'::regnamespace order by proname")).rows;
  assert.deepEqual(funcs.map(row=>[row.proname,row.prosecdef]),[
   ['humanizer_apply_stripe_event',true],
   ['humanizer_commit',true],
   ['humanizer_release',true],
   ['humanizer_reserve',true]
  ]);
 });

 await t.test('subscription requests reserve, commit and reject limits',async()=>{
  await db.exec(`insert into auth.users(id) values ('${USER}');`);
  await db.exec(`insert into public.humanizer_subscriptions(user_id,customer_id,subscription_id,price_id,plan,billing_interval,status,billing_anchor,current_period_start,current_period_end,billing_mode)
   values ('${USER}','cus_test_1','sub_test_1','price_starter_month','humanizer_starter','month','active',now()-interval '45 days',now()-interval '45 days',now()+interval '30 days','test');`);

  const request='10000000-0000-4000-8000-000000000001';
  const first=await reserve(USER,request,'subscription',100);
  assert.equal(first.allowed,true);
  assert.equal(first.plan,'humanizer_starter');
  assert.equal(first.remaining_requests,19);
  let u=await usage(USER);
  assert.deepEqual([u.requests_used,u.requests_reserved,u.words_used,u.words_reserved],[0,1,0,100]);

  const duplicate=await reserve(USER,request,'subscription',100);
  assert.deepEqual([duplicate.allowed,duplicate.reason,duplicate.status],[false,'duplicate_request','reserved']);

  await commit(request,100);
  u=await usage(USER);
  assert.deepEqual([u.requests_used,u.requests_reserved,u.words_used,u.words_reserved],[1,0,100,0]);
  await commit(request,100);
  u=await usage(USER);
  assert.deepEqual([u.requests_used,u.requests_reserved,u.words_used,u.words_reserved],[1,0,100,0],'commit must be idempotent');

  const tooLong=await reserve(USER,'10000000-0000-4000-8000-000000000002','subscription',1001);
  assert.equal(tooLong.reason,'max_words_exceeded');

  await db.exec(`update public.humanizer_subscriptions set plan='humanizer_premium' where user_id='${USER}';`);
  const premium=await reserve(USER,'10000000-0000-4000-8000-000000000003','subscription',1000);
  assert.equal(premium.reason,'plan_not_ready');
  await db.exec(`update public.humanizer_subscriptions set plan='humanizer_starter' where user_id='${USER}';`);

  await db.exec(`update public.humanizer_subscriptions set current_period_end=now()-interval '1 minute' where user_id='${USER}';`);
  const expired=await reserve(USER,'10000000-0000-4000-8000-000000000004','subscription',100);
  assert.equal(expired.reason,'subscription_inactive');
  await db.exec(`update public.humanizer_subscriptions set current_period_end=now()+interval '30 days' where user_id='${USER}';`);
 });

 await t.test('annual subscribers get an anniversary monthly window, not the annual balance',async()=>{
  await db.exec(`insert into auth.users(id) values ('${USER2}');`);
  await db.exec(`insert into public.humanizer_subscriptions(user_id,customer_id,subscription_id,price_id,plan,billing_interval,status,billing_anchor,current_period_start,current_period_end,billing_mode)
   values ('${USER2}','cus_test_2','sub_test_2','price_starter_year','humanizer_starter','year','active',now()-interval '13 months',now()-interval '13 months',now()+interval '11 months','test');`);
  const result=await reserve(USER2,'20000000-0000-4000-8000-000000000001','subscription',100);
  assert.equal(result.allowed,true);
  const u=await usage(USER2);
  assert.ok(new Date(u.period_start)>new Date(Date.now()-2*30*24*60*60*1000),'window must be the recent monthly anniversary');
  assert.ok(new Date(u.period_start)<new Date(),'window must have started');
  assert.ok(new Date(u.period_end)<=new Date(Date.now()+31*24*60*60*1000),'window must end within one month');
 });

 await t.test('free claims are one per IP, but failed attempts are retryable',async()=>{
  const ip='a'.repeat(64);
  const request='30000000-0000-4000-8000-000000000001';
  const first=await reserve(null,request,'free',100,ip);
  assert.equal(first.allowed,true);
  const pending=await reserve(null,'30000000-0000-4000-8000-000000000002','free',100,ip);
  assert.equal(pending.reason,'free_in_progress');
  await commit(request,100);
  const used=await reserve(null,'30000000-0000-4000-8000-000000000003','free',100,ip);
  assert.equal(used.reason,'free_used');

  const ip2='b'.repeat(64);
  const failed='30000000-0000-4000-8000-000000000004';
  assert.equal((await reserve(null,failed,'free',100,ip2)).allowed,true);
  await release(failed,'upstream_failed');
  const retry=await reserve(null,'30000000-0000-4000-8000-000000000005','free',100,ip2);
  assert.equal(retry.allowed,true,'a failed free attempt must not consume the IP');
 });

 await t.test('verified Stripe events are idempotent and revocation ends access',async()=>{
  await db.exec(`insert into auth.users(id) values ('${USER3}');`);
  const apply=(event,revoked,end)=>db.query(`select public.humanizer_apply_stripe_event(
    $1::text,$2::text,$3::uuid,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text,
    $10::timestamptz,$11::timestamptz,$12::timestamptz,$13::boolean,$14::text,$15::text,$16::boolean
  )`,[event,'customer.subscription.updated',USER3,'cus_test_3','sub_test_3','price_starter_month','humanizer_starter','month','active',new Date(Date.now()-86400000),new Date(Date.now()-86400000),end,false,'test','in_test_3',revoked]);
  await apply('evt_humanizer_1',false,new Date(Date.now()+30*86400000));
  await apply('evt_humanizer_1',false,new Date(Date.now()+30*86400000));
  assert.equal(await val("select count(*)::int from public.humanizer_stripe_events where id='evt_humanizer_1'"),1,'replayed events must be idempotent');
  assert.equal(await val(`select count(*)::int from public.humanizer_subscriptions where user_id='${USER3}'`),1);
  assert.equal((await reserve(USER3,'40000000-0000-4000-8000-000000000001','subscription',100)).allowed,true);

  await apply('evt_humanizer_2',true,new Date(Date.now()+30*86400000));
  const revoked=await reserve(USER3,'40000000-0000-4000-8000-000000000002','subscription',100);
  assert.equal(revoked.reason,'subscription_inactive');
 });

 await db.close();
});
