'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {scanIntervalMs,remainingScanSlots,dueWebsites,classifyScan,periodDay,scanLockKey,MAX_SCANS_PER_RUN}=require('../netlify/functions/lib/monitoring');
const {createScheduleMonitorHandler}=require('../netlify/functions/schedule-monitor');

const DAY=24*60*60*1000;
const now=new Date('2026-11-28T12:00:00Z');
const owner='11111111-1111-4111-8111-111111111111';
const siteA='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const siteB='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function website(id){return {id,owner_id:owner,url:'https://'+id.slice(0,4)+'.example/',url_host:id.slice(0,4)+'.example',created_at:'2026-01-01T00:00:00Z'};}
function scan(websiteId,status,createdAt){return {website_id:websiteId,status,created_at:createdAt};}
function isoDaysAgo(days){return new Date(now.getTime()-days*DAY).toISOString();}

function fakeDb(state){
  let nextScan=0;
  const matches=(row,params)=>{
    for(const [key,raw] of params){
      if(['select','order','limit'].includes(key))continue;
      const value=row[key]===undefined?undefined:String(row[key]);
      if(value===undefined)return false;
      if(raw.startsWith('eq.')&&value!==raw.slice(3))return false;
      if(raw.startsWith('in.(')&&!raw.slice(4,-1).split(',').includes(value))return false;
      if(raw.startsWith('gt.')&&!(value>raw.slice(3)))return false;
      if(raw.startsWith('gte.')&&!(value>=raw.slice(4)))return false;
      if(raw.startsWith('lt.')&&!(value<raw.slice(3)))return false;
      if(raw.startsWith('lte.')&&!(value<=raw.slice(4)))return false;
    }
    return true;
  };
  return async function db(path,opts={}){
    state.calls.push({path,opts});
    const [table,query='']=path.split('?');
    const params=new URLSearchParams(query);
    if(!state[table])throw new Error('Unexpected database path: '+path);
    if(opts.method==='POST'){
      if(table!=='scans')throw new Error('Unexpected POST: '+path);
      if(state.scans.some(row=>row.job_lock_key===opts.body.job_lock_key))throw new Error('duplicate key value violates unique constraint "scans_job_lock_key_key"');
      const row={id:'scan-'+(++nextScan),created_at:state.nowIso||now.toISOString(),...opts.body};
      state.scans.push(row);
      return [row];
    }
    if(opts.method==='PATCH'){
      const rows=state[table].filter(row=>matches(row,params));
      for(const row of rows)Object.assign(row,opts.body);
      return rows.map(row=>({...row}));
    }
    return state[table].filter(row=>matches(row,params)).map(row=>({...row}));
  };
}

function state(overrides={}){
  return {
    calls:[],
    nowIso:now.toISOString(),
    geo_subscriptions:[{user_id:owner,plan:'starter',status:'active',paid_through:'2026-12-20T00:00:00Z'}],
    geo_plan_catalog:[{id:'starter',scans_per_month:2,per_audit:25,approved:true}],
    geo_usage_periods:[{user_id:owner,period_start:'2026-11-01T00:00:00Z',period_end:'2026-12-01T00:00:00Z',scans_used:0,scans_reserved:0}],
    websites:[website(siteA),website(siteB)],
    scans:[],
    ...overrides
  };
}

