'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createWorkspaceHandler}=require('../netlify/functions/workspace-api');

const owner='11111111-1111-4111-8111-111111111111';
const otherOwner='22222222-2222-4222-8222-222222222222';
const websiteId='33333333-3333-4333-8333-333333333333';
const otherWebsiteId='44444444-4444-4444-8444-444444444444';
const issueId='55555555-5555-4555-8555-555555555555';
const otherIssueId='66666666-6666-4666-8666-666666666666';
const findingId='77777777-7777-4777-8777-777777777777';
const otherFindingId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const auditId='88888888-8888-4888-8888-888888888888';
const otherAuditId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const jobId='99999999-9999-4999-8999-999999999999';

function fixture(){
 const websites=[
  {id:websiteId,owner_id:owner,name:'Sample site',url:'https://sample.example/',url_host:'sample.example',created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z'},
  {id:otherWebsiteId,owner_id:otherOwner,name:'Other site',url:'https://other.example/',url_host:'other.example',created_at:'2026-01-02T00:00:00Z',updated_at:'2026-01-02T00:00:00Z'}
 ];
 const audits=[
  {id:auditId,website_id:websiteId,source:'geo_audit_free',source_job_id:jobId,overall_score:'60',pages_scanned:3,pillar_scores:[],created_at:'2026-01-03T00:00:00Z'},
  {id:otherAuditId,website_id:otherWebsiteId,source:'geo_audit_free',source_job_id:null,overall_score:'40',pages_scanned:2,pillar_scores:[],created_at:'2026-01-03T00:00:00Z'}
 ];
 const issues=[
  {id:issueId,website_id:websiteId,finding_id:findingId,title:'Fix entity markup',page_url:'https://sample.example/',evidence:{affectedPages:['https://sample.example/'],priority:'High'},severity:'high',explanation:'Evidence',recommended_correction:'Add sameAs.',recommended_tool:'knowledge_graph',status:'new',verification:'unverified',date_discovered:'2026-01-03T00:00:00Z',date_completed:null,updated_at:'2026-01-03T00:00:00Z'},
  {id:otherIssueId,website_id:otherWebsiteId,finding_id:null,title:'Other issue',page_url:null,evidence:{},severity:'low',explanation:'',recommended_correction:'',recommended_tool:null,status:'new',verification:'unverified',date_discovered:'2026-01-03T00:00:00Z',date_completed:null,updated_at:'2026-01-03T00:00:00Z'}
 ];
 const findings=[
  {id:findingId,audit_run_id:auditId,website_id:websiteId,title:'Fix entity markup',recommended_tool:'knowledge_graph'},
  {id:otherFindingId,audit_run_id:otherAuditId,website_id:otherWebsiteId,title:'Other finding',recommended_tool:null}
 ];
 const activity=[{id:'activity-1',website_id:websiteId,actor:'scan',event_type:'audit.imported',payload:{score:60},created_at:'2026-01-03T00:00:00Z'}];
 const verificationRuns=[];
 const notificationPrefs=[];
 const scans=[];
 const scanDecay=[];
 const scanHealth=[];
 return {websites,audits,issues,findings,activity,verificationRuns,notificationPrefs,scans,scanDecay,scanHealth,calls:[]};
}

function fakeDb(state){
 const matches=(row,params,keys)=>{
  for(const key of keys){
   if(!params.has(key))continue;
   const raw=params.get(key);
   if(raw.startsWith('in.(')){
    const ids=raw.slice(4,-1).split(',');
    if(!ids.includes(row[key]))return false;
   }else if(raw.startsWith('eq.')&&row[key]!==raw.slice(3))return false;
   else if(raw.startsWith('lt.')&&!(String(row[key]||'')<raw.slice(3)))return false;
  }
  return true;
 };
 return async function db(path,opts={}){
  state.calls.push({path,opts});
  const [table,query='']=path.split('?');
  const params=new URLSearchParams(query);
  if(table==='rpc/workspace_import_completed_jobs')return {auditsImported:1,issuesCreated:1};
  if(table==='websites'){
   return state.websites.filter(row=>matches(row,params,['owner_id','id']));
  }
  if(table==='audit_runs'){
   return state.audits.filter(row=>matches(row,params,['website_id','id']));
  }
  if(table==='findings'){
   return state.findings.filter(row=>matches(row,params,['id','website_id']));
  }
  if(table==='verification_runs'&&opts.method==='POST'){
   const row={id:'verification-'+(state.verificationRuns.length+1),created_at:'2026-01-05T00:00:00Z',status:'queued',...opts.body};
   state.verificationRuns.push(row);return [row];
  }
  if(table==='verification_runs'&&opts.method==='PATCH'){
   const rows=state.verificationRuns.filter(row=>matches(row,params,['id','issue_id','website_id','status','created_at','started_at']));
   for(const row of rows)Object.assign(row,opts.body);
   return rows;
  }
  if(table==='verification_runs'){
   return state.verificationRuns.filter(row=>matches(row,params,['id','issue_id','website_id','status','created_at']));
  }
  if(table==='activity'&&opts.method==='POST'){
   const row={id:'activity-new',created_at:'2026-01-04T00:00:00Z',...opts.body};
   state.activity.unshift(row);return [row];
  }
  if(table==='activity'){
   return state.activity.filter(row=>matches(row,params,['website_id','event_type']));
  }
  if(table==='scans'){
   const rows=state.scans.filter(row=>matches(row,params,['website_id','id','status']));
   const order=params.get('order');
   if(!order)return rows;
   const [field,dir]=order.split('.');
   return [...rows].sort((a,b)=>String(a[field]||'').localeCompare(String(b[field]||''))*(dir==='desc'?-1:1));
  }
  if(table==='scan_decay'){
   if(state.decayMissing)throw new Error('relation "public.scan_decay" does not exist');
   return state.scanDecay.filter(row=>matches(row,params,['scan_id','website_id']));
  }
  if(table==='scan_health'){
   if(state.healthMissing)throw new Error('relation "public.scan_health" does not exist');
   return state.scanHealth.filter(row=>matches(row,params,['scan_id','website_id']));
  }
  if(table==='issues'&&opts.method==='PATCH'){
   const row=state.issues.find(row=>matches(row,params,['id','website_id']));
   if(!row)return [];
   Object.assign(row,opts.body,{updated_at:'2026-01-04T00:00:00Z'});
   return [{...row}];
  }
  if(table==='issues'){
   return state.issues.filter(row=>matches(row,params,['website_id','id']));
  }
  if(table==='notification_prefs'&&opts.method==='POST'){
   const rows=(Array.isArray(opts.body)?opts.body:[opts.body]).map(body=>{
    let row=state.notificationPrefs.find(row=>row.user_id===body.user_id);
    if(row)Object.assign(row,body,{updated_at:'2026-01-04T00:00:00Z'});
    else{row={updated_at:'2026-01-04T00:00:00Z',...body};state.notificationPrefs.push(row);}
    return {...row};
   });
   return rows;
  }
  if(table==='notification_prefs'){
   return state.notificationPrefs.filter(row=>matches(row,params,['user_id']));
  }
  throw new Error('Unexpected database path: '+path);
 };
}

const user=async()=>({id:owner,email:'owner@example.com',email_confirmed_at:'2026-01-01T00:00:00Z'});
const event=(action,extra={})=>({httpMethod:'GET',queryStringParameters:{action,...extra},headers:{}});

test('workspace stays closed until APP_WORKSPACE_ENABLED is true',async()=>{
 let touched=false;
 const handler=createWorkspaceHandler({db:async()=>{touched=true;throw Error('should not run');},user,env:{}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,503);
 assert.equal(JSON.parse(response.body).code,'workspace_disabled');
 assert.equal(touched,false);
});

test('dashboard is scoped to the signed-in owner and summarizes open work',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 assert.equal(body.enabled,true);
 assert.equal(body.websites.length,1);
 assert.equal(body.websites[0].id,websiteId);
 assert.equal(body.websites[0].latestAudit.overall_score,60);
 assert.deepEqual(body.websites[0].counts,{open:1,high:1,completed:0,total:1});
 assert.deepEqual(body.stats,{websites:1,openIssues:1,highPriority:1,completedImprovements:0,audits:1,lastAuditAt:'2026-01-03T00:00:00Z'});
 assert.equal(body.activity[0].website_name,'Sample site');
 assert.ok(state.calls.some(call=>call.path==='rpc/workspace_import_completed_jobs'&&call.opts.method==='POST'));
});

test('dashboard shows content freshness from each website\'s latest completed scan',async()=>{
 const state=fixture();
 const oldScan='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 const lastScan='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
 const quietWebsiteId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
 state.websites.push({id:quietWebsiteId,owner_id:owner,name:'Quiet site',url:'https://quiet.example/',url_host:'quiet.example',created_at:'2026-01-02T00:00:00Z',updated_at:'2026-01-02T00:00:00Z'});
 state.scans.push(
  {id:oldScan,website_id:websiteId,status:'done',finished_at:'2026-01-04T00:00:00Z'},
  {id:lastScan,website_id:websiteId,status:'done',finished_at:'2026-01-10T00:00:00Z'}
 );
 state.scanDecay.push(
  {scan_id:oldScan,website_id:websiteId,url:'https://sample.example/old',band:'stale',severity:'high'},
  {scan_id:lastScan,website_id:websiteId,url:'https://sample.example/',band:'decayed',severity:'medium'},
  {scan_id:lastScan,website_id:websiteId,url:'https://sample.example/pricing',band:'watch',severity:'low'}
 );
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 const site=body.websites.find(w=>w.id===websiteId);
 assert.equal(site.freshness.status,'attention');
 assert.equal(site.freshness.scannedAt,'2026-01-10T00:00:00Z');
 assert.equal(site.freshness.findings,2);
 assert.equal(site.freshness.pagesAffected,2);
 assert.equal(site.freshness.stale,0,'an older scan\'s stale finding is not carried forward');
 assert.equal(site.freshness.decayed,1);
 assert.equal(site.freshness.watch,1);
 const quiet=body.websites.find(w=>w.id===quietWebsiteId);
 assert.equal(quiet.freshness.status,'unknown');
 assert.equal(quiet.freshness.label,'No monitoring scan yet');
});

test('dashboard shows technical health from each website\'s latest completed scan',async()=>{
 const state=fixture();
 const lastScan='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
 const quietWebsiteId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
 state.websites.push({id:quietWebsiteId,owner_id:owner,name:'Quiet site',url:'https://quiet.example/',url_host:'quiet.example',created_at:'2026-01-02T00:00:00Z',updated_at:'2026-01-02T00:00:00Z'});
 state.scans.push({id:lastScan,website_id:websiteId,status:'done',finished_at:'2026-01-10T00:00:00Z'});
 state.scanHealth.push({
  scan_id:lastScan,website_id:websiteId,url:'https://sample.example/',
  title_present:true,description_present:true,h1_present:true,canonical_present:true,
  noindex:true,viewport_present:true,lang_present:true,jsonld_blocks:1,
  jsonld_invalid:0,schema_types:['WebPage'],images:0,images_missing_alt:0
 });
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 const site=body.websites.find(w=>w.id===websiteId);
 assert.equal(site.health.status,'attention');
 assert.equal(site.health.issues,1);
 assert.equal(site.health.pages,1);
 assert.equal(site.health.scannedAt,'2026-01-10T00:00:00Z');
 assert.equal(site.health.byCode.noindex,1);
 const quiet=body.websites.find(w=>w.id===quietWebsiteId);
 assert.equal(quiet.health.status,'unknown');
 assert.equal(quiet.health.label,'No technical health scan yet');
});

test('dashboard surfaces the latest scan\'s added, updated and removed pages',async()=>{
 const state=fixture();
 const lastScan='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
 const olderScan='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 const quietWebsiteId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
 state.websites.push({id:quietWebsiteId,owner_id:owner,name:'Quiet site',url:'https://quiet.example/',url_host:'quiet.example',created_at:'2026-01-02T00:00:00Z',updated_at:'2026-01-02T00:00:00Z'});
 state.scans.push(
  {id:olderScan,website_id:websiteId,status:'done',finished_at:'2026-01-04T00:00:00Z'},
  {id:lastScan,website_id:websiteId,status:'done',finished_at:'2026-01-10T00:00:00Z'}
 );
 state.activity.push(
  {id:'changes-old',website_id:websiteId,actor:'scan',event_type:'scan_page_changes',payload:{scanId:olderScan,added:9,updated:9,removed:9,unchanged:0,complete:true},created_at:'2026-01-04T00:01:00Z'},
  {id:'changes-new',website_id:websiteId,actor:'scan',event_type:'scan_page_changes',payload:{scanId:lastScan,added:2,updated:1,removed:1,unchanged:3,complete:true},created_at:'2026-01-10T00:01:00Z'}
 );
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 const site=body.websites.find(w=>w.id===websiteId);
 assert.deepEqual(site.changes,{status:'changed',label:'2 added, 1 updated, 1 removed',scannedAt:'2026-01-10T00:00:00Z',added:2,updated:1,removed:1,unchanged:3,complete:true});
 const quiet=body.websites.find(w=>w.id===quietWebsiteId);
 assert.equal(quiet.changes.status,'unknown','a site with no scan has no comparison');
});

test('dashboard still renders when the decay table is not migrated yet',async()=>{
 const state=fixture();
 state.decayMissing=true;
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('dashboard'));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 assert.equal(body.websites.length,1);
 assert.equal(body.websites[0].freshness.status,'unknown');
});

