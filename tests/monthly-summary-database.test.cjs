'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
let PGlite;try{({PGlite}=require('@electric-sql/pglite'));}catch{}

test('monthly summary migration adds owner-scoped summary and preference tables',{skip:!PGlite&&'Install dev dependencies for the PostgreSQL integration test.'},async t=>{
  const db=new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select null::uuid $$;`);
  for(const f of ['01-accounts.sql','02-audit-limit.sql','03-product-and-billing.sql','04-checkout-locks.sql','05-billing-review-and-holds.sql','16-scan-allowances.sql','17-recover-audit-jobs.sql','18-approved-plan-allowances.sql','19-platform-workspace.sql','22-monitoring-scans.sql','23-monthly-summaries.sql'])await db.exec(fs.readFileSync(path.join(__dirname,'../database',f),'utf8'));

  const owner=crypto.randomUUID(),other=crypto.randomUUID();
  await db.query('insert into auth.users(id) values($1),($2)',[owner,other]);
  const [website]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Site','https://summary.example/','summary.example') returning id",[owner]).then(r=>r.rows);

  await t.test('both tables exist with RLS and no browser-role access',async()=>{
    const tables=(await db.query("select table_name from information_schema.tables where table_schema='public' and table_name=any($1) order by table_name",[['monthly_summaries','notification_prefs']])).rows.map(row=>row.table_name);
    assert.deepEqual(tables,['monthly_summaries','notification_prefs']);
    for(const table of ['monthly_summaries','notification_prefs']){
      assert.equal((await db.query("select relrowsecurity from pg_class where oid='public."+table+"'::regclass")).rows[0].relrowsecurity,true,table+' has RLS');
    }
    for(const role of ['anon','authenticated']){
      const privileges=(await db.query("select has_table_privilege($1,'public.monthly_summaries','SELECT') as summaries,has_table_privilege($1,'public.monthly_summaries','INSERT') as summary_insert,has_table_privilege($1,'public.notification_prefs','SELECT') as prefs,has_table_privilege($1,'public.notification_prefs','UPDATE') as prefs_update",[role])).rows[0];
      assert.deepEqual(privileges,{summaries:false,summary_insert:false,prefs:false,prefs_update:false});
    }
    assert.equal((await db.query("select has_table_privilege('service_role','public.monthly_summaries','INSERT') as summaries,has_table_privilege('service_role','public.notification_prefs','UPDATE') as prefs")).rows[0].summaries,true);
  });

  await t.test('notification preferences default to monthly summaries on',async()=>{
    await db.query('insert into public.notification_prefs(user_id) values($1)',[owner]);
    const row=(await db.query('select monthly_summary from public.notification_prefs where user_id=$1',[owner])).rows[0];
    assert.equal(row.monthly_summary,true);
    await db.query('update public.notification_prefs set monthly_summary=false where user_id=$1',[owner]);
    assert.equal((await db.query('select monthly_summary from public.notification_prefs where user_id=$1',[owner])).rows[0].monthly_summary,false);
  });

  await t.test('one summary per website and month with valid period, state and answers',async()=>{
    await db.query("insert into public.monthly_summaries(user_id,website_id,period_start,period_end,scan_count,answers,counts) values($1,$2,'2026-11-01','2026-11-30',2,$3,$4)",[owner,website.id,JSON.stringify([{key:'what_changed',question:'What changed this month?',answer:'One scan compared two findings.',count:2}]),JSON.stringify({changed:2,new:1,resolved:1,open:1})]);
    const row=(await db.query("select to_char(period_start,'YYYY-MM-DD') as period_start,to_char(period_end,'YYYY-MM-DD') as period_end,scan_count,answers,counts,state from public.monthly_summaries where website_id=$1",[website.id])).rows[0];
    assert.equal(row.period_start,'2026-11-01');
    assert.equal(row.period_end,'2026-11-30');
    assert.equal(row.scan_count,2);
    assert.equal(row.answers[0].key,'what_changed');
    assert.equal(row.counts.open,1);
    assert.equal(row.state,'ready');

    await assert.rejects(db.query("insert into public.monthly_summaries(user_id,website_id,period_start,period_end) values($1,$2,'2026-11-01','2026-11-30')",[owner,website.id]),/duplicate key/);
    await assert.rejects(db.query("insert into public.monthly_summaries(user_id,website_id,period_start,period_end,state) values($1,$2,'2026-10-01','2026-10-31','unknown')",[owner,website.id]),/monthly_summaries_state_check/);
    await assert.rejects(db.query("insert into public.monthly_summaries(user_id,website_id,period_start,period_end) values($1,$2,'2026-10-31','2026-10-01')",[owner,website.id]),/monthly_summaries_period/);
  });

  await t.test('deleting a website removes its summaries but keeps preferences',async()=>{
    await db.query('delete from public.websites where id=$1',[website.id]);
    assert.equal((await db.query('select count(*)::int as n from public.monthly_summaries')).rows[0].n,0);
    assert.equal((await db.query('select count(*)::int as n from public.notification_prefs where user_id=$1',[owner])).rows[0].n,1);
  });

  await t.test('deleting an account removes its preferences and remaining summaries',async()=>{
    const [second]=await db.query("insert into public.websites(owner_id,name,url,url_host) values($1,'Other','https://other-summary.example/','other-summary.example') returning id",[other]).then(r=>r.rows);
    await db.query("insert into public.notification_prefs(user_id) values($1)",[other]);
    await db.query("insert into public.monthly_summaries(user_id,website_id,period_start,period_end) values($1,$2,'2026-11-01','2026-11-30')",[other,second.id]);
    await db.query('delete from auth.users where id=$1',[other]);
    const counts=(await db.query('select (select count(*)::int from public.notification_prefs where user_id=$1) as prefs,(select count(*)::int from public.monthly_summaries where user_id=$1) as summaries',[other])).rows[0];
    assert.deepEqual(counts,{prefs:0,summaries:0});
  });

  await db.close();
});
