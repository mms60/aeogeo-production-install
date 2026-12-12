'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createScanHandler}=require('../netlify/functions/run-scan-background');
const {fingerprintForFix}=require('../netlify/functions/lib/verification');
const {resultRows,comparisonRow,allowanceText,pageLimitFor,isMissingColumnError}=require('../netlify/functions/lib/scan-runner');
const {normalizeUrl,snapshotFor,fingerprintForPageChange}=require('../netlify/functions/lib/page-changes');
const {fingerprintForHealth}=require('../netlify/functions/lib/technical-health');
const {summarizeComparisons}=require('../netlify/functions/lib/monthly-summary');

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
      scan_decay:overrides.scan_decay||[],
      scan_pages:overrides.scan_pages||[],
      scan_health:overrides.scan_health||[],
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

test('a crawl that throws after reserving releases the scan and page reservation',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{crawl:async()=>{throw new Error('Crawler timed out');}});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(state.reserveCalls.length,1,'the scan reserved before it was crawled');
  assert.equal(state.reserveCalls[0].p_scan,true,'the failed run held a scan slot');
  assert.ok(state.reserveCalls[0].p_pages>0,'and a page reservation');
  assert.equal(state.finishCalls.length,1,'exactly one finish closes the reservation');
  assert.equal(state.finishCalls[0].p_job,jobId);
  assert.deepEqual(state.finishCalls[0].p_report,{pageCount:0},'a failed crawl charges no pages');
  assert.match(state.finishCalls[0].p_error,/Crawler timed out/);
  assert.equal(state.tables.scans[0].status,'failed');
  assert.equal(state.tables.scans[0].source_job_id,jobId);
  assert.equal(state.tables.scan_results.length,0);
  assert.equal(state.tables.scans.filter(row=>row.status==='done').length,0,'no scan is recorded as done');
});

test('the reservation is still released when the failed scan row cannot be updated',async()=>{
  const state=baseState();
  const base=fakeDb(state);
  const db=async(path,opts={})=>{
    // The failure bookkeeping may fail on its own; the allowance release must not
    // depend on it, or the same-day retry would be refused a reservation.
    if(opts.method==='PATCH'&&path.includes('status=in.(queued,running)'))throw new Error('scans update failed');
    return base(path,opts);
  };
  const handler=createScanHandler({
    db,now:()=>now,verifySignature:()=>true,
    crawl:async()=>{throw new Error('Crawler crashed');}
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(state.reserveCalls.length,1);
  assert.equal(state.finishCalls.length,1,'the release is attempted independently of the scan row');
  assert.equal(state.finishCalls[0].p_job,jobId);
  assert.deepEqual(state.finishCalls[0].p_report,{pageCount:0});
  assert.match(state.finishCalls[0].p_error,/Crawler crashed/);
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

// Decay HTML shapes for the monitoring pass. The unfixed page has no H1 and an
// old copyright year; the fixed one is current, dated and substantial.
function decayHtml({fixed=false}={}){
  if(fixed){
    return '<html><head><title>Commercial cleaning</title>'
      +'<script type="application/ld+json">{"@type":"Article","dateModified":"2026-11-01","author":{"@type":"Person","name":"A"}}</script>'
      +'</head><body><h1>Commercial cleaning in McKinney</h1><p>'
      +'We clean offices and explain what the service covers for local businesses. '.repeat(40)
      +'</p><p>\u00a9 2026</p></body></html>';
  }
  // The copyright line sits in the body: the crawler strips footer text before
  // collecting the year signal, so a footer would never produce this finding.
  return '<html><head><title>Old services page</title></head><body>'
    +'<p>Short copy about cleaning.</p><p>\u00a9 2023</p></body></html>';
}

function decayCrawl(html){
  return async(url,options)=>{
    options.onPageHtml(html,url);
    return {score:70,pageCount:1,target:url,fixes:[]};
  };
}

test('the crawl hands page HTML to the decay pass and new decay opens issues',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{crawl:decayCrawl(decayHtml())});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.ok(body.decay,'the scan reports its decay counts');
  const rows=state.tables.scan_decay;
  assert.ok(rows.length>0);
  assert.ok(rows.every(row=>row.scan_id===scanId&&row.website_id===site));
  const codes=rows.map(row=>row.code);
  assert.ok(codes.includes('structure_missing_h1'));
  assert.ok(codes.includes('outdated_data_copyright_year'));
  assert.ok(rows.every(row=>row.band==='stale'||row.band==='decayed'||row.band==='watch'));

  // The technical-health pass also runs on this HTML; decay's own issues are
  // what this assertion is about.
  const created=state.tables.issues.filter(issue=>issue.recommended_tool==='content_decay');
  assert.equal(created.length,body.decay.created);
  assert.ok(created.length>0);
  for(const issue of created){
    assert.equal(issue.website_id,site);
    assert.equal(issue.recommended_tool,'content_decay');
    assert.equal(issue.status,'new');
    assert.ok(issue.issue_key,'a stable key is required');
    assert.ok(issue.evidence.code);
    assert.ok(['high','medium'].includes(issue.severity),'only work, not review notes');
  }
  const reviewNotes=rows.filter(row=>row.severity==='low').map(row=>row.fingerprint);
  for(const fingerprint of reviewNotes){
    assert.ok(!created.some(issue=>issue.issue_key===fingerprint),'low findings stay out of the issue list');
  }
  assert.ok(state.tables.activity.some(row=>row.event_type==='scan_decay'));
});

test('a later scan that no longer finds the decay completes its issue',async()=>{
  const staleFingerprint='0'.repeat(32);
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01'},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_decay:[{scan_id:previousId,website_id:site,url:'https://sample.example/',fingerprint:staleFingerprint,code:'outdated_data_copyright_year',severity:'medium',band:'decayed',title:'Copyright line names an earlier year'}],
    issues:[{id:issueId,website_id:site,issue_key:staleFingerprint,status:'in_progress',verification:'unverified',page_url:'https://sample.example/',recommended_tool:'content_decay'}]
  });
  const {handler}=handlerFor(state,{crawl:decayCrawl(decayHtml({fixed:true}))});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.equal(body.decay.completed,1);
  assert.equal(state.tables.issues[0].status,'completed');
  assert.equal(state.tables.issues[0].verification,'verified');
  assert.ok(state.tables.issues[0].date_completed);
  const remaining=state.tables.scan_decay.filter(row=>row.scan_id===scanId);
  assert.equal(remaining.length,0,'a fixed page records no decay');
});