test('notification preferences default on and can be turned off by the signed-in owner',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const initial=await handler(event('notification-prefs'));
 assert.equal(initial.statusCode,200);
 assert.deepEqual(JSON.parse(initial.body),{monthly_summary:true,updated_at:null});

 const update=await handler({httpMethod:'POST',queryStringParameters:{action:'notification-prefs'},body:JSON.stringify({monthly_summary:false})});
 assert.equal(update.statusCode,200);
 assert.equal(JSON.parse(update.body).monthly_summary,false);
 assert.equal(state.notificationPrefs.length,1);
 assert.equal(state.notificationPrefs[0].user_id,owner);
 assert.equal(state.notificationPrefs[0].monthly_summary,false);

 const after=await handler(event('notification-prefs'));
 assert.equal(after.statusCode,200);
 assert.equal(JSON.parse(after.body).monthly_summary,false);
});

test('notification preferences are always scoped to the signed-in owner',async()=>{
 const state=fixture();
 state.notificationPrefs.push({user_id:otherOwner,monthly_summary:true,updated_at:'2026-01-03T00:00:00Z'});
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});

 const before=await handler(event('notification-prefs'));
 assert.equal(JSON.parse(before.body).monthly_summary,true);
 const update=await handler({httpMethod:'POST',queryStringParameters:{action:'notification-prefs'},body:JSON.stringify({user_id:otherOwner,monthly_summary:false})});
 assert.equal(update.statusCode,200);
 assert.equal(state.notificationPrefs.find(row=>row.user_id===owner).monthly_summary,false);
 assert.equal(state.notificationPrefs.find(row=>row.user_id===otherOwner).monthly_summary,true);

 const otherHandler=createWorkspaceHandler({db:fakeDb(state),user:async()=>({id:otherOwner,email:'other@example.com',email_confirmed_at:'2026-01-01T00:00:00Z'}),env:{APP_WORKSPACE_ENABLED:'true'}});
 const other=await otherHandler(event('notification-prefs'));
 assert.equal(JSON.parse(other.body).monthly_summary,true);
});

