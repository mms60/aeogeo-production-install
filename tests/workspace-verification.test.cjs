'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createVerificationHandler}=require('../netlify/functions/verify-issue-background');
const {verifyFinding,issuePatchForVerification,verificationEventType,fingerprintForFix,normalizePageUrl,sameSitePageUrl}=require('../netlify/functions/lib/verification');
const {verifyManualIssue}=require('../netlify/functions/lib/manual-verification');

const runId='11111111-1111-4111-8111-111111111111';
const issueId='22222222-2222-4222-8222-222222222222';
const websiteId='33333333-3333-4333-8333-333333333333';
const findingId='44444444-4444-4444-8444-444444444444';

function fixture(){
 const run={id:runId,issue_id:issueId,website_id:websiteId,status:'queued',result:null,detail:{},error:null,created_at:'2026-01-05T00:00:00Z',started_at:null,finished_at:null};
 const issue={id:issueId,website_id:websiteId,finding_id:findingId,title:'Parseable JSON-LD',page_url:'https://sample.example/',evidence:{affectedPages:['https://sample.example/']},status:'completed',verification:'pending',date_completed:'2026-01-04T00:00:00Z'};
 const website={id:websiteId,url:'https://sample.example/',url_host:'sample.example'};
 const finding={id:findingId,website_id:websiteId,title:'Parseable JSON-LD',affected_pages:['https://sample.example/'],audit_run_id:'55555555-5555-4555-8555-555555555555'};
 return {verificationRuns:[run],issues:[issue],websites:[website],findings:[finding],activity:[],calls:[]};
}

function fakeDb(state){
 const matches=(row,params,keys)=>{
  for(const key of keys){
   if(!params.has(key))continue;
   const raw=params.get(key);
   if(raw.startsWith('in.(')){
    if(!raw.slice(4,-1).split(',').includes(row[key]))return false;
   }else if(raw.startsWith('eq.')&&row[key]!==raw.slice(3))return false;
  }
  return true;
 };
 return async function db(path,opts={}){
  state.calls.push({path,opts});
  const [table,query='']=path.split('?');
  const params=new URLSearchParams(query);
  if(table==='verification_runs'&&opts.method==='PATCH'){
   const rows=state.verificationRuns.filter(row=>matches(row,params,['id','issue_id','website_id','status']));
   for(const row of rows)Object.assign(row,opts.body);
   return rows.map(row=>({...row}));
  }
  if(table==='verification_runs'){
   return state.verificationRuns.filter(row=>matches(row,params,['id','issue_id','website_id','status']));
  }
  if(table==='issues'&&opts.method==='PATCH'){
   const row=state.issues.find(row=>matches(row,params,['id','website_id','status']));
   if(!row)return [];
   Object.assign(row,opts.body);
   return [{...row}];
  }
  if(table==='issues')return state.issues.filter(row=>matches(row,params,['id','website_id','status']));
  if(table==='websites')return state.websites.filter(row=>matches(row,params,['id']));
  if(table==='findings')return state.findings.filter(row=>matches(row,params,['id','website_id']));
  if(table==='activity'&&opts.method==='POST'){
   const row={id:'activity-1',created_at:'2026-01-06T00:00:00Z',...opts.body};
   state.activity.push(row);return [row];
  }
  throw new Error('Unexpected database path: '+path);
 };
}

const event=()=>({body:JSON.stringify({id:runId}),headers:{'x-verification-time':'1','x-verification-signature':'sig'}});
const report=name=>({pages:[{url:'https://sample.example/',metrics:[{name,score:100}]}]});

test('verification fingerprint is stable and matches the audit fix identity',()=>{
 assert.equal(fingerprintForFix({id:'schema_validator',affected:['https://sample.example/'],pillar:'tech'}),fingerprintForFix({id:'schema_validator',affected:['https://sample.example/'],pillar:'tech'}));
 assert.notEqual(fingerprintForFix({id:'schema_validator',affected:['https://sample.example/'],pillar:'tech'}),fingerprintForFix({id:'structure',affected:['https://sample.example/'],pillar:'ai'}));
 assert.equal(normalizePageUrl('https://sample.example/'),normalizePageUrl('https://sample.example'));
});