test('a truncated scan that never reached the page leaves its issue open',async()=>{
  const staleFingerprint='1'.repeat(32);
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01'},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_decay:[{scan_id:previousId,website_id:site,url:'https://sample.example/deep/services',fingerprint:staleFingerprint,code:'outdated_data_copyright_year',severity:'medium',band:'decayed',title:'Copyright line names an earlier year'}],
    issues:[{id:issueId,website_id:site,issue_key:staleFingerprint,status:'in_progress',verification:'unverified',page_url:'https://sample.example/deep/services',recommended_tool:'content_decay'}]
  });
  // The page-limit cutoff means only the home page was analysed this run.
  const {handler}=handlerFor(state,{
    crawl:async(url,options)=>{
      options.onPageHtml(decayHtml({fixed:true}),url);
      return {score:95,pageCount:25,target:url,partial:true,fixes:[]};
    }
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.equal(body.decay.completed,0,'absence from a truncated crawl is not a fix');
  assert.equal(body.decay.unverified,1);
  assert.equal(state.tables.issues[0].status,'in_progress');
  assert.equal(state.tables.issues[0].verification,'unverified');
});

test('a decay failure does not fail a scan that already paid for its pages',async()=>{
  const state=baseState();
  delete state.tables.scan_decay;
  const {handler}=handlerFor(state,{crawl:decayCrawl(decayHtml())});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.equal(body.decay,null);
  assert.equal(state.finishCalls.length,1,'the reservation is still closed');
  assert.ok(state.tables.activity.some(row=>row.event_type==='scan_decay_failed'));
});

// Page HTML for the change pass. Same URL, different text is an update.
// Complete enough that the technical-health pass finds nothing to open on a
// healthy fixture page; tests that need a problem add it explicitly.
function pageHtml(title,text){return '<html lang="en"><head><title>'+title+'</title>'
  +'<meta name="description" content="'+title+' summary.">'
  +'<meta name="viewport" content="width=device-width, initial-scale=1">'
  +'<link rel="canonical" href="https://sample.example/">'
  +'<script type="application/ld+json">{"@type":"WebPage"}</script>'
  +'</head><body><h1>'+title+'</h1><p>'+text+'</p></body></html>';}
function pagesCrawl(pages,{partial=false,truncated=false,skipped=[]}={}){
  return async(url,options)=>{
    for(const page of pages)options.onPageHtml(page.html,page.url);
    return {score:80,pageCount:pages.length,target:url,partial,truncated,skipped,fixes:[]};
  };
}
const homePage={url:'https://sample.example/',html:pageHtml('Home','We clean offices.')};
const servicesPage={url:'https://sample.example/services',html:pageHtml('Services','Old service copy.')};
const oldPage={url:'https://sample.example/old',html:pageHtml('Old','Retired page.')};

test('a baseline scan stores page hashes and reports no changes',async()=>{
  const state=baseState();
  const {handler}=handlerFor(state,{crawl:pagesCrawl([homePage,servicesPage])});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'done');
  assert.deepEqual(body.pageChanges,{pages:2,added:0,updated:0,removed:0,unchanged:0,complete:true});
  const rows=state.tables.scan_pages.filter(row=>row.scan_id===scanId);
  assert.equal(rows.length,2);
  assert.ok(rows.every(row=>row.website_id===site&&row.content_hash&&row.word_count>0));
  assert.ok(state.tables.activity.some(row=>row.event_type==='scan_page_changes'));
});

