'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createScanHandler}=require('../netlify/functions/run-scan-background');
const {fingerprintForFix}=require('../netlify/functions/lib/verification');
const {resultRows,comparisonRow,allowanceText,pageLimitFor}=require('../netlify/functions/lib/scan-runner');

const now=new Date('2026-11-28T12:00:00Z');
const owner='11111111-1111-4111-8111-111111111111';
const site='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scanId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const previousId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const jobId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const findingId='ffffffff-ffff-4fff-8fff-ffffffffffff';
const issueId='99999999-9999-4999-8999-999999999999';

function fix(id,page='https://sample.example/'){
  return {id,title:id+' title',pillar:'tech',priority:'High',fix:'Fix '+id,affected:[page]};
}
const fixA=fix('schema_validator');
const fixB=fix('freshness','https://sample.example/blog/');
const fixC=fix('sitemap_depth','https://sample.example/pricing/');
const fpA=fingerprintForFix(fixA),fpB=fingerprintForFix(fixB),fpC=fingerprintForFix(fixC);

function matches(row,params){
  for(const [key,raw] of params){
    if(['select','order','limit'].includes(key))continue;
    const value=row[key]===undefined||row[key]===null?undefined:String(row[key]);
    if(value===undefined)return false;
    if(raw.startsWith('eq.')&&value!==raw.slice(3))return false;
    if(raw.startsWith('neq.')&&value===raw.slice(4))return false;
    if(raw.startsWith('in.(')){
      const list=raw.slice(4,-1).split(',');
      if(!list.includes(value))return false;
    }
    if(raw.startsWith('gte.')&&!(value>=raw.slice(4)))return false;
    if(raw.startsWith('lte.')&&!(value<=raw.slice(4)))return false;
    if(raw.startsWith('gt.')&&!(value>raw.slice(3)))return false;
    if(raw.startsWith('lt.')&&!(value<raw.slice(3)))return false;
  }
  return true;
}

function fakeDb(state){
  const tables=state.tables;
  return async function db(path,opts={}){
    state.calls.push({path,opts});
    if(path.startsWith('rpc/')){
      if(path==='rpc/geo_reserve_job'){state.reserveCalls.push(opts.body);return state.reserveResponse;}
      if(path==='rpc/geo_finish_job'){state.finishCalls.push(opts.body);return null;}
      throw new Error('Unexpected RPC: '+path);
    }
    const [table,query='']=path.split('?');
    if(!tables[table])throw new Error('Unexpected database path: '+path);
    const params=new URLSearchParams(query);
    let rows=tables[table].filter(row=>matches(row,params));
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
      const added=Array.isArray(opts.body)?opts.body:[opts.body];
      for(const row of added)tables[table].push({...row});
      return String(opts.headers?.Prefer||'').includes('return=representation')?added:[];
    }
    return rows.map(row=>({...row}));
  };
}

function baseState(overrides={}){
  const state={
    calls:[],reserveCalls:[],finishCalls:[],
    reserveResponse:{allowed:true,id:jobId,page_limit:25,scan_reserved:true},
    tables:{
      scans:overrides.scans||[{id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}],
      websites:[{id:site,url:'https://sample.example/',url_host:'sample.example',owner_id:owner}],
      geo_subscriptions:[{user_id:owner,billing_mode:'live'}],
      scan_results:overrides.scan_results||[],
      scan_comparisons:[],
      findings:overrides.findings||[],
      issues:overrides.issues||[],
      activity:[]
    }
  };
  return state;
}

function handlerFor(state,{crawl,verifySignature=()=>true}={}){
  const db=fakeDb(state);
  const calls={crawl:0};
  const handler=createScanHandler({
    db,
    now:()=>now,
    verifySignature,
    crawl:async(url,options)=>{
      calls.crawl++;
      calls.url=url;
      calls.options=options;
      return crawl?crawl(url,options):{score:80,pageCount:2,target:url,fixes:[fixA]};
    }
  });
  return {handler,calls};
}

function event(id=scanId){
  return {body:JSON.stringify({id}),headers:{}};
}

test('claims a queued scan, reserves one scan, and closes it through geo_finish_job',async()=>{
  const state=baseState();
  const {handler,calls}=handlerFor(state);
  const response=await handler(event());
  const body=JSON.parse(response.body);

  assert.equal(response.statusCode,200);
  assert.equal(body.status,'done');
  assert.equal(calls.crawl,1);
  assert.equal(calls.options.pageLimit,25);
  assert.equal(state.reserveCalls.length,1);
  assert.equal(state.reserveCalls[0].p_request,scanId);
  assert.equal(state.reserveCalls[0].p_scan,true);
  assert.equal(state.reserveCalls[0].p_pages,25);
  assert.equal(state.reserveCalls[0].p_billing_mode,'live');
  assert.equal(state.finishCalls.length,1);
  assert.equal(state.finishCalls[0].p_job,jobId);
  assert.equal(state.finishCalls[0].p_report.pageCount,2);
  assert.equal(state.tables.scans[0].status,'done');
  assert.equal(state.tables.scans[0].pages_scanned,2);
  assert.equal(state.tables.scans[0].source_job_id,jobId);
  assert.equal(state.tables.scan_results.length,1);
});