test('verifyFinding verifies only when every affected page passes the original check',()=>{
 const page={url:'https://sample.example/',metrics:[{name:'Parseable JSON-LD',score:100}]};
 assert.equal(verifyFinding({report:{pages:[page]},issue:{},finding:{title:'Parseable JSON-LD',affected_pages:['https://sample.example/']}}).result,'verified');
 assert.equal(verifyFinding({report:{pages:[{...page,metrics:[{name:'Parseable JSON-LD',score:69}]}]},finding:{title:'Parseable JSON-LD',affected_pages:['https://sample.example/']}}).result,'still_present');
 assert.equal(verifyFinding({report:{pages:[page]},finding:{title:'Different check',affected_pages:['https://sample.example/']}}).result,'inconclusive');
 assert.equal(verifyFinding({report:{pages:[{...page,metrics:[{name:'Parseable JSON-LD',score:40}]}]},finding:{title:'Parseable JSON-LD',affected_pages:['https://sample.example/','https://sample.example/missing']}}).result,'still_present');
 assert.equal(verifyFinding({report:{pages:[]},finding:{title:'Parseable JSON-LD',affected_pages:['https://sample.example/']}}).result,'inconclusive');
 assert.equal(verifyFinding({report:{pages:[page]},issue:{},finding:{title:'Parseable JSON-LD'}}).detail.reason,'no_affected_pages');
});

test('issuePatchForVerification moves verified work to completed and failures to rechecking',()=>{
 assert.equal(issuePatchForVerification('verified',{date_completed:null},'2026-01-06T00:00:00Z').status,'completed');
 assert.equal(issuePatchForVerification('still_present',{date_completed:'2026-01-04T00:00:00Z'},'2026-01-06T00:00:00Z').status,'needs_rechecking');
 assert.equal(issuePatchForVerification('still_present',{date_completed:'2026-01-04T00:00:00Z'},'2026-01-06T00:00:00Z').date_completed,null);
 assert.equal(issuePatchForVerification('inconclusive',{}).verification,'pending');
 assert.equal(verificationEventType('verified'),'verification.verified');
 assert.equal(verificationEventType('still_present'),'verification.still_present');
 assert.equal(verificationEventType('failed'),'verification.failed');
});

test('background worker claims, verifies and records a passing recheck',async()=>{
 const state=fixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),
  verifySignature:()=>true,
  crawlSite:async()=>report('Parseable JSON-LD'),
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 const response=await handler(event());
 assert.equal(response.statusCode,200);
 assert.equal(state.verificationRuns[0].status,'completed');
 assert.equal(state.verificationRuns[0].result,'verified');
 assert.equal(state.issues[0].status,'completed');
 assert.equal(state.issues[0].verification,'verified');
 assert.equal(state.issues[0].date_completed,'2026-01-04T00:00:00Z');
 assert.ok(state.activity.some(row=>row.event_type==='verification.verified'));
});

test('background worker keeps the issue open when the finding is still present',async()=>{
 const state=fixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,
  crawlSite:async()=>({pages:[{url:'https://sample.example/',metrics:[{name:'Parseable JSON-LD',score:0}]}]})
 });
 await handler(event());
 assert.equal(state.verificationRuns[0].status,'completed');
 assert.equal(state.verificationRuns[0].result,'still_present');
 assert.equal(state.issues[0].status,'needs_rechecking');
 assert.equal(state.issues[0].verification,'failed');
 assert.equal(state.issues[0].date_completed,null);
 assert.ok(state.activity.some(row=>row.event_type==='verification.still_present'));
});

test('background worker records inconclusive scans without falsely resolving',async()=>{
 const state=fixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,crawlSite:async()=>({pages:[]})
 });
 await handler(event());
 assert.equal(state.verificationRuns[0].status,'completed');
 assert.equal(state.verificationRuns[0].result,'inconclusive');
 assert.equal(state.issues[0].verification,'pending');
 assert.ok(state.activity.some(row=>row.event_type==='verification.inconclusive'));
});

test('background scan errors fail the run and leave the issue verification pending',async()=>{
 const state=fixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,crawlSite:async()=>{throw new Error('network');}
 });
 await handler(event());
 assert.equal(state.verificationRuns[0].status,'failed');
 assert.equal(state.issues[0].verification,'pending');
 assert.ok(state.activity.some(row=>row.event_type==='verification.failed'));
});

test('background worker rejects unsigned events and does not claim a run',async()=>{
 const state=fixture();
 let crawled=false;
 const handler=createVerificationHandler({db:fakeDb(state),verifySignature:()=>false,crawlSite:async()=>{crawled=true;return report('Parseable JSON-LD');}});
 const response=await handler(event());
 assert.equal(response.statusCode,401);
 assert.equal(crawled,false);
 assert.equal(state.verificationRuns[0].status,'queued');
});