test('a later complete scan reports added, updated and removed pages',async()=>{
  const previous=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage,oldPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site}))
  });
  const {handler}=handlerFor(previous,{
    crawl:pagesCrawl([
      homePage,
      {url:servicesPage.url,html:pageHtml('Services','New service copy.')},
      {url:'https://sample.example/pricing',html:pageHtml('Pricing','New pricing page.')}
    ])
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.added,1);
  assert.equal(body.pageChanges.updated,1);
  assert.equal(body.pageChanges.removed,1);
  assert.equal(body.pageChanges.unchanged,1);
  const event_=previous.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(event_.payload.added,1);
  assert.equal(previous.tables.scan_pages.filter(row=>row.scan_id===scanId).length,3);
});

test('a truncated scan reports no removed pages and no updates to absent pages',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage,oldPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site}))
  });
  const {handler}=handlerFor(state,{crawl:pagesCrawl([{url:homePage.url,html:pageHtml('Home','We clean offices and warehouses.')}],{partial:true,truncated:true})});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.complete,false);
  assert.equal(body.pageChanges.removed,0,'absence from a truncated crawl is not a removal');
  assert.equal(body.pageChanges.updated,1,'the one page the crawl did reach is still comparable');
  assert.equal(state.tables.scan_pages.filter(row=>row.scan_id===scanId).length,1);
  assert.equal(state.tables.scans[1].crawl_complete,false);
});

test('a robots-skipped page keeps the crawl complete and is not reported removed',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site}))
  });
  // The audit report still calls itself partial because a skip left a page
  // unread, but the crawl did not stop early: the queue was exhausted.
  const {handler}=handlerFor(state,{
    crawl:pagesCrawl([homePage],{
      partial:true,
      truncated:false,
      skipped:[{url:servicesPage.url,reason:'Disallowed by robots.txt'}]
    })
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.complete,true,'a skip does not make the crawl incomplete');
  assert.equal(body.pageChanges.removed,0,'a known skipped page is not removed');
  const scan=state.tables.scans.find(row=>row.id===scanId);
  assert.equal(scan.crawl_complete,true);
  assert.deepEqual(scan.skipped_urls,[servicesPage.url]);
});

test('a redirect that fires onPageHtml twice for one URL writes one snapshot row',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[{...snapshotFor(homePage),scan_id:previousId,website_id:site}]
  });
  // A redirect delivers the same final document twice, once with a fragment.
  const {handler}=handlerFor(state,{
    crawl:async(url,options)=>{
      options.onPageHtml(homePage.html,homePage.url);
      options.onPageHtml(homePage.html,homePage.url+'#hero');
      return {score:80,pageCount:1,target:url,truncated:false,skipped:[],fixes:[]};
    }
  });
  const body=JSON.parse((await handler(event())).body);

  assert.ok(body.pageChanges,'the page-change pass survives a duplicate URL');
  assert.equal(body.pageChanges.unchanged,1);
  assert.equal(body.pageChanges.added,0);
  assert.equal(body.pageChanges.removed,0);
  const rows=state.tables.scan_pages.filter(row=>row.scan_id===scanId);
  assert.equal(rows.length,1,'one scan_pages row per normalized URL');
  assert.equal(rows[0].url,normalizeUrl(homePage.url));
});

test('an unusable URL drops only that page, not the whole batch',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[{...snapshotFor(homePage),scan_id:previousId,website_id:site}]
  });
  // A URL this long cannot fit the (scan_id, url) btree entry, so storing it
  // would reject every page in the batch.
  const longUrl='https://sample.example/'+'a'.repeat(2500);
  const {handler}=handlerFor(state,{
    crawl:async(url,options)=>{
      options.onPageHtml(homePage.html,homePage.url);
      options.onPageHtml(pageHtml('Long','Pathological URL'),longUrl);
      return {score:80,pageCount:2,target:url,truncated:false,skipped:[],fixes:[]};
    }
  });
  const body=JSON.parse((await handler(event())).body);

  assert.ok(body.pageChanges,'the page-change pass survives an unusable URL');
  assert.equal(body.pageChanges.unchanged,1);
  const rows=state.tables.scan_pages.filter(row=>row.scan_id===scanId);
  assert.equal(rows.length,1,'only the storable page is written');
  assert.equal(rows[0].url,normalizeUrl(homePage.url));
});

