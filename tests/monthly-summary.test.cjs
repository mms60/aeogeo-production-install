'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {MONTHLY_QUESTIONS,monthRange,buildMonthlySummary}=require('../netlify/functions/lib/monthly-summary');
const {createMonthlySummariesHandler,isTestDeployment}=require('../netlify/functions/monthly-summaries');
const {postOwnerNotice}=require('../netlify/functions/lib/owner-notice');

const owner='11111111-1111-4111-8111-111111111111';
const websiteId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scanOne='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const scanTwo='dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function scan(id,finishedAt){return {id,website_id:websiteId,finished_at:finishedAt,status:'done'};}

test('monthRange covers the previous UTC calendar month',()=>{
  const range=monthRange(new Date('2026-12-15T12:00:00Z'));
  assert.equal(range.start,'2026-11-01');
  assert.equal(range.end,'2026-11-30');
  assert.equal(range.startIso,'2026-11-01T00:00:00.000Z');
  assert.equal(range.endExclusiveIso,'2026-12-01T00:00:00.000Z');
});

test('test deployment detection trusts the runtime test origin, never production',()=>{
  assert.equal(isTestDeployment({
    PUBLIC_SITE_URL:'https://aeo-test.netlify.app',
    URL:'https://aeogeosearch.com'
  }),true);
  assert.equal(isTestDeployment({URL:'https://deploy-preview-12--aeo-test.netlify.app'}),true);
  for(const origin of [
    'https://aeogeosearch.com',
    'https://www.aeogeosearch.com',
    'https://aeogeosearch.com.',
    'https://aeogeosearch-site.netlify.app'
  ]) assert.equal(isTestDeployment({PUBLIC_SITE_URL:origin}),false,origin);
  assert.equal(isTestDeployment({URL:'https://aeogeosearch.com'}),false);
  assert.equal(isTestDeployment({}),false,'missing origin keeps production delivery');
});

test('technical health counts come from the period\'s latest scan, not a sum',()=>{
  const row=(scanId,url,overrides={})=>({scan_id:scanId,url,title_present:true,description_present:true,
    h1_present:true,canonical_present:true,noindex:false,viewport_present:true,lang_present:true,
    jsonld_blocks:1,jsonld_invalid:0,schema_types:['WebPage'],images:0,images_missing_alt:0,...overrides});
  const summary=buildMonthlySummary({
    website:{id:websiteId,url:'https://sample.example/'},
    scans:[scan(scanOne,'2026-11-05T10:00:00Z'),scan(scanTwo,'2026-11-19T10:00:00Z')],
    health:[
      row(scanOne,'https://sample.example/old',{title_present:false}),
      row(scanTwo,'https://sample.example/',{noindex:true}),
      row(scanTwo,'https://sample.example/about')
    ],
    periodStart:'2026-11-01',
    periodEnd:'2026-11-30'
  });
  assert.deepEqual(summary.counts.health,{issues:1,pages:2,pagesAffected:1,high:1,review:0,byCode:{noindex:1}});
  assert.match(summary.answers[0].answer,/Technical health checks flagged 1 issue on 1 page\./);
});

test('page changes come from the latest scan\'s recorded comparison',()=>{
  const summary=buildMonthlySummary({
    website:{id:websiteId,url:'https://sample.example/'},
    scans:[scan(scanOne,'2026-11-05T10:00:00Z'),scan(scanTwo,'2026-11-19T10:00:00Z')],
    changes:{status:'changed',added:2,updated:1,removed:3,unchanged:4},
    periodStart:'2026-11-01',
    periodEnd:'2026-11-30'
  });
  assert.deepEqual(summary.counts.changes,{status:'changed',added:2,updated:1,removed:3,unchanged:4});
  assert.match(summary.answers[0].answer,/latest page comparison found 2 added pages, 1 updated page and 3 removed pages\./);
});