test('background worker does nothing when the run was already claimed',async()=>{
 const state=fixture();
 state.verificationRuns[0].status='running';
 let crawled=false;
 const handler=createVerificationHandler({db:fakeDb(state),verifySignature:()=>true,crawlSite:async()=>{crawled=true;return report('Parseable JSON-LD');}});
 const response=await handler(event());
 assert.equal(response.statusCode,200);
 assert.equal(crawled,false);
});

// ---- Monitoring issues: no linked finding, pasted page ----------------------
function manualFixture({tool='technical_health',evidence={code:'title_missing',url:'https://sample.example/pricing'},detail={pageUrl:'https://sample.example/pricing'}}={}){
 const run={id:runId,issue_id:issueId,website_id:websiteId,status:'queued',result:null,detail,error:null,created_at:'2026-01-05T00:00:00Z',started_at:null,finished_at:null};
 const issue={id:issueId,website_id:websiteId,finding_id:null,title:'Page title is missing',page_url:'https://sample.example/pricing',evidence,recommended_tool:tool,status:'completed',verification:'pending',date_completed:'2026-01-04T00:00:00Z'};
 return {verificationRuns:[run],issues:[issue],websites:[{id:websiteId,url:'https://sample.example/',url_host:'sample.example'}],findings:[],activity:[],calls:[]};
}

function manualCrawl(html,url='https://sample.example/pricing',captured={}){
 return async (target,options)=>{
  captured.target=target;captured.options=options;
  options.onPageHtml?.(html,url);
  return {pages:[{url}]};
 };
}

test('a manual verification URL must stay on the issue website',()=>{
 assert.equal(sameSitePageUrl('https://sample.example/','https://sample.example/pricing'),'https://sample.example/pricing');
 assert.equal(sameSitePageUrl('https://sample.example/','https://www.sample.example/pricing#top'),'https://www.sample.example/pricing');
 assert.equal(sameSitePageUrl('https://www.sample.example/','https://sample.example/'),'https://sample.example/');
 assert.equal(sameSitePageUrl('https://sample.example/','https://other.example/pricing'),null);
 assert.equal(sameSitePageUrl('https://sample.example/','https://user:pass@sample.example/'),null);
 assert.equal(sameSitePageUrl('https://sample.example/','javascript:alert(1)'),null);
 assert.equal(sameSitePageUrl('https://sample.example/','not a url'),null);
});

test('manual verification re-crawls only the pasted page and confirms a fixed technical issue',async()=>{
 const state=manualFixture();
 const captured={};
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing</title></head><body><h1>Pricing</h1></body></html>',undefined,captured),
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 await handler(event());
 assert.equal(captured.target,'https://sample.example/pricing');
 assert.equal(captured.options.pageLimit,1);
 assert.equal(state.verificationRuns[0].status,'completed');
 assert.equal(state.verificationRuns[0].result,'verified');
 assert.equal(state.verificationRuns[0].detail.reason,'check_passed');
 assert.equal(state.issues[0].verification,'verified');
 assert.equal(state.issues[0].status,'completed');
 assert.ok(state.activity.some(row=>row.event_type==='verification.verified'));
});

test('manual verification keeps the item open while the stored technical check still fails',async()=>{
 const state=manualFixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><body><h1>Pricing</h1></body></html>')
 });
 await handler(event());
 assert.equal(state.verificationRuns[0].result,'still_present');
 assert.equal(state.verificationRuns[0].detail.code,'title_missing');
 assert.equal(state.issues[0].verification,'failed');
 assert.equal(state.issues[0].status,'needs_rechecking');
 assert.equal(state.issues[0].date_completed,null);
 assert.ok(state.activity.some(row=>row.event_type==='verification.still_present'));
});

test('manual verification checks a content-decay rule against the stored code',async()=>{
 const evidence={code:'structure_missing_h1',url:'https://sample.example/pricing'};
 const fixed=manualFixture({tool:'content_decay',evidence});
 let handler=createVerificationHandler({
  db:fakeDb(fixed),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>Simple pricing for every plan.</p></main></body></html>'),
  now:()=>new Date('2026-01-06T00:00:00Z')
 });
 await handler(event());
 assert.equal(fixed.verificationRuns[0].result,'verified');
 assert.equal(fixed.verificationRuns[0].detail.code,'structure_missing_h1');

 const open=manualFixture({tool:'content_decay',evidence});
 handler=createVerificationHandler({
  db:fakeDb(open),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing</title></head><body><main><p>Simple pricing for every plan.</p></main></body></html>')
 });
 await handler(event());
 assert.equal(open.verificationRuns[0].result,'still_present');
 assert.equal(open.issues[0].status,'needs_rechecking');
});