test('a complete scan with no page snapshots is not used as the page-change baseline',async()=>{
  const olderId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const state=baseState({
    scans:[
      {id:olderId,website_id:site,status:'done',created_at:'2026-11-10T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      // This scan finished and is marked complete, but its page-change pass
      // failed, so it has no scan_pages rows and would make every page look new.
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[
      {...snapshotFor(homePage),scan_id:olderId,website_id:site,created_at:'2026-11-10T12:00:00Z'},
      {...snapshotFor(servicesPage),scan_id:olderId,website_id:site,created_at:'2026-11-10T12:00:01Z'}
    ]
  });
  const {handler}=handlerFor(state,{crawl:pagesCrawl([homePage,servicesPage])});
  const body=JSON.parse((await handler(event())).body);

  assert.deepEqual(body.pageChanges,{pages:2,added:0,updated:0,removed:0,unchanged:2,complete:true});
  const logged=state.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(logged.payload.added,0,'the last recorded snapshots are the baseline');
});

test('the baseline search skips a snapshot-bearing scan that never finished',async()=>{
  const unfinishedId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const olderId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const state=baseState({
    scans:[
      {id:olderId,website_id:site,status:'done',created_at:'2026-11-10T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      // The most recent scan with snapshots never finished, so its rows are not
      // a baseline. The done scan after it lost its page-change rows.
      {id:unfinishedId,website_id:site,status:'failed',created_at:'2026-11-25T12:00:00Z',period_start:'2026-11-01'},
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-28T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[
      {...snapshotFor(homePage),scan_id:olderId,website_id:site,created_at:'2026-11-10T12:00:00Z'},
      {...snapshotFor(servicesPage),scan_id:olderId,website_id:site,created_at:'2026-11-10T12:00:01Z'},
      // A page the unfinished run saw, which the older baseline never had.
      {url:'https://sample.example/retired',content_hash:'deadbeef',title:'Retired',scan_id:unfinishedId,website_id:site,created_at:'2026-11-25T12:00:00Z'}
    ]
  });
  const {handler}=handlerFor(state,{crawl:pagesCrawl([homePage,servicesPage])});
  const body=JSON.parse((await handler(event())).body);

  assert.deepEqual(body.pageChanges,{pages:2,added:0,updated:0,removed:0,unchanged:2,complete:true},
    'the newest finished snapshot-bearing scan is the baseline, not an empty set');
});

test('a technical health pass records facts and opens an issue for a noindex page',async()=>{
  const state=baseState();
  const noindexHtml='<html lang="en"><head><title>Home</title>'
    +'<meta name="robots" content="noindex">'
    +'<meta name="description" content="Home summary.">'
    +'<meta name="viewport" content="width=device-width">'
    +'<link rel="canonical" href="https://sample.example/">'
    +'<script type="application/ld+json">{"@type":"WebPage"}</script>'
    +'</head><body><h1>Home</h1><p>We clean offices.</p></body></html>';
  const {handler}=handlerFor(state,{crawl:pagesCrawl([{url:homePage.url,html:noindexHtml}])});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.health.issues,1);
  assert.equal(body.health.high,1);
  assert.equal(body.health.created,1);
  assert.equal(state.tables.scan_health.length,1);
  assert.equal(state.tables.scan_health[0].scan_id,scanId);
  assert.equal(state.tables.scan_health[0].noindex,true);
  assert.equal(state.tables.issues.length,1);
  assert.equal(state.tables.issues[0].recommended_tool,'technical_health');
  assert.equal(state.tables.issues[0].issue_key,fingerprintForHealth({code:'noindex',url:homePage.url}));
  assert.equal(state.tables.issues[0].severity,'high');
});

test('a fixed noindex completes its technical health issue on a later scan',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_health:[{scan_id:previousId,website_id:site,url:normalizeUrl(homePage.url),schema_types:['WebPage']}],
    issues:[{
      id:issueId,website_id:site,issue_key:fingerprintForHealth({code:'noindex',url:homePage.url}),
      status:'new',page_url:normalizeUrl(homePage.url),recommended_tool:'technical_health'
    }]
  });
  const {handler}=handlerFor(state,{crawl:pagesCrawl([homePage])});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.health.findings,0);
  assert.equal(body.health.completed,1);
  assert.equal(state.tables.issues[0].status,'completed');
  assert.equal(state.tables.issues[0].verification,'verified');
});

test('a removed schema type stays open on the next scan and closes when it returns',async()=>{
  const url=normalizeUrl(homePage.url);
  const key=fingerprintForHealth({code:'schema_type_removed',url,type:'FAQPage'});
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    // Scan N detected the removal, so its stored rows already lack FAQPage. A
    // previous-scan comparison alone would see nothing and close the issue.
    scan_health:[{scan_id:previousId,website_id:site,url,schema_types:['WebPage']}],
    issues:[{
      id:issueId,website_id:site,issue_key:key,status:'new',verification:'unverified',page_url:url,recommended_tool:'technical_health',
      evidence:{code:'schema_type_removed',schemaType:'FAQPage',url}
    }]
  });
  let calls=0;
  const {handler}=handlerFor(state,{crawl:async(target,options)=>{
    calls+=1;
    const html=calls===1
      ?pageHtml('Home','We clean offices.')
      :pageHtml('Home','We clean offices.').replace('{"@type":"WebPage"}','{"@graph":[{"@type":"WebPage"},{"@type":"FAQPage"}]}');
    options.onPageHtml(html,homePage.url);
    return {score:80,pageCount:1,target,truncated:false,skipped:[],fixes:[]};
  }});

  const stillMissing=JSON.parse((await handler(event())).body);
  assert.equal(stillMissing.health.completed,0,'scan N+1 must not close a still-missing type');
  assert.equal(state.tables.issues[0].status,'new');
  assert.equal(state.tables.issues[0].verification,'unverified');

  // Scan N+2 restores the type: now the issue may complete.
  const secondScanId='abababab-abab-4bab-8bab-abababababab';
  state.tables.scans.push({id:secondScanId,website_id:site,status:'queued',created_at:'2026-11-29T12:00:00Z',period_start:'2026-11-01'});
  const restored=JSON.parse((await handler(event(secondScanId))).body);
  assert.equal(restored.health.completed,1);
  assert.equal(state.tables.issues[0].status,'completed');
  assert.equal(state.tables.issues[0].verification,'verified');
});