test('notification preferences reject non-boolean values before writing',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'notification-prefs'},body:JSON.stringify({monthly_summary:'false'})});
 assert.equal(response.statusCode,400);
 assert.equal(JSON.parse(response.body).code,'invalid_notification_pref');
 assert.equal(state.notificationPrefs.length,0);
});

test('notification preferences require a signed-in account',async()=>{
 let touched=false;
 const handler=createWorkspaceHandler({
  db:async()=>{touched=true;throw Error('should not run');},
  user:async()=>{throw Object.assign(new Error('Please sign in.'),{status:401,code:'sign_in_required'});},
  env:{APP_WORKSPACE_ENABLED:'true'}
 });
 const response=await handler(event('notification-prefs'));
 assert.equal(response.statusCode,401);
 assert.equal(JSON.parse(response.body).code,'sign_in_required');
 assert.equal(touched,false);
});

test('website and issue views reject records owned by another account',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const website=await handler(event('website',{id:otherWebsiteId}));
 assert.equal(website.statusCode,404);
 assert.equal(JSON.parse(website.body).code,'website_not_found');
 const issue=await handler(event('issue',{id:otherIssueId}));
 assert.equal(issue.statusCode,404);
 assert.equal(JSON.parse(issue.body).code,'issue_not_found');
});