test('manual verification does not treat a page-change title diff as review',async()=>{
 const evidence={kind:'page_change',change:'updated',url:'https://sample.example/pricing',title:'Pricing'};
 const revised=manualFixture({tool:'content_checker',evidence});
 let handler=createVerificationHandler({
  db:fakeDb(revised),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing v2</title></head><body><p>Updated.</p></body></html>')
 });
 await handler(event());
 assert.equal(revised.verificationRuns[0].result,'inconclusive');
 assert.equal(revised.verificationRuns[0].detail.reason,'change_review_not_verifiable');
 assert.equal(revised.issues[0].verification,'pending');
 assert.equal(revised.issues[0].status,'completed');

 const unchanged=manualFixture({tool:'content_checker',evidence});
 handler=createVerificationHandler({
  db:fakeDb(unchanged),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing</title></head><body><p>Updated.</p></body></html>')
 });
 await handler(event());
 assert.equal(unchanged.verificationRuns[0].result,'inconclusive');
 assert.equal(unchanged.verificationRuns[0].detail.reason,'change_review_not_verifiable');

 const added=manualFixture({tool:'content_checker',evidence:{...evidence,change:'added'}});
 handler=createVerificationHandler({
  db:fakeDb(added),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>New page</title></head><body><p>Added.</p></body></html>')
 });
 await handler(event());
 assert.equal(added.verificationRuns[0].result,'inconclusive');
 assert.equal(added.verificationRuns[0].detail.change,'added');
});

test('manual verification confirms only the part of a page-change item a crawl proves',async()=>{
 const removed={kind:'page_change',change:'removed',url:'https://sample.example/pricing',title:null};
 const restored=manualFixture({tool:'content_checker',evidence:removed});
 let handler=createVerificationHandler({
  db:fakeDb(restored),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Pricing</title></head><body><p>Back.</p></body></html>')
 });
 await handler(event());
 assert.equal(restored.verificationRuns[0].result,'verified');
 assert.equal(restored.verificationRuns[0].detail.reason,'page_restored');

 const other=manualFixture({tool:'content_checker',evidence:removed});
 handler=createVerificationHandler({
  db:fakeDb(other),verifySignature:()=>true,
  crawlSite:manualCrawl('<html><head><title>Home</title></head></html>','https://sample.example/')
 });
 await handler(event());
 assert.equal(other.verificationRuns[0].result,'inconclusive');
 assert.equal(other.verificationRuns[0].detail.reason,'wrong_page');

 for(const change of ['moved','unknown','']){
  const unknown=manualFixture({tool:'content_checker',evidence:{...removed,change}});
  handler=createVerificationHandler({
   db:fakeDb(unknown),verifySignature:()=>true,
   crawlSite:manualCrawl('<html><head><title>Pricing</title></head></html>')
  });
  await handler(event());
  assert.equal(unknown.verificationRuns[0].result,'inconclusive');
  assert.equal(unknown.verificationRuns[0].detail.reason,'no_stored_evidence');
 }
});

test('manual verification is inconclusive when the pasted page cannot be crawled',async()=>{
 const state=manualFixture();
 const handler=createVerificationHandler({
  db:fakeDb(state),verifySignature:()=>true,crawlSite:async()=>{throw new Error('HTTP 404');}
 });
 await handler(event());
 assert.equal(state.verificationRuns[0].status,'completed');
 assert.equal(state.verificationRuns[0].result,'inconclusive');
 assert.equal(state.verificationRuns[0].detail.reason,'page_not_reachable');
 assert.equal(state.issues[0].verification,'pending');
 assert.equal(state.issues[0].status,'completed');
});

test('manual verification fails cleanly when the run has no page address',async()=>{
 const state=manualFixture({detail:{}});
 const handler=createVerificationHandler({db:fakeDb(state),verifySignature:()=>true,crawlSite:async()=>report('Parseable JSON-LD')});
 await handler(event());
 assert.equal(state.verificationRuns[0].status,'failed');
 assert.equal(state.issues[0].verification,'pending');
});

test('unknown monitoring evidence is inconclusive, never verified',()=>{
 assert.equal(verifyManualIssue({issue:{evidence:{}},html:'<html></html>',pageUrl:'https://sample.example/'}).result,'inconclusive');
 assert.equal(verifyManualIssue({issue:{evidence:{kind:'page_change',change:'updated'}},html:'<html><title>New</title></html>',pageUrl:'https://sample.example/'}).detail.reason,'change_review_not_verifiable');
 assert.equal(verifyManualIssue({issue:{evidence:{code:'outdated_data_copyright_year'}},html:'<html><head><title>Pricing</title></head></html>',pageUrl:'https://sample.example/'}).result,'inconclusive');
});
