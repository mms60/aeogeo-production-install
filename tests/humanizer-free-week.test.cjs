'use strict';
// Database test for database/35-humanizer-weekly-free-gate.sql: one free rewrite
// per week per email and per IP, and a paid plan that lifts the limit.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

const MIGRATIONS=['32-humanizer-subscriptions.sql','35-humanizer-weekly-free-gate.sql']
 .map(name=>fs.readFileSync(path.join(__dirname,'../database',name),'utf8'));

const EMAIL_A='a'.repeat(64),EMAIL_B='b'.repeat(64),EMAIL_C='c'.repeat(64),EMAIL_D='d'.repeat(64);
const IP_1='1'.repeat(64),IP_2='2'.repeat(64),IP_3='3'.repeat(64);

test('migration 35 gates the free humanizer to one rewrite per week per email and IP',
 {skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
 const db=new PGlite();
 await db.exec("create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;");
 for(const sql of MIGRATIONS)await db.exec(sql);

 const claim=async(email,ip)=>{
  const raw=Object.values((await db.query('select public.humanizer_claim_free_week($1::text,$2::text) as result',[email,ip])).rows[0])[0];
  return typeof raw==='string'?JSON.parse(raw):raw;
 };
 // One Stripe subscription belongs to one email, so each grant gets its own id.
 const grant=(emailHash,plan='beginner',interval='month',end=new Date(Date.now()+30*86400000).toISOString())=>db.query(
  'select public.humanizer_grant_plan($1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::timestamptz)',
  [emailHash,plan,interval,'cus_'+emailHash.slice(0,10),'sub_'+emailHash.slice(0,10),'active',end]);
 const revoke=(emailHash)=>db.query('select public.humanizer_revoke_plan($1::text)',[emailHash]);
 const val=async(sql,params=[])=>Object.values((await db.query(sql,params)).rows[0])[0];

 await t.test('both tables are service-write with RLS, and browser roles cannot call the RPCs',async()=>{
  for(const table of['humanizer_free_week_claims','humanizer_entitlements']){
   const row=(await db.query("select c.relrowsecurity as rls,has_table_privilege('anon',$1,'SELECT') as anon,has_table_privilege('service_role',$1,'INSERT') as service from pg_class c where c.oid=$1::regclass",[`public.${table}`])).rows[0];
   assert.equal(row.rls,true,`${table} must enable RLS`);
   assert.equal(row.anon,false,`${table} must not be readable by anon`);
   assert.equal(row.service,true,`${table} must allow service_role writes`);
  }
  for(const fn of['humanizer_claim_free_week(text,text)','humanizer_grant_plan(text,text,text,text,text,text,timestamptz)','humanizer_revoke_plan(text)']){
   const row=(await db.query("select has_function_privilege('anon',$1,'EXECUTE') as anon,has_function_privilege('service_role',$1,'EXECUTE') as service",[`public.${fn}`])).rows[0];
   assert.deepEqual([row.anon,row.service],[false,true],`${fn} must be service_role only`);
  }
 });

 await t.test('one free rewrite per email and per IP each week',async()=>{
  const first=await claim(EMAIL_A,IP_1);
  assert.equal(first.allowed,true);
  assert.equal(first.reason,'free');
  assert.ok(Date.parse(first.resets_at)>Date.now(),'resets_at must be in the future');
  assert.ok(Date.parse(first.resets_at)<=Date.now()+8*86400000,'resets_at must be inside the next week');

  const again=await claim(EMAIL_A,IP_1);
  assert.deepEqual([again.allowed,again.reason],[false,'free_used']);
  assert.equal(again.resets_at,first.resets_at);

  const otherEmailSameIp=await claim(EMAIL_B,IP_1);
  assert.deepEqual([otherEmailSameIp.allowed,otherEmailSameIp.reason],[false,'free_used'],'the IP rule must hold');

  const sameEmailOtherIp=await claim(EMAIL_A,IP_2);
  assert.deepEqual([sameEmailOtherIp.allowed,sameEmailOtherIp.reason],[false,'free_used'],'the email rule must hold');

  const fresh=await claim(EMAIL_B,IP_2);
  assert.equal(fresh.allowed,true,'a new email on a new IP gets its free rewrite');
 });

 await t.test('the claim opens again in the next week',async()=>{
  // Deterministic rollover: move the stored rows into last week, which is exactly
  // the state the table holds seven days later. The function then sees no claim
  // for the current week and allows one.
  await db.exec("update public.humanizer_free_week_claims set week_start = week_start - 7;");
  const nextWeek=await claim(EMAIL_A,IP_1);
  assert.equal(nextWeek.allowed,true);
  assert.equal(nextWeek.reason,'free');
  assert.equal(await val('select count(*)::int from public.humanizer_free_week_claims where week_start = date_trunc(\'week\',now() at time zone \'utc\')::date'),1);
 });

 await t.test('an active plan lifts the limit, and revoking it removes access',async()=>{
  await grant(EMAIL_C,'professional','year',new Date(Date.now()+300*86400000).toISOString());
  const paid=await claim(EMAIL_C,IP_3);
  assert.deepEqual([paid.allowed,paid.reason,paid.plan],[false,'paid_plan','professional']);

  await revoke(EMAIL_C);
  const afterRevoke=await claim(EMAIL_C,IP_3);
  assert.deepEqual([afterRevoke.allowed,afterRevoke.reason],[true,'free'],'a canceled plan falls back to the free week');

  await grant(EMAIL_D,'beginner','month',new Date(Date.now()-86400000).toISOString());
  const expired=await claim(EMAIL_D,'4'.repeat(64));
  assert.equal(expired.reason,'free','an expired plan must not grant paid access');
 });

 await t.test('grant rejects an unknown plan',async()=>{
  await assert.rejects(()=>grant(EMAIL_D,'premium','month'),/unsupported plan/);
 });

 await t.test('invalid hashes are refused instead of allowed',async()=>{
  assert.equal((await claim('short',IP_1)).reason,'invalid_subject');
  assert.equal((await claim(EMAIL_A,null)).reason,'invalid_subject');
 });

 await db.close();
});