test('builds five answers from new, resolved and recurring comparisons',()=>{
  const summary=buildMonthlySummary({
    website:{id:websiteId,url:'https://sample.example/'},
    scans:[scan(scanOne,'2026-11-05T10:00:00Z'),scan(scanTwo,'2026-11-19T10:00:00Z')],
    comparisons:[
      {scan_id:scanOne,previous_scan_id:null,newly_detected:['fp-a'],resolved:[],recurring:[]},
      {scan_id:scanTwo,previous_scan_id:scanOne,newly_detected:['fp-b'],resolved:['fp-a'],recurring:['fp-c']}
    ],
    results:[
      {scan_id:scanOne,fingerprint:'fp-a',payload:{title:'Missing schema',severity:'high'}},
      {scan_id:scanTwo,fingerprint:'fp-b',payload:{title:'Thin page copy',severity:'medium'}},
      {scan_id:scanTwo,fingerprint:'fp-c',payload:{title:'Broken canonical',severity:'critical'}}
    ],
    periodStart:'2026-11-01',
    periodEnd:'2026-11-30'
  });

  assert.equal(summary.answers.length,5);
  assert.deepEqual(summary.answers.map(answer=>answer.key),MONTHLY_QUESTIONS.map(question=>question.key));
  assert.deepEqual(summary.counts,{changed:3,new:1,resolved:1,recurring:1,open:2,highPriority:1,decay:{findings:0,pagesAffected:0,stale:0,decayed:0,watch:0},health:{issues:0,pages:0,pagesAffected:0,high:0,review:0,byCode:{}},changes:{status:'unknown',added:0,updated:0,removed:0,unchanged:0}});
  assert.match(summary.answers[0].answer,/2 completed scans compared 3 findings: 1 new, 1 resolved and 2 still open\./);
  assert.match(summary.answers[1].answer,/Missing schema/);
  assert.match(summary.answers[2].answer,/Broken canonical/);
  assert.match(summary.answers[2].answer,/Thin page copy/);
  assert.match(summary.answers[3].answer,/Broken canonical/);
  assert.doesNotMatch(summary.answers[3].answer,/Thin page copy/);
  assert.match(summary.answers[4].answer,/Fix "Broken canonical" first/);
});

test('the latest comparison decides whether a finding is still open',()=>{
  const summary=buildMonthlySummary({
    scans:[scan(scanOne,'2026-11-05T10:00:00Z'),scan(scanTwo,'2026-11-19T10:00:00Z')],
    comparisons:[
      {scan_id:scanOne,newly_detected:['fp-a'],resolved:[],recurring:[]},
      {scan_id:scanTwo,newly_detected:[],resolved:['fp-a'],recurring:[]}
    ],
    results:[{scan_id:scanOne,fingerprint:'fp-a',payload:{title:'Fixed heading order',severity:'high'}}],
    periodStart:'2026-11-01',
    periodEnd:'2026-11-30'
  });

  assert.equal(summary.counts.resolved,1);
  assert.equal(summary.counts.open,0);
  assert.match(summary.answers[1].answer,/Fixed heading order/);
  assert.match(summary.answers[2].answer,/No compared finding remains open/);
});

test('monthly summary counts content decay from the latest scan only',()=>{
  const summary=buildMonthlySummary({
    scans:[scan(scanOne,'2026-11-05T10:00:00Z'),scan(scanTwo,'2026-11-19T10:00:00Z')],
    comparisons:[{scan_id:scanTwo,previous_scan_id:scanOne,newly_detected:[],resolved:[],recurring:[]}],
    decay:[
      {scan_id:scanOne,url:'https://sample.example/old',band:'stale',severity:'high'},
      {scan_id:scanTwo,url:'https://sample.example/',band:'decayed',severity:'medium'},
      {scan_id:scanTwo,url:'https://sample.example/pricing',band:'watch',severity:'low'}
    ],
    periodStart:'2026-11-01',
    periodEnd:'2026-11-30'
  });

  assert.deepEqual(summary.counts.decay,{findings:2,pagesAffected:2,stale:0,decayed:1,watch:1});
  assert.match(summary.answers[0].answer,/Content decay screening flagged 2 findings on 2 pages \(0 stale findings, 1 decaying finding and 1 review note\)\./);
});

test('a month with no completed scan still returns the five answers',()=>{
  const summary=buildMonthlySummary({periodStart:'2026-11-01',periodEnd:'2026-11-30'});
  assert.equal(summary.answers.length,5);
  assert.equal(summary.scanCount,0);
  assert.match(summary.answers[0].answer,/No completed monitoring scan covered this period/);
  assert.match(summary.answers[4].answer,/scheduled monitoring scan/);
});