const run=async(state,{env={APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true'},fetchImpl}={})=>{
  const handler=createScheduleMonitorHandler({db:fakeDb(state),now:()=>new Date(now),env,fetchImpl});
  const response=await handler();
  return {status:response.statusCode,body:JSON.parse(response.body),state};
};

test('monitoring cadence follows the plan scan allowance',async t=>{
  assert.equal(scanIntervalMs(2)/DAY,15);
  assert.equal(scanIntervalMs(6)/DAY,5);
  assert.equal(scanIntervalMs(20)/DAY,1.5);
  assert.equal(scanIntervalMs(0),Infinity);
  assert.equal(remainingScanSlots({scansPerMonth:2,scansUsed:1,scansReserved:1}),0);
  assert.equal(remainingScanSlots({scansPerMonth:20,scansUsed:2,scansReserved:1}),17);
  assert.equal(remainingScanSlots({scansPerMonth:2,scansUsed:5,scansReserved:0}),0);
});

test('due websites respect cadence, active scans and the paid allowance',async t=>{
  const recent=dueWebsites({websites:[website(siteA),website(siteB)],scans:[scan(siteA,'done',isoDaysAgo(20)),scan(siteB,'done',isoDaysAgo(2))],scansPerMonth:2,now});
  assert.deepEqual(recent.due.map(item=>item.website.id),[siteA]);
  assert.equal(recent.skipped.cadence,1);

  const cadence=dueWebsites({websites:[website(siteA)],scans:[scan(siteA,'done',isoDaysAgo(2))],scansPerMonth:2,now});
  assert.equal(cadence.due.length,0);
  assert.equal(cadence.skipped.cadence,1);

  const running=dueWebsites({websites:[website(siteA)],scans:[scan(siteA,'running',isoDaysAgo(1))],scansPerMonth:2,now});
  assert.equal(running.due.length,0);
  assert.equal(running.skipped.running,1);

  // A failure is not a scan interval: it must not defer the retry.
  const failed=dueWebsites({websites:[website(siteA)],scans:[scan(siteA,'failed',isoDaysAgo(1))],scansPerMonth:2,now});
  assert.equal(failed.due.length,1);
  assert.equal(failed.skipped.cadence,0);

  const exhausted=dueWebsites({websites:[website(siteA),website(siteB)],scans:[],scansPerMonth:2,scansUsed:2,now});
  assert.equal(exhausted.due.length,0);
  assert.equal(exhausted.skipped.allowance,2);

  const capped=dueWebsites({websites:[website(siteA),website(siteB)],scans:[],scansPerMonth:2,scansUsed:1,now});
  assert.equal(capped.due.length,1);
  assert.equal(capped.skipped.allowance,1);
});

test('never-scanned websites are scheduled before recently scanned ones',async t=>{
  const result=dueWebsites({
    websites:[website(siteA),website(siteB)],
    scans:[scan(siteA,'done',isoDaysAgo(40))],
    scansPerMonth:1,scansUsed:0,now,limit:1
  });
  assert.equal(result.due.length,1);
  assert.equal(result.due[0].website.id,siteB);
  assert.equal(result.intervalMs,30*DAY);
});

test('scan diff classifies new, resolved and recurring findings',async t=>{
  assert.deepEqual(classifyScan({previous:['a','b'],current:['b','c']}),{
    newlyDetected:['c'],resolved:['a'],recurring:['b'],previousCount:2,currentCount:2
  });
  assert.deepEqual(classifyScan({previous:[],current:['x']}).newlyDetected,['x']);
  assert.deepEqual(classifyScan({previous:['x'],current:[]}).resolved,['x']);
  assert.deepEqual(classifyScan({}).newlyDetected,[]);
});

test('schedule lock key is per website per day',async t=>{
  assert.equal(periodDay(now),'2026-11-28');
  assert.equal(scanLockKey(siteA,'2026-11-28'),siteA+':2026-11-28');
});

test('scheduler is inactive unless both the workspace and monitoring flags are on',async t=>{
  const off=await run(state(),{env:{}});
  assert.deepEqual(off.body,{ok:true,active:false});
  const workspaceOnly=await run(state(),{env:{APP_WORKSPACE_ENABLED:'true'}});
  assert.deepEqual(workspaceOnly.body,{ok:true,active:false});
  assert.equal(workspaceOnly.state.scans.length,0);
});

test('scheduler queues one scan per due website and no more than the allowance',async t=>{
  const first=await run(state());
  assert.equal(first.status,200);
  assert.equal(first.body.queued,2);
  assert.equal(first.body.dispatched,0);
  assert.equal(first.state.scans.length,2);
  assert.deepEqual(first.state.scans.map(row=>row.status),['queued','queued']);
  assert.deepEqual(first.state.scans.map(row=>row.kind),['monitor','monitor']);
  assert.deepEqual(first.state.scans.map(row=>row.period_start),['2026-11-01','2026-11-01']);

  // The same scheduler run again must not double-book: the queued rows are active.
  const second=await run(first.state);
  assert.equal(second.body.queued,0);
  assert.equal(second.body.skipped.running,2);
  assert.equal(second.state.scans.length,2);
});

test('scheduler stops at the remaining paid allowance and reports why',async t=>{
  const used=state();
  used.geo_usage_periods[0].scans_used=2;
  const result=await run(used);
  assert.equal(result.body.queued,0);
  assert.equal(result.body.skipped.allowance,2);
  assert.equal(result.state.scans.length,0);
});

test('scheduler skips plans without scan allowance or approval',async t=>{
  const free=state({geo_plan_catalog:[{id:'starter',scans_per_month:0,per_audit:25,approved:true}]});
  const result=await run(free);
  assert.equal(result.body.queued,0);
  assert.equal(result.body.skipped.noPlan,1);

  const unapproved=state({geo_plan_catalog:[{id:'agency',scans_per_month:20,per_audit:25,approved:true}]});
  const other=await run(unapproved);
  assert.equal(other.body.queued,0);
  assert.equal(other.body.skipped.noPlan,1);
});

test('a stale queued scan is failed before the website is scheduled again',async t=>{
  const stale=state();
  stale.scans.push({id:'scan-stale',website_id:siteA,kind:'monitor',status:'queued',period_start:'2026-11-01',job_lock_key:siteA+':2026-11-27',created_at:'2026-11-28T05:00:00Z'});
  const result=await run(stale);
  const failed=stale.scans.find(row=>row.id==='scan-stale');
  assert.equal(failed.status,'failed');
  assert.match(failed.error,/did not start/);
  // The failed attempt does not reset the cadence clock, so both websites are
  // queued: the stale one is retried the same day.
  assert.equal(result.body.queued,2);
  assert.equal(stale.scans.filter(row=>row.status==='queued').length,2);
});

test('a failed scan today is retried instead of being blocked by the daily lock',async t=>{
  const failed=state();
  failed.scans.push({
    id:'scan-failed',website_id:siteA,kind:'monitor',status:'failed',period_start:'2026-11-01',
    job_lock_key:scanLockKey(siteA,'2026-11-28'),created_at:'2026-11-28T08:00:00Z',error:'boom'
  });
  const result=await run(failed);

  assert.equal(result.body.queued,2,'the failed website is scheduled again the same day');
  const old=failed.scans.find(row=>row.id==='scan-failed');
  assert.equal(old.status,'failed');
  assert.equal(old.job_lock_key,scanLockKey(siteA,'2026-11-28')+':failed:scan-failed','the failed row releases today\'s key');
  const retried=failed.scans.filter(row=>row.website_id===siteA&&row.status==='queued');
  assert.equal(retried.length,1);
  assert.equal(retried[0].job_lock_key,scanLockKey(siteA,'2026-11-28'));
});

test('two scheduler runs racing on one failed row queue a single retry',async t=>{
  const lock=scanLockKey(siteA,'2026-11-28');
  const shared=state({websites:[website(siteA)]});
  shared.scans.push({
    id:'scan-failed',website_id:siteA,kind:'monitor',status:'failed',period_start:'2026-11-01',
    job_lock_key:lock,created_at:'2026-11-28T08:00:00Z',error:'boom'
  });

  const base=fakeDb(shared);
  const retryPosts={count:0};
  let heldReads=0;
  let resume;
  // Both runs read the row as failed before either releases it: the race the
  // release PATCH has to settle without a second queued scan.
  const bothHeld=new Promise(resolve=>{resume=resolve;});
  const gated=async(path,opts={})=>{
    if(!opts.method&&path.startsWith('scans?job_lock_key=eq.')){
      const rows=await base(path,opts);
      if(++heldReads===2)resume();
      await bothHeld;
      return rows;
    }
    if(opts.method==='POST'&&opts.body?.job_lock_key===lock){
      const failed=shared.scans.find(row=>row.id==='scan-failed');
      if(failed&&failed.job_lock_key!==lock)retryPosts.count+=1;
    }
    return base(path,opts);
  };

  const env={APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true'};
  const runOnce=()=>createScheduleMonitorHandler({db:gated,now:()=>new Date(now),env})();
  const responses=await Promise.all([runOnce(),runOnce()]);
  const bodies=responses.map(response=>JSON.parse(response.body));

  assert.equal(retryPosts.count,1,'only the run that claimed the release inserts the retry');
  const queued=shared.scans.filter(row=>row.website_id===siteA&&row.status==='queued');
  assert.equal(queued.length,1,'the day holds exactly one retry, not two');
  assert.equal(queued[0].job_lock_key,lock);
  assert.equal(bodies.reduce((sum,body)=>sum+body.queued,0),1,'the retry is counted once');
  assert.equal(bodies.reduce((sum,body)=>sum+body.skipped.duplicate,0),1,'the losing run reports a duplicate');
  const failed=shared.scans.find(row=>row.id==='scan-failed');
  assert.equal(failed.job_lock_key,lock+':failed:scan-failed');
  assert.equal(failed.status,'failed');
});

test('configured runner receives a signed dispatch for each queued scan',async t=>{
  const secret='s'.repeat(40);
  const previous=process.env.ENTITY_SIGNING_SECRET;
  process.env.ENTITY_SIGNING_SECRET=secret;
  const calls=[];
  try{
    const fetchImpl=async(url,options)=>{calls.push({url,options});return {ok:true,status:202};};
    const result=await run(state(),{env:{APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true',MONITOR_SCAN_ENDPOINT:'https://runner.example/monitor'},fetchImpl});
    assert.equal(result.body.queued,2);
    assert.equal(result.body.dispatched,2);
    assert.equal(calls.length,2);
    assert.equal(calls[0].url,'https://runner.example/monitor');
    const body=JSON.parse(calls[0].options.body);
    const stamp=calls[0].options.headers['x-monitor-time'];
    const expected=crypto.createHmac('sha256',secret).update(body.id+':'+stamp).digest('hex');
    assert.equal(calls[0].options.headers['x-monitor-signature'],expected);
    assert.equal(body.id,'scan-1');
  }finally{
    if(previous===undefined)delete process.env.ENTITY_SIGNING_SECRET;
    else process.env.ENTITY_SIGNING_SECRET=previous;
  }
});

test('queued scans dispatch to the built-in runner when no endpoint is configured',async t=>{
  const secret='u'.repeat(40);
  const previous=process.env.ENTITY_SIGNING_SECRET;
  process.env.ENTITY_SIGNING_SECRET=secret;
  const calls=[];
  try{
    const fetchImpl=async(url,options)=>{calls.push({url,options});return {ok:true,status:202};};
    const result=await run(state(),{env:{APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true',URL:'https://aeogeosearch.com'},fetchImpl});
    assert.equal(result.body.queued,2);
    assert.equal(result.body.dispatched,2);
    assert.equal(calls.length,2);
    assert.equal(calls[0].url,'https://aeogeosearch.com/.netlify/functions/run-scan-background');
    const body=JSON.parse(calls[0].options.body);
    assert.equal(body.id,'scan-1');
    const stamp=calls[0].options.headers['x-monitor-time'];
    const expected=crypto.createHmac('sha256',secret).update(body.id+':'+stamp).digest('hex');
    assert.equal(calls[0].options.headers['x-monitor-signature'],expected);
  }finally{
    if(previous===undefined)delete process.env.ENTITY_SIGNING_SECRET;
    else process.env.ENTITY_SIGNING_SECRET=previous;
  }
});

test('a branch deploy dispatches to its own runner, not production',async t=>{
  const {scanEndpoint}=require('../netlify/functions/schedule-monitor');
  assert.equal(
    scanEndpoint({DEPLOY_PRIME_URL:'https://deploy-preview-42--aeogeo.netlify.app',URL:'https://aeogeosearch.com'}),
    'https://deploy-preview-42--aeogeo.netlify.app/.netlify/functions/run-scan-background'
  );
  assert.equal(scanEndpoint({MONITOR_SCAN_ENDPOINT:'https://runner.example/monitor',URL:'https://aeogeosearch.com'}),'https://runner.example/monitor');
  assert.equal(scanEndpoint({URL:'http://aeogeosearch.com'}),null);
  assert.equal(scanEndpoint({}),null);
});

test('an http runner endpoint is never used for signed dispatch',async t=>{
  const calls=[];
  const fetchImpl=async(url)=>{calls.push(url);return {ok:true};};
  const result=await run(state(),{env:{APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true',MONITOR_SCAN_ENDPOINT:'http://runner.example/monitor'},fetchImpl});
  assert.equal(result.body.queued,2);
  assert.equal(result.body.dispatched,0);
  assert.equal(calls.length,0);
});

test('a dispatch failure leaves the scan queued for the runner to pick up',async t=>{
  const previous=process.env.ENTITY_SIGNING_SECRET;
  process.env.ENTITY_SIGNING_SECRET='t'.repeat(40);
  try{
    const fetchImpl=async()=>({ok:false,status:503});
    const result=await run(state(),{env:{APP_WORKSPACE_ENABLED:'true',MONITORING_ENABLED:'true',MONITOR_SCAN_ENDPOINT:'https://runner.example/monitor'},fetchImpl});
    assert.equal(result.body.queued,2);
    assert.equal(result.body.dispatched,0);
    assert.equal(result.body.errors,2);
    assert.equal(result.state.scans.filter(row=>row.status==='queued').length,2);
  }finally{
    if(previous===undefined)delete process.env.ENTITY_SIGNING_SECRET;
    else process.env.ENTITY_SIGNING_SECRET=previous;
  }
});