test('issue detail never returns a finding or audit linked to another website',async()=>{
 const state=fixture();
 state.issues[0].finding_id=otherFindingId;
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('issue',{id:issueId}));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 assert.equal(body.issue.id,issueId);
 assert.equal(body.finding,null);
 assert.equal(body.audit,null);
});

test('issue detail and status update never read or write another owner\'s issue',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const detail=await handler(event('issue',{id:otherIssueId}));
 assert.equal(detail.statusCode,404);
 const lookup=state.calls.find(call=>call.path.startsWith('issues?')&&call.path.includes('id=eq.'+otherIssueId));
 assert.ok(lookup,'issue detail performs an issue lookup');
 assert.match(lookup.path,/website_id=in\.\(/);
 const update=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:otherIssueId,status:'completed'})});
 assert.equal(update.statusCode,404);
 assert.equal(state.issues.find(issue=>issue.id===otherIssueId).status,'new');
});

test('issue detail returns the linked existing tool and saved audit context',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler(event('issue',{id:issueId}));
 assert.equal(response.statusCode,200);
 const body=JSON.parse(response.body);
 assert.equal(body.issue.tool.href,'/ai-visibility-schema-studio');
 assert.equal(body.website.id,websiteId);
 assert.equal(body.finding.id,findingId);
 assert.equal(body.audit.source_job_id,jobId);
});