function matches(row,params){
  for(const [key,raw] of params){
    if(['select','order','limit'].includes(key))continue;
    const value=row[key]===undefined||row[key]===null?undefined:String(row[key]);
    if(value===undefined)return false;
    if(raw.startsWith('eq.')&&value!==raw.slice(3))return false;
    if(raw.startsWith('in.(')){
      const list=raw.slice(4,-1).split(',');
      if(!list.includes(value))return false;
    }
  }
  return true;
}

function fakeDb(state){
  return async function db(path,opts={}){
    state.calls.push({path,opts});
    const [table,query='']=path.split('?');
    if(!state.tables[table])throw new Error('Unexpected database path: '+path);
    const params=new URLSearchParams(query);
    let rows=state.tables[table].filter(row=>matches(row,params));
    const order=params.get('order');
    if(order){
      const [field,dir]=order.split('.');
      rows=[...rows].sort((a,b)=>String(a[field]||'').localeCompare(String(b[field]||''))*(dir==='desc'?-1:1));
    }
    const limit=Number(params.get('limit'));
    if(limit>0)rows=rows.slice(0,limit);
    if(opts.method==='PATCH'){
      for(const row of rows)Object.assign(row,opts.body);
      return String(opts.headers?.Prefer||'').includes('return=representation')?rows.map(row=>({...row})):[];
    }
    if(opts.method==='POST'){
      const added=(Array.isArray(opts.body)?opts.body:[opts.body]).map(row=>({id:crypto.randomUUID(),...row}));
      for(const row of added)state.tables[table].push(row);
      return String(opts.headers?.Prefer||'').includes('return=representation')?added.map(row=>({...row})):[];
    }
    return rows.map(row=>({...row}));
  };
}

function baseState(overrides={}){
  return {
    calls:[],
    tables:{
      geo_subscriptions:overrides.geo_subscriptions||[{user_id:owner,plan:'starter'}],
      websites:overrides.websites||[{id:websiteId,owner_id:owner,url:'https://sample.example/',url_host:'sample.example',name:'Sample'}],
      scans:overrides.scans||[
        scan(scanOne,'2026-11-05T10:00:00Z'),
        scan(scanTwo,'2026-11-19T10:00:00Z'),
        scan('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','2026-12-02T10:00:00Z')
      ],
      scan_comparisons:overrides.scan_comparisons||[
        {scan_id:scanOne,previous_scan_id:null,newly_detected:['fp-a'],resolved:[],recurring:[]},
        {scan_id:scanTwo,previous_scan_id:scanOne,newly_detected:[],resolved:['fp-a'],recurring:['fp-b']}
      ],
      scan_results:overrides.scan_results||[
        {scan_id:scanOne,fingerprint:'fp-a',payload:{title:'Missing schema',severity:'high'}},
        {scan_id:scanTwo,fingerprint:'fp-b',payload:{title:'Broken canonical',severity:'critical'}}
      ],
      scan_decay:overrides.scan_decay||[
        {scan_id:scanOne,url:'https://sample.example/old',band:'stale',severity:'high'},
        {scan_id:scanTwo,url:'https://sample.example/',band:'stale',severity:'high'},
        {scan_id:scanTwo,url:'https://sample.example/pricing',band:'decayed',severity:'medium'}
      ],
      notification_prefs:overrides.notification_prefs||[],
      monthly_summaries:overrides.monthly_summaries||[],
      activity:overrides.activity||[]
    }
  };
}

