'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {
  historyData,priorityData,billingData,createWebsite,cadenceData,updateCadence,compareRevision
}=require('../netlify/functions/workspace-api');

const owner='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const websiteId='33333333-3333-4333-8333-333333333333';
const issueId='55555555-5555-4555-8555-555555555555';
const secondSite='66666666-6666-4666-8666-666666666666';

function state(overrides={}){
 return {
  websites:[
   {id:websiteId,owner_id:owner,name:'Sample site',url:'https://sample.example/',url_host:'sample.example'},
   {id:secondSite,owner_id:owner,name:'Second site',url:'https://second.example/',url_host:'second.example'},
   {id:'77777777-7777-4777-8777-777777777777',owner_id:other,name:'Other',url:'https://other.example/',url_host:'other.example'}
  ],
  issues:[
   {id:issueId,website_id:websiteId,title:'Low item',severity:'low',status:'new',page_url:'https://sample.example/page',updated_at:'2026-01-04T00:00:00Z'},
   {id:'88888888-8888-4888-8888-888888888888',website_id:secondSite,title:'Critical item',severity:'critical',status:'new',page_url:'https://second.example/',updated_at:'2026-01-03T00:00:00Z'},
   {id:'99999999-9999-4999-8999-999999999999',website_id:websiteId,title:'Done item',severity:'high',status:'completed',page_url:null,updated_at:'2026-01-02T00:00:00Z'}
  ],
  scans:[
   {id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',website_id:websiteId,status:'done',created_at:'2026-01-03T00:00:00Z',finished_at:'2026-01-03T00:05:00Z',pages_scanned:12,crawl_complete:true},
   {id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',website_id:websiteId,status:'failed',created_at:'2026-01-02T00:00:00Z',error:'Crawl failed'}
  ],
  comparisons:[{scan_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',previous_scan_id:null,newly_detected:['a','b'],resolved:['c'],recurring:[],created_at:'2026-01-03T00:05:00Z'}],
  activity:[],
  prefs:[],
  revisions:[],
  subscription:{user_id:owner,plan:'starter',status:'active',paid_through:'2027-01-01T00:00:00Z',billing_mode:'live'},
  catalog:{id:'starter',domains:2,per_audit:25,monthly_pages:300,scans_per_month:2,approved:true},
  usage:{period_start:'2026-12-01T00:00:00Z',period_end:'2027-01-01T00:00:00Z',used_pages:40,reserved_pages:0,scans_used:1,scans_reserved:0},
  ...overrides
 };
}

function fakeDb(data){
 const matches=(row,params,keys)=>{
  for(const key of keys){
   if(!params.has(key))continue;
   const raw=params.get(key);
   if(raw.startsWith('in.(')){
    const ids=raw.slice(4,-1).split(',');
    if(!ids.includes(row[key]))return false;
   }else if(raw.startsWith('eq.')&&row[key]!==raw.slice(3))return false;
   else if(raw.startsWith('lte.')&&!(String(row[key]||'')<=raw.slice(4)))return false;
   else if(raw.startsWith('gt.')&&!(String(row[key]||'')>raw.slice(3)))return false;
  }
  return true;
 };
 return async function db(path,opts={}){
  const [table,query='']=path.split('?');
  const params=new URLSearchParams(query);
  if(table==='rpc/workspace_import_completed_jobs')return {auditsImported:0,issuesCreated:0};
  if(table==='websites'&&opts.method==='POST'){
   const row={id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',created_at:'2026-01-05T00:00:00Z',...opts.body};
   data.websites.push(row);return [row];
  }
  if(table==='websites')return data.websites.filter(row=>matches(row,params,['owner_id','id']));
  if(table==='issues')return data.issues.filter(row=>matches(row,params,['id','website_id']));
  if(table==='scans')return data.scans.filter(row=>matches(row,params,['id','website_id'])).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
  if(table==='scan_comparisons')return data.comparisons.filter(row=>matches(row,params,['scan_id']));
  if(table==='activity'&&opts.method==='POST'){data.activity.push(opts.body);return [opts.body];}
  if(table==='activity')return data.activity.filter(row=>matches(row,params,['website_id','event_type']));
  if(table==='geo_subscriptions')return data.subscription?[data.subscription]:[];
  if(table==='geo_plan_catalog')return data.catalog?[data.catalog]:[];
  if(table==='geo_usage_periods')return [data.usage];
  if(table==='notification_prefs'&&opts.method==='POST'){
   const body=Array.isArray(opts.body)?opts.body[0]:opts.body;
   let row=data.prefs.find(item=>item.user_id===body.user_id);
   if(row)Object.assign(row,body,{updated_at:'2026-01-05T00:00:00Z'});
   else{row={updated_at:'2026-01-05T00:00:00Z',...body};data.prefs.push(row);}
   return [row];
  }
  if(table==='notification_prefs')return data.prefs.filter(row=>matches(row,params,['user_id']));
  if(table==='website_revisions'&&opts.method==='POST'){
   const row={id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',...opts.body};data.revisions.push(row);return [row];
  }
  if(table==='website_revisions')return data.revisions.filter(row=>matches(row,params,['issue_id','website_id']));
  throw new Error('Unexpected database path: '+path);
 };
}

const body=value=>({body:JSON.stringify(value)});

test('priority queue is owner-scoped, open-only and ordered by severity',async()=>{
 const data=state(),db=fakeDb(data);
 const result=await priorityData(db,owner);
 assert.equal(result.websiteCount,2);
 assert.deepEqual(result.issues.map(issue=>issue.title),['Critical item','Low item']);
 assert.ok(result.issues.every(issue=>issue.status!=='completed'));
 assert.equal(result.issues[0].website_name,'Second site');
});

test('website history returns scans with their comparison',async()=>{
 const data=state(),db=fakeDb(data);
 const result=await historyData(db,owner,websiteId);
 assert.equal(result.website.name,'Sample site');
 assert.equal(result.scans.length,2);
 assert.equal(result.scans[0].comparison.newly_detected.length,2);
 assert.equal(result.scans[1].status,'failed');
});

test('billing exposes plan, usage and the website allowance',async()=>{
 const data=state(),db=fakeDb(data);
 const result=await billingData(db,owner,new Date('2026-12-15T00:00:00Z'));
 assert.equal(result.active,true);
 assert.equal(result.plan.name,'Starter');
 assert.equal(result.plan.monthly,4900);
 assert.equal(result.websites.used,2);
 assert.equal(result.websites.limit,2);
 assert.equal(result.usage.scans_used,1);
});

test('creating a website enforces the plan domain limit',async()=>{
 const data=state(),db=fakeDb(data);
 await assert.rejects(createWebsite(db,owner,body({url:'https://third.example'}),new Date('2026-12-15T00:00:00Z')),error=>error.code==='domain_limit_reached'&&error.status===409);
 data.catalog={...data.catalog,domains:3};
 const result=await createWebsite(db,owner,body({url:'third.example',name:'Third'}),new Date('2026-12-15T00:00:00Z'));
 assert.equal(result.website.url_host,'third.example');
 assert.equal(result.website.url,'https://third.example/');
 assert.equal(result.websites.used,3);
});

test('creating a website requires an active subscription',async()=>{
 const data=state({subscription:{user_id:owner,plan:'starter',status:'canceled',paid_through:'2020-01-01T00:00:00Z'}}),db=fakeDb(data);
 await assert.rejects(createWebsite(db,owner,body({url:'https://third.example'}),new Date('2026-12-15T00:00:00Z')),error=>error.code==='subscription_required');
});

test('monitoring cadence defaults to auto and saves a valid preference',async()=>{
 const data=state(),db=fakeDb(data);
 assert.equal((await cadenceData(db,owner)).monitoring_cadence,'auto');
 const saved=await updateCadence(db,owner,body({monitoring_cadence:'weekly'}));
 assert.equal(saved.monitoring_cadence,'weekly');
 assert.equal(data.prefs[0].user_id,owner);
 assert.equal((await cadenceData(db,owner)).monitoring_cadence,'weekly');
});

test('invalid cadence values are rejected before a write',async()=>{
 const data=state(),db=fakeDb(data);
 await assert.rejects(updateCadence(db,owner,body({monitoring_cadence:'hourly'})),error=>error.code==='invalid_cadence');
 assert.equal(data.prefs.length,0);
});

test('revision comparison is saved with a word-level summary',async()=>{
 const data=state(),db=fakeDb(data);
 const pages={
  'https://sample.example/page':{status:200,text:'<html><body><h1>Old title</h1><p>Old copy stays.</p></body></html>'}
 };
 const result=await compareRevision(db,owner,body({id:issueId,text:'New title. Old copy stays.'}),{
  getPageImpl:async url=>pages[url]||{status:404,text:''},
  now:()=>new Date('2026-01-05T00:00:00Z')
 });
 assert.equal(data.revisions.length,1);
 assert.ok(result.comparison.similarity>0&&result.comparison.similarity<1);
 assert.ok(result.comparison.changedWords>0);
 assert.equal(result.revision.issue_id,issueId);
 assert.equal(result.revision.baseline_url,'https://sample.example/page');
 assert.equal(data.activity[0].event_type,'revision.compared');
});

test('revision comparison refuses a page on another website',async()=>{
 const data=state(),db=fakeDb(data);
 await assert.rejects(compareRevision(db,owner,body({id:issueId,url:'https://other.example/page'}),{getPageImpl:async()=>{throw Error('must not fetch');}}),error=>error.code==='invalid_revision_url');
});