test('issue lifecycle blocks unresolved completion and records a valid status change',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const unauthorized=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:issueId,status:'resolved'})});
 assert.equal(unauthorized.statusCode,409);
 assert.equal(JSON.parse(unauthorized.body).code,'verification_required');
 assert.equal(state.issues[0].status,'new');
 const valid=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:issueId,status:'completed'})});
 assert.equal(valid.statusCode,200);
 const updated=JSON.parse(valid.body).issue;
 assert.equal(updated.status,'completed');
 assert.equal(updated.verification,'pending');
 assert.ok(updated.date_completed);
 const activity=state.activity.find(row=>row.event_type==='issue.status_changed');
 assert.deepEqual(activity.payload,{issueId,from:'new',to:'completed'});
});

test('verify-issue queues a scan for a completed owned issue and dispatches it',async()=>{
 const state=fixture();
 state.issues[0].status='completed';
 state.issues[0].verification='pending';
 let dispatched=null;
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async(url,opts)=>{dispatched={url,opts};return {ok:true};},
  sign:()=> 'test-signature',
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:issueId})});
 assert.equal(response.statusCode,202);
 const body=JSON.parse(response.body);
 assert.equal(body.run.status,'queued');
 assert.equal(body.reused,false);
 assert.equal(state.verificationRuns[0].issue_id,issueId);
 assert.equal(state.issues[0].verification,'pending');
 assert.ok(state.activity.some(row=>row.event_type==='verification.started'));
 assert.equal(dispatched.url,'https://example.test/.netlify/functions/verify-issue-background');
 assert.equal(dispatched.opts.headers['X-Verification-Signature'],'test-signature');
});

test('verify-issue requires a completed issue and returns an active run instead of duplicating',async()=>{
 const state=fixture();
 let dispatched=0;
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async()=>{dispatched++;return {ok:true};},sign:()=> 'test-signature',
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const notComplete=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:issueId})});
 assert.equal(notComplete.statusCode,409);
 assert.equal(JSON.parse(notComplete.body).code,'issue_not_completed');
 assert.equal(state.verificationRuns.length,0);
 state.issues[0].status='completed';
 state.verificationRuns.push({id:'verification-existing',issue_id:issueId,website_id:websiteId,status:'running',created_at:'2026-01-05T23:50:00Z',started_at:'2026-01-05T23:50:00Z'});
 const active=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:issueId})});
 assert.equal(active.statusCode,202);
 const body=JSON.parse(active.body);
 assert.equal(body.reused,true);
 assert.equal(body.run.id,'verification-existing');
 assert.equal(state.verificationRuns.length,1);
 assert.equal(dispatched,0);
});

test('verify-issue replaces a stale queued run instead of leaving it stuck',async()=>{
 const state=fixture();
 state.issues[0].status='completed';
 state.verificationRuns.push({id:'verification-stale',issue_id:issueId,website_id:websiteId,status:'queued',created_at:'2026-01-05T00:00:00Z'});
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async()=>({ok:true}),sign:()=> 'test-signature',now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:issueId})});
 assert.equal(response.statusCode,202);
 assert.equal(JSON.parse(response.body).reused,false);
 assert.equal(state.verificationRuns[0].status,'failed');
 assert.equal(state.verificationRuns[1].status,'queued');
});

test('verify-issue clears pending verification when dispatch fails',async()=>{
 const state=fixture();
 state.issues[0].status='completed';
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async()=>({ok:false}),sign:()=> 'test-signature',now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:issueId})});
 assert.equal(response.statusCode,503);
 assert.equal(JSON.parse(response.body).code,'verification_dispatch_failed');
 assert.equal(state.verificationRuns[0].status,'failed');
 assert.equal(state.issues[0].verification,'unverified');
});

test('verify-issue rejects another owner\'s issue without creating a run',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},fetchImpl:async()=>({ok:true}),sign:()=> 'test-signature'});
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:otherIssueId})});
 assert.equal(response.statusCode,404);
 assert.equal(JSON.parse(response.body).code,'issue_not_found');
 assert.equal(state.verificationRuns.length,0);
});