test('a scan that never fetched a schema regression page leaves it open and unverified',async()=>{
  const url=normalizeUrl(homePage.url);
  const key=fingerprintForHealth({code:'schema_type_removed',url,type:'FAQPage'});
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_health:[{scan_id:previousId,website_id:site,url,schema_types:['WebPage']}],
    issues:[{
      id:issueId,website_id:site,issue_key:key,status:'new',verification:'unverified',page_url:url,recommended_tool:'technical_health',
      evidence:{code:'schema_type_removed',schemaType:'FAQPage',url}
    }]
  });
  // The crawl reads only services, so the regression page has no facts this run.
  const {handler}=handlerFor(state,{
    crawl:async(target,options)=>{
      options.onPageHtml(pageHtml('Services','Service copy.'),servicesPage.url);
      return {score:80,pageCount:1,target,partial:true,truncated:true,skipped:[],fixes:[]};
    }
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.health.pages,1);
  assert.equal(body.health.completed,0,'an unread page cannot prove the type came back');
  assert.equal(body.health.unverified,1);
  assert.equal(state.tables.issues[0].status,'new');
  assert.equal(state.tables.issues[0].verification,'unverified');
  assert.equal(state.tables.issues[0].date_completed,undefined);
});

test('a page is only new when the previous crawl was complete',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01'},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[{...snapshotFor(homePage),scan_id:previousId,website_id:site}]
  });
  const {handler}=handlerFor(state,{crawl:pagesCrawl([homePage,{url:'https://sample.example/pricing',html:pageHtml('Pricing','Pricing page.')}])});
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.added,0);
  assert.equal(body.pageChanges.removed,0);
});

test('a scheduled scan automatically verifies a completed audit finding when its metric passes',async()=>{
  const state=baseState({
    findings:[{id:findingId,website_id:site,title:'Fix the entity markup',page_url:'https://sample.example/'}],
    issues:[{
      id:issueId,website_id:site,finding_id:findingId,title:'Fix the entity markup',
      status:'completed',verification:'pending',page_url:'https://sample.example/',evidence:{},
      date_completed:'2026-11-27T12:00:00Z'
    }]
  });
  const {handler}=handlerFor(state,{
    crawl:async url=>({
      score:80,pageCount:1,target:url,fixes:[],
      pages:[{url:'https://sample.example/',metrics:[{name:'Fix the entity markup',score:90}]}]
    })
  });
  const body=JSON.parse((await handler(event())).body);

  assert.deepEqual(body.rechecks,{checked:1,verified:1,stillPresent:0,inconclusive:0});
  assert.equal(state.tables.issues[0].status,'completed');
  assert.equal(state.tables.issues[0].verification,'verified');
  assert.ok(state.tables.activity.some(row=>row.event_type==='verification.verified'&&row.payload.automatic===true));
});