test('reserves in the billing mode recorded on the subscription',async()=>{
  const state=baseState();
  state.tables.geo_subscriptions=[{user_id:owner,billing_mode:'test'}];
  const {handler}=handlerFor(state);
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.equal(state.reserveCalls.length,1);
  assert.equal(state.reserveCalls[0].p_billing_mode,'test');
});

test('a scan that is no longer queued is not claimed a second time',async()=>{
  const state=baseState();
  const {handler,calls}=handlerFor(state);
  await handler(event());
  const second=await handler(event());

  assert.equal(JSON.parse(second.body).skipped,'not_queued');
  assert.equal(calls.crawl,1);
  assert.equal(state.reserveCalls.length,1);
  assert.equal(state.finishCalls.length,1);
});

test('writes one result per fingerprint, records the diff and reopens a regressed issue',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01'},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_results:[
      {scan_id:previousId,fingerprint:fpA,present:true,payload:{}},
      {scan_id:previousId,fingerprint:fpB,present:true,payload:{}}
    ],
    findings:[{id:findingId,website_id:site,fingerprint:fpA}],
    issues:[{id:issueId,website_id:site,finding_id:findingId,status:'resolved'}]
  });
  const {handler}=handlerFor(state,{
    crawl:async(url)=>({score:82,pageCount:2,target:url,fixes:[fixA,fixC]})
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.newlyDetected,1);
  assert.equal(body.resolved,1);
  assert.equal(body.recurring,1);
  assert.equal(body.reopened,1);

  const comparison=state.tables.scan_comparisons[0];
  assert.equal(comparison.scan_id,scanId);
  assert.equal(comparison.previous_scan_id,previousId);
  assert.deepEqual(comparison.newly_detected,[fpC]);
  assert.deepEqual(comparison.resolved,[fpB]);
  assert.deepEqual(comparison.recurring,[fpA]);

  const written=state.tables.scan_results.filter(row=>row.scan_id===scanId);
  assert.deepEqual(written.map(row=>row.fingerprint).sort(),[fpA,fpC].sort());

  assert.equal(state.tables.issues[0].status,'reopened');
  assert.equal(state.tables.issues[0].verification,'failed');
  assert.ok(state.tables.activity.some(row=>row.event_type==='scan_reopened_issues'));
});

test('stops before crawling when the plan allowance refuses the scan',async()=>{
  const state=baseState();
  state.reserveResponse={allowed:false,reason:'scan_limit_reached'};
  const {handler,calls}=handlerFor(state);
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'allowance');
  assert.equal(body.reason,'scan_limit_reached');
  assert.equal(calls.crawl,0);
  assert.equal(state.finishCalls.length,0);
  assert.equal(state.tables.scan_results.length,0);
  assert.equal(state.tables.scan_comparisons.length,0);
  assert.equal(state.tables.scans[0].status,'failed');
  assert.equal(state.tables.scans[0].error,allowanceText('scan_limit_reached'));
});

test('releases the reservation when the crawl fails',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{crawl:async()=>{throw new Error('Website unreachable');}});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(state.tables.scans[0].status,'failed');
  assert.equal(state.finishCalls.length,1);
  assert.ok(state.finishCalls[0].p_error.includes('Website unreachable'));
  assert.equal(state.tables.scan_comparisons.length,0);
});

test('rejects a scan id with a bad signature before claiming',async()=>{
  const state=baseState();
  const {handler,calls}=handlerFor(state,{verifySignature:()=>false});
  const response=await handler(event());

  assert.equal(response.statusCode,401);
  assert.equal(calls.crawl,0);
  assert.equal(state.reserveCalls.length,0);
  assert.equal(state.tables.scans[0].status,'queued');
});

test('result rows and comparison rows use the audit fingerprint and the crawl ceiling',()=>{
  const rows=resultRows(scanId,[fixA,{...fixA}]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].scan_id,scanId);
  assert.equal(rows[0].fingerprint,fpA);
  assert.equal(rows[0].payload.page,'https://sample.example/');

  const comparison=comparisonRow({scanId,previousScanId:previousId,previous:[fpA,fpB],current:[fpA,fpC]});
  assert.deepEqual(comparison.newly_detected,[fpC]);
  assert.deepEqual(comparison.resolved,[fpB]);
  assert.deepEqual(comparison.recurring,[fpA]);

  assert.equal(pageLimitFor(10),10);
  assert.equal(pageLimitFor(200),25);
  assert.equal(pageLimitFor(0),25);
});