function handlerFor(state,{env={APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true'},sendNotice,now=new Date('2026-12-15T12:00:00Z'),customerEmail=async()=> 'customer@example.com'}={}){
  const notices=[];
  const handler=createMonthlySummariesHandler({
    db:fakeDb(state),
    env,
    now:()=>now,
    customerEmail,
    sendNotice:sendNotice||(async notice=>{notices.push(notice);})
  });
  return {handler,notices};
}

test('stores one summary per website and sends it through the owner notice',async()=>{
  const state=baseState();
  const {handler,notices}=handlerFor(state);
  const first=JSON.parse((await handler()).body);

  assert.deepEqual(first.period,{start:'2026-11-01',end:'2026-11-30'});
  assert.equal(first.generated,1);
  assert.equal(first.sent,1);
  assert.equal(state.tables.monthly_summaries.length,1);
  const summary=state.tables.monthly_summaries[0];
  assert.equal(summary.website_id,websiteId);
  assert.equal(summary.period_start,'2026-11-01');
  assert.equal(summary.scan_count,2);
  assert.equal(summary.answers.length,5);
  assert.equal(summary.state,'sent');
  assert.equal(notices.length,1);
  assert.equal(notices[0].lastName,'Monthly Monitoring Summary');
  for(const question of MONTHLY_QUESTIONS) assert.ok(notices[0].message.includes(question.question),question.key);
  assert.match(notices[0].message,/Website: https:\/\/sample\.example\//);
  assert.match(notices[0].message,/customer@example\.com/);
  assert.match(notices[0].message,/Completed scans: 2/);

  const second=JSON.parse((await handler()).body);
  assert.equal(second.generated,0);
  assert.equal(second.skipped,1);
  assert.equal(notices.length,1,'an already sent month is not emailed twice');
});

test('the stored summary and notice include page change counts for the latest scan',async()=>{
  const state=baseState();
  state.tables.activity.push(
    {website_id:websiteId,event_type:'scan_page_changes',payload:{scanId:scanOne,added:9,updated:9,removed:9,unchanged:0},created_at:'2026-11-05T11:00:00Z'},
    {website_id:websiteId,event_type:'scan_page_changes',payload:{scanId:scanTwo,added:2,updated:1,removed:1,unchanged:5,complete:true},created_at:'2026-11-19T11:00:00Z'}
  );
  const {handler,notices}=handlerFor(state);
  await handler();

  const summary=state.tables.monthly_summaries[0];
  assert.deepEqual(summary.counts.changes,{status:'changed',added:2,updated:1,removed:1,unchanged:5});
  assert.match(notices[0].message,/2 added pages, 1 updated page and 1 removed page/);
});

test('the stored summary and the notice include content decay counts',async()=>{
  const state=baseState();
  const {handler,notices}=handlerFor(state);
  await handler();

  const summary=state.tables.monthly_summaries[0];
  assert.deepEqual(summary.counts.decay,{findings:2,pagesAffected:2,stale:1,decayed:1,watch:0});
  assert.match(notices[0].message,/Content decay screening flagged 2 findings on 2 pages/);
});

test('notification preferences keep the summary but skip delivery',async()=>{
  const state=baseState({notification_prefs:[{user_id:owner,monthly_summary:false}]});
  const {handler,notices}=handlerFor(state);
  const body=JSON.parse((await handler()).body);

  assert.equal(body.generated,1);
  assert.equal(body.sent,0);
  assert.equal(body.skipped,1);
  assert.equal(notices.length,0);
  assert.equal(state.tables.monthly_summaries[0].state,'skipped');
  assert.equal(state.tables.monthly_summaries[0].answers.length,5);
});

test('a test-site summary is stored without posting to the production contact form',async()=>{
  const state=baseState();
  let emailLookups=0;
  const {handler,notices}=handlerFor(state,{
    env:{
      APP_WORKSPACE_ENABLED:'true',
      MONITORING_ENABLED:'true',
      PUBLIC_SITE_URL:'https://aeo-test.netlify.app',
      URL:'https://aeogeosearch.com'
    },
    customerEmail:async()=>{emailLookups++;return 'customer@example.com';}
  });
  const body=JSON.parse((await handler()).body);

  assert.equal(body.generated,1);
  assert.equal(body.sent,0);
  assert.equal(body.skipped,1);
  assert.equal(emailLookups,0,'test delivery stops before looking up a customer email');
  assert.equal(notices.length,0,'no owner notice is posted');
  assert.equal(state.tables.monthly_summaries[0].state,'skipped');
  assert.equal(state.tables.monthly_summaries[0].answers.length,5);
  assert.equal(state.tables.monthly_summaries[0].notice_error,null);
});

test('a production origin still posts the owner notice',async()=>{
  const state=baseState();
  const {handler,notices}=handlerFor(state,{
    env:{
      APP_WORKSPACE_ENABLED:'true',
      MONITORING_ENABLED:'true',
      PUBLIC_SITE_URL:'https://aeogeosearch.com'
    }
  });
  const body=JSON.parse((await handler()).body);

  assert.equal(body.generated,1);
  assert.equal(body.sent,1);
  assert.equal(body.skipped,0);
  assert.equal(notices.length,1);
  assert.equal(state.tables.monthly_summaries[0].state,'sent');
});

test('a failed owner notice keeps the summary and records the error',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{sendNotice:async()=>{throw new Error('Owner notice HTTP 500');}});
  const body=JSON.parse((await handler()).body);

  assert.equal(body.generated,1);
  assert.equal(body.sent,0);
  assert.equal(body.failed,1);
  assert.equal(state.tables.monthly_summaries[0].state,'failed');
  assert.match(state.tables.monthly_summaries[0].notice_error,/HTTP 500/);
  assert.equal(state.tables.monthly_summaries[0].answers.length,5);
});

test('a website with no completed scan in the month is skipped',async()=>{
  const state=baseState({scans:[scan(scanOne,'2026-12-05T10:00:00Z')]});
  const {handler,notices}=handlerFor(state);
  const body=JSON.parse((await handler()).body);

  assert.equal(body.generated,0);
  assert.equal(body.skipped,1);
  assert.equal(state.tables.monthly_summaries.length,0);
  assert.equal(notices.length,0);
});

test('a failed owner notice is retried on the next daily run',async()=>{
  const state=baseState();
  const first=handlerFor(state,{
    now:new Date('2026-12-15T12:00:00Z'),
    sendNotice:async()=>{throw new Error('Owner notice HTTP 500');}
  });
  const firstBody=JSON.parse((await first.handler()).body);
  assert.equal(firstBody.generated,1);
  assert.equal(firstBody.failed,1);
  assert.equal(state.tables.monthly_summaries.length,1);
  assert.equal(state.tables.monthly_summaries[0].state,'failed');

  const second=handlerFor(state,{now:new Date('2026-12-16T12:00:00Z')});
  const secondBody=JSON.parse((await second.handler()).body);
  assert.equal(secondBody.generated,1);
  assert.equal(secondBody.sent,1);
  assert.equal(secondBody.failed,0);
  assert.equal(state.tables.monthly_summaries.length,1,'the retry updates the existing month');
  assert.equal(state.tables.monthly_summaries[0].state,'sent');
  assert.equal(second.notices.length,1,'the failed month is sent once the notice succeeds');
});

test('a late scan is picked up on a later daily run',async()=>{
  const state=baseState({scans:[scan(scanTwo,'2026-12-02T10:00:00Z')]});
  const first=handlerFor(state,{now:new Date('2026-12-15T12:00:00Z')});
  const firstBody=JSON.parse((await first.handler()).body);
  assert.equal(firstBody.generated,0);
  assert.equal(firstBody.skipped,1);
  assert.equal(state.tables.monthly_summaries.length,0);

  state.tables.scans.push(scan('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee','2026-11-30T23:00:00Z'));
  const lateScan='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  state.tables.scan_comparisons.push({scan_id:lateScan,previous_scan_id:null,newly_detected:['fp-late'],resolved:[],recurring:[]});
  state.tables.scan_results.push({scan_id:lateScan,fingerprint:'fp-late',payload:{title:'Late finding',severity:'medium'}});

  const second=handlerFor(state,{now:new Date('2026-12-16T12:00:00Z')});
  const secondBody=JSON.parse((await second.handler()).body);
  assert.equal(secondBody.generated,1);
  assert.equal(secondBody.sent,1);
  assert.equal(state.tables.monthly_summaries.length,1);
  assert.equal(state.tables.monthly_summaries[0].scan_count,1);
  assert.equal(second.notices.length,1);
  assert.match(second.notices[0].message,/Completed scans: 1/);
});

test('inactive gates do not read or write the summary tables',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{env:{APP_WORKSPACE_ENABLED:'false',MONITORING_ENABLED:'true'}});
  const body=JSON.parse((await handler()).body);

  assert.deepEqual(body,{ok:true,active:false});
  assert.equal(state.calls.length,0);
});

test('postOwnerNotice uses the existing contact form channel',async()=>{
  let request;
  const fetchImpl=async(url,options)=>{request={url,options};return {status:200,headers:{get:()=>null}};};
  await postOwnerNotice({lastName:'Monthly Monitoring Summary',message:'Five answers',fetchImpl});

  assert.equal(request.url,'https://aeogeosearch.com/');
  assert.equal(request.options.method,'POST');
  const body=new URLSearchParams(request.options.body);
  assert.equal(body.get('form-name'),'contact');
  assert.equal(body.get('firstName'),'AEO GEO Search');
  assert.equal(body.get('lastName'),'Monthly Monitoring Summary');
  assert.equal(body.get('email'),'michellesilerschmidt@gmail.com');
  assert.equal(body.get('message'),'Five answers');
});