test('a scheduled scan sends a still-failing completed finding back to rechecking',async()=>{
  const state=baseState({
    findings:[{id:findingId,website_id:site,title:'Fix the entity markup',page_url:'https://sample.example/'}],
    issues:[{
      id:issueId,website_id:site,finding_id:findingId,title:'Fix the entity markup',
      status:'completed',verification:'pending',page_url:'https://sample.example/',evidence:{},
      date_completed:'2026-11-27T12:00:00Z'
    }]
  });
  const {handler}=handlerFor(state,{
    crawl:async url=>({
      score:70,pageCount:1,target:url,fixes:[],
      pages:[{url:'https://sample.example/',metrics:[{name:'Fix the entity markup',score:20}]}]
    })
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.rechecks.stillPresent,1);
  assert.equal(state.tables.issues[0].status,'needs_rechecking');
  assert.equal(state.tables.issues[0].verification,'failed');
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

test('a finding is only resolved when its pages were fetched',()=>{
  const rows=[
    {fingerprint:fpA,payload:{page:'https://sample.example/',affectedPages:['https://sample.example/']}},
    {fingerprint:fpB,payload:{page:'https://sample.example/blog/'}}
  ];
  const partial=comparisonRow({
    scanId,previousScanId:previousId,previous:[fpA,fpB],current:[],previousRows:rows,
    scannedUrls:new Set(['https://sample.example/'])
  });
  assert.deepEqual(partial.resolved,[fpA],'a fetched page can resolve; a page outside the fetched set is unknown, not fixed');

  const covered=comparisonRow({
    scanId,previousScanId:previousId,previous:[fpA,fpB],current:[],previousRows:rows,
    scannedUrls:new Set(['https://sample.example/','https://sample.example/blog/'])
  });
  assert.deepEqual(covered.resolved,[fpA,fpB].sort());

  const noPage=comparisonRow({
    scanId,previousScanId:previousId,previous:[fpB],current:[],
    previousRows:[{fingerprint:fpB,payload:{}}],scannedUrls:new Set(['https://sample.example/'])
  });
  assert.deepEqual(noPage.resolved,[],'without a recorded page nothing proves coverage');
});

test('a truncated scan leaves an uncrawled page\'s finding open, not resolved',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_results:[
      {scan_id:previousId,fingerprint:fpA,present:true,payload:{page:'https://sample.example/',affectedPages:['https://sample.example/']}},
      {scan_id:previousId,fingerprint:fpB,present:true,payload:{page:'https://sample.example/blog/',affectedPages:['https://sample.example/blog/']}}
    ]
  });
  const {handler}=handlerFor(state,{
    crawl:async(url,options)=>{
      options.onPageHtml(pageHtml('Home','Home copy.'),'https://sample.example/');
      return {
        score:80,pageCount:1,target:url,partial:true,truncated:true,skipped:[],fixes:[fixA],
        pages:[{url:'https://sample.example/'}]
      };
    }
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.resolved,0,'absence from a truncated crawl is not a fix');
  const comparison=state.tables.scan_comparisons[0];
  assert.deepEqual(comparison.recurring,[fpA]);
  assert.ok(!comparison.resolved.includes(fpB),'the uncrawled page\'s finding is unknown');
  assert.deepEqual(summarizeComparisons(state.tables.scan_comparisons).resolved,[], 'the monthly summary does not count it as fixed');
});

test('a complete page diff opens Action Center items for added, updated and removed pages',async()=>{
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage,oldPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site}))
  });
  const {handler}=handlerFor(state,{
    crawl:pagesCrawl([
      homePage,
      {url:servicesPage.url,html:pageHtml('Services','New service copy.')},
      {url:'https://sample.example/pricing',html:pageHtml('Pricing','New pricing page.')}
    ])
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.added,1);
  assert.equal(body.pageChanges.updated,1);
  assert.equal(body.pageChanges.removed,1);
  const pageIssues=state.tables.issues.filter(issue=>issue.evidence?.kind==='page_change');
  assert.equal(pageIssues.length,3);
  assert.deepEqual(pageIssues.map(issue=>issue.evidence.change).sort(),['added','removed','updated']);
  assert.equal(new Set(pageIssues.map(issue=>issue.issue_key)).size,3);
  for(const issue of pageIssues){
    assert.equal(issue.website_id,site);
    assert.equal(issue.status,'new');
    assert.equal(issue.verification,'unverified');
    assert.equal(issue.severity,'medium');
    assert.equal(issue.recommended_tool,'content_checker');
    assert.ok(issue.page_url);
    assert.deepEqual(issue.evidence.affectedPages,[issue.page_url]);
  }
  const changeEvent=state.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(changeEvent.payload.issues.created,3);
  assert.equal(changeEvent.payload.issues.truncated,0);
});

test('a later scan completes page-change items once the pages are stable',async()=>{
  const pricingUrl='https://sample.example/pricing';
  const addedKey=fingerprintForPageChange({change:'added',url:pricingUrl});
  const updatedKey=fingerprintForPageChange({change:'updated',url:servicesPage.url});
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage,{url:pricingUrl,html:pageHtml('Pricing','Pricing page.')}]
      .map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site})),
    issues:[
      {id:issueId,website_id:site,issue_key:addedKey,status:'new',verification:'unverified',page_url:pricingUrl,
       evidence:{kind:'page_change',change:'added',url:pricingUrl}},
      {id:findingId,website_id:site,issue_key:updatedKey,status:'in_progress',verification:'unverified',page_url:servicesPage.url,
       evidence:{kind:'page_change',change:'updated',url:servicesPage.url}}
    ]
  });
  const {handler}=handlerFor(state,{
    crawl:pagesCrawl([homePage,servicesPage,{url:pricingUrl,html:pageHtml('Pricing','Pricing page.')}])
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.added,0);
  assert.equal(body.pageChanges.updated,0);
  assert.equal(state.tables.issues[0].status,'completed');
  assert.equal(state.tables.issues[0].verification,'verified');
  assert.ok(state.tables.issues[0].date_completed);
  assert.equal(state.tables.issues[1].status,'completed');
  assert.equal(state.tables.issues[1].verification,'verified');
  const changeEvent=state.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(changeEvent.payload.issues.completed,2);
});

test('a page that changes again reopens its completed Action Center item',async()=>{
  const updatedKey=fingerprintForPageChange({change:'updated',url:servicesPage.url});
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site})),
    issues:[{id:issueId,website_id:site,issue_key:updatedKey,status:'completed',verification:'verified',page_url:servicesPage.url,
      evidence:{kind:'page_change',change:'updated',url:servicesPage.url}}]
  });
  const {handler}=handlerFor(state,{
    crawl:pagesCrawl([homePage,{url:servicesPage.url,html:pageHtml('Services','Changed again.')}])
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.updated,1);
  const pageIssues=state.tables.issues.filter(issue=>issue.evidence?.kind==='page_change');
  assert.equal(pageIssues.length,1,'the stable key prevents a duplicate');
  assert.equal(pageIssues[0].status,'reopened');
  assert.equal(pageIssues[0].verification,'unverified');
  const changeEvent=state.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(changeEvent.payload.issues.reopened,1);
});