test('verify-issue re-crawls a pasted page for a monitoring issue with no linked finding',async()=>{
 const state=fixture();
 const manualId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
 state.issues.push({id:manualId,website_id:websiteId,finding_id:null,title:'Page title is missing',page_url:'https://sample.example/pricing',evidence:{code:'title_missing',url:'https://sample.example/pricing'},severity:'high',explanation:'',recommended_correction:'',recommended_tool:'technical_health',status:'completed',verification:'pending',date_discovered:'2026-01-04T00:00:00Z'});
 let dispatched=0;
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async()=>{dispatched++;return {ok:true};},sign:()=> 'test-signature',
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const post=body=>handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify(body)});

 const missing=await post({id:manualId});
 assert.equal(missing.statusCode,400);
 assert.equal(JSON.parse(missing.body).code,'verification_url_required');

 const foreign=await post({id:manualId,url:'https://other.example/pricing'});
 assert.equal(foreign.statusCode,400);
 assert.equal(JSON.parse(foreign.body).code,'invalid_verification_url');
 assert.equal(state.verificationRuns.length,0);

 const accepted=await post({id:manualId,url:'https://www.sample.example/pricing#section'});
 assert.equal(accepted.statusCode,202);
 const body=JSON.parse(accepted.body);
 assert.equal(body.run.status,'queued');
 assert.equal(body.reused,false);
 assert.deepEqual(state.verificationRuns[0].detail,{pageUrl:'https://www.sample.example/pricing',check:'Page title is missing',manual:true});
 assert.equal(state.issues.find(issue=>issue.id===manualId).verification,'pending');
 assert.ok(state.activity.some(row=>row.event_type==='verification.started'));
 assert.equal(dispatched,1);
});

test('verify-issue replaces an active run when the pasted page changes',async()=>{
 const state=fixture();
 const manualId='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
 state.issues.push({id:manualId,website_id:websiteId,finding_id:null,title:'Page title is missing',page_url:'https://sample.example/pricing',evidence:{code:'title_missing',url:'https://sample.example/pricing'},severity:'high',explanation:'',recommended_correction:'',recommended_tool:'technical_health',status:'completed',verification:'pending',date_discovered:'2026-01-04T00:00:00Z'});
 state.verificationRuns.push({id:'verification-manual',issue_id:manualId,website_id:websiteId,status:'running',detail:{pageUrl:'https://sample.example/old'},created_at:'2026-01-05T23:50:00Z',started_at:'2026-01-05T23:50:00Z'});
 const handler=createWorkspaceHandler({
  db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true',URL:'https://example.test'},
  fetchImpl:async()=>({ok:true}),sign:()=> 'test-signature',now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'verify-issue'},body:JSON.stringify({id:manualId,url:'https://sample.example/pricing'})});
 assert.equal(response.statusCode,202);
 assert.equal(JSON.parse(response.body).reused,false);
 assert.equal(state.verificationRuns[0].status,'failed');
 assert.equal(state.verificationRuns[0].error,'Replaced by a verification of another page.');
 assert.equal(state.verificationRuns[1].status,'queued');
 assert.equal(state.verificationRuns[1].detail.pageUrl,'https://sample.example/pricing');
});

test('verified issues can move to resolved',async()=>{
 const state=fixture();
 state.issues[0].status='completed';
 state.issues[0].verification='verified';
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:issueId,status:'resolved'})});
 assert.equal(response.statusCode,200);
 assert.equal(JSON.parse(response.body).issue.status,'resolved');
});

test('status updates stay closed until APP_WORKSPACE_ENABLED is true',async()=>{
 let touched=false;
 const handler=createWorkspaceHandler({db:async()=>{touched=true;throw Error('should not run');},user,env:{}});
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:issueId,status:'completed'})});
 assert.equal(response.statusCode,503);
 assert.equal(JSON.parse(response.body).code,'workspace_disabled');
 assert.equal(touched,false);
});

test('invalid status values are rejected before any database write',async()=>{
 const state=fixture();
 const handler=createWorkspaceHandler({db:fakeDb(state),user,env:{APP_WORKSPACE_ENABLED:'true'}});
 const response=await handler({httpMethod:'POST',queryStringParameters:{action:'issue-status'},body:JSON.stringify({id:issueId,status:'archived'})});
 assert.equal(response.statusCode,400);
 assert.equal(JSON.parse(response.body).code,'invalid_status');
});