test('a truncated crawl leaves an unreached page-change item open and unverified',async()=>{
  const updatedKey=fingerprintForPageChange({change:'updated',url:servicesPage.url});
  const state=baseState({
    scans:[
      {id:previousId,website_id:site,status:'done',created_at:'2026-11-20T12:00:00Z',period_start:'2026-11-01',crawl_complete:true},
      {id:scanId,website_id:site,status:'queued',created_at:now.toISOString(),period_start:'2026-11-01'}
    ],
    scan_pages:[homePage,servicesPage].map(page=>({...snapshotFor(page),scan_id:previousId,website_id:site})),
    issues:[{id:issueId,website_id:site,issue_key:updatedKey,status:'in_progress',verification:'unverified',page_url:servicesPage.url,
      evidence:{kind:'page_change',change:'updated',url:servicesPage.url}}]
  });
  const {handler}=handlerFor(state,{
    crawl:pagesCrawl([homePage],{partial:true,truncated:true})
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.pageChanges.complete,false);
  assert.equal(state.tables.issues[0].status,'in_progress');
  assert.equal(state.tables.issues[0].verification,'unverified');
  const changeEvent=state.tables.activity.find(row=>row.event_type==='scan_page_changes');
  assert.equal(changeEvent.payload.issues.completed,0);
  assert.equal(changeEvent.payload.issues.unverified,1);
});

test('completes before charging and still completes when the database predates migration 26',async()=>{
  const state=baseState();
  const inner=fakeDb(state);
  // A database before migration 26 rejects any PATCH that names the coverage
  // columns, exactly as PostgREST does for an unknown column: PGRST204 with the
  // upstream status and body preserved by lib/db.js.
  const db=async(path,opts={})=>{
    if(opts.method==='PATCH'&&path.startsWith('scans?')&&opts.body
      &&('crawl_complete' in opts.body||'skipped_urls' in opts.body)){
      const message="Could not find the 'crawl_complete' column of 'scans' in the schema cache";
      throw Object.assign(new Error('The audit database could not complete this request.'),{status:503,code:'backend_database',upstreamStatus:400,upstreamCode:'PGRST204',upstreamMessage:message,upstreamBody:{code:'PGRST204',message}});
    }
    return inner(path,opts);
  };
  const handler=createScanHandler({
    db,now:()=>now,verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const response=await handler(event());
  assert.equal(response.statusCode,200);
  assert.equal(JSON.parse(response.body).status,'done');
  assert.equal(state.tables.scans[0].status,'done');
  assert.equal('crawl_complete' in state.tables.scans[0],false);
  assert.equal('skipped_urls' in state.tables.scans[0],false);
  assert.equal(state.finishCalls.length,1);
  const donePatchIndex=state.calls.findIndex(c=>c.opts?.method==='PATCH'
    &&String(c.path).startsWith('scans?')&&c.opts.body?.status==='done');
  const finishIndex=state.calls.findIndex(c=>String(c.path)==='rpc/geo_finish_job');
  assert.ok(donePatchIndex>=0,'the scan was completed');
  assert.ok(finishIndex>=0,'the scan was charged');
  assert.ok(donePatchIndex<finishIndex,'the scan is marked done before it is charged');
});

test('records the real finish time when a scan completes',async()=>{
  const state=baseState();
  const base=Date.parse('2026-11-28T12:00:00Z');
  let clockCalls=0;
  const handler=createScanHandler({
    db:fakeDb(state),
    now:()=>new Date(base+clockCalls++*30000),
    verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const body=JSON.parse((await handler(event())).body);
  assert.equal(body.status,'done');
  const scan=state.tables.scans[0];
  assert.equal(scan.started_at,new Date(base).toISOString(),'the claim time is the start');
  assert.ok(scan.finished_at,'a completed scan has a finish time');
  assert.ok(Date.parse(scan.finished_at)>Date.parse(scan.started_at),
    'the finish time is later than the claim time, not a copy of it');
});

test('records a real finish time when a scan fails',async()=>{
  const base=Date.parse('2026-11-28T12:00:00Z');
  let clockCalls=0;
  const now=()=>new Date(base+clockCalls++*30000);

  const refused=baseState();
  refused.reserveResponse={allowed:false,reason:'scan_limit_reached'};
  const refusedHandler=createScanHandler({
    db:fakeDb(refused),now,verifySignature:()=>true,
    crawl:async()=>{throw new Error('The refused scan must not crawl.');}
  });
  const refusedBody=JSON.parse((await refusedHandler(event())).body);
  assert.equal(refusedBody.status,'allowance');
  const refusedScan=refused.tables.scans[0];
  assert.ok(refusedScan.started_at,'the refused scan records the claim time');
  assert.ok(refusedScan.finished_at,'the refused scan records a finish time');
  assert.ok(Date.parse(refusedScan.finished_at)>Date.parse(refusedScan.started_at),
    'the refusal finish time is later than the claim time, not a copy of it');

  const failed=baseState();
  const failedHandler=createScanHandler({
    db:fakeDb(failed),now,verifySignature:()=>true,
    crawl:async()=>{throw new Error('Website unreachable');}
  });
  const failedBody=JSON.parse((await failedHandler(event())).body);
  assert.equal(failedBody.status,'failed');
  const failedScan=failed.tables.scans[0];
  assert.ok(failedScan.started_at,'the failed scan records the claim time');
  assert.ok(failedScan.finished_at,'the failed scan records a finish time');
  assert.ok(Date.parse(failedScan.finished_at)>Date.parse(failedScan.started_at),
    'the failure finish time is later than the claim time, not a copy of it');

  const reverted=baseState();
  const revertedInner=fakeDb(reverted);
  const revertedDb=async(path,opts={})=>{
    if(path==='rpc/geo_finish_job'&&opts.body&&!opts.body.p_error){
      throw Object.assign(new Error('The audit database could not complete this request.'),{status:503,code:'backend_database'});
    }
    return revertedInner(path,opts);
  };
  const revertedHandler=createScanHandler({
    db:revertedDb,now,verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const revertedBody=JSON.parse((await revertedHandler(event())).body);
  assert.equal(revertedBody.status,'failed');
  const revertedScan=reverted.tables.scans[0];
  assert.equal(revertedScan.status,'failed');
  assert.ok(revertedScan.started_at,'the reverted scan records the claim time');
  assert.ok(revertedScan.finished_at,'the reverted scan records a finish time');
  assert.ok(Date.parse(revertedScan.finished_at)>Date.parse(revertedScan.started_at),
    'the revert finish time is later than the claim time, not a copy of it');
});

test('a refused charge does not leave a done scan',async()=>{
  const state=baseState();
  const inner=fakeDb(state);
  const db=async(path,opts={})=>{
    if(path==='rpc/geo_finish_job'&&opts.body&&!opts.body.p_error){
      throw Object.assign(new Error('The audit database could not complete this request.'),{status:503,code:'backend_database'});
    }
    return inner(path,opts);
  };
  const handler=createScanHandler({
    db,now:()=>now,verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(state.tables.scans[0].status,'failed');
  assert.equal(state.finishCalls.filter(call=>!call.p_error).length,0,'no charge was accepted');
  assert.equal(state.finishCalls.length,1,'the reservation was released');
  assert.match(state.finishCalls[0].p_error,/failed/i);
});

test('only unknown-column database errors qualify for the coverage fallback',()=>{
  assert.equal(isMissingColumnError({upstreamStatus:400,upstreamCode:'PGRST204'}),true);
  assert.equal(isMissingColumnError({upstreamStatus:400,upstreamBody:{code:'42703',message:'column "crawl_complete" does not exist'}}),true);
  assert.equal(isMissingColumnError({upstreamStatus:400,upstreamBody:{code:'PGRST205',message:"Could not find the table 'public.scans' in the schema cache"}}),false);
  assert.equal(isMissingColumnError({upstreamStatus:500,upstreamCode:'42703'}),false);
  assert.equal(isMissingColumnError(new Error('The audit database could not complete this request.')),false);
  assert.equal(isMissingColumnError(null),false);
});

test('a completion failure that is not a missing column is neither retried nor charged',async()=>{
  const state=baseState();
  const inner=fakeDb(state);
  let attempts=0;
  const db=async(path,opts={})=>{
    if(opts.method==='PATCH'&&path.startsWith('scans?')&&opts.body&&opts.body.status==='done'){
      attempts++;
      throw Object.assign(new Error('The audit database could not complete this request.'),{status:503,code:'backend_database',upstreamStatus:503});
    }
    return inner(path,opts);
  };
  const handler=createScanHandler({
    db,now:()=>now,verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(attempts,1,'the completion is not retried with the base columns');
  assert.equal(state.finishCalls.filter(call=>!call.p_error).length,0,'nothing was charged');
  assert.equal(state.tables.scans[0].status,'failed');
});

test('a completion the database refuses is not charged',async()=>{
  const state=baseState();
  const inner=fakeDb(state);
  const db=async(path,opts={})=>{
    if(opts.method==='PATCH'&&path.startsWith('scans?')&&opts.body&&opts.body.status==='done'){
      throw Object.assign(new Error('The audit database could not complete this request.'),{status:503,code:'backend_database'});
    }
    return inner(path,opts);
  };
  const handler=createScanHandler({
    db,now:()=>now,verifySignature:()=>true,
    crawl:async url=>({score:80,pageCount:2,target:url,fixes:[fixA]})
  });
  const body=JSON.parse((await handler(event())).body);

  assert.equal(body.status,'failed');
  assert.equal(state.tables.scans[0].status,'failed');
  assert.equal(state.finishCalls.filter(call=>!call.p_error).length,0,'nothing was charged');
});
