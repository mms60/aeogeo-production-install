'use strict';
const {db:defaultDb,user:defaultUser,reply,UUID,signature}=require('./lib/db');
const {workspaceEnabled,toolFor,canTransition,ISSUE_STATUSES}=require('./lib/workspace');
const {contentFreshness}=require('./lib/decay-monitor');
const {technicalHealth}=require('./lib/technical-health');
const {changeSummary}=require('./lib/page-changes');

const OPEN_STATUSES=new Set(['new','in_progress','needs_rechecking','reopened']);
const COMPLETED_STATUSES=new Set(['completed','resolved']);

function numberOrNull(value){const n=Number(value);return Number.isFinite(n)?n:null;}
function decorateIssue(issue){return {...issue,tool:toolFor(issue.recommended_tool)};}
function ownerPath(table,userId,extra=''){return table+'?owner_id=eq.'+encodeURIComponent(userId)+extra;}
async function ownedWebsites(database,userId){return database(ownerPath('websites',userId,'&select=id,name,url'));}
async function ownedIssue(database,userId,id){
  const websites=await ownedWebsites(database,userId);
  if(!websites.length)return null;
  const ids=websites.map(w=>w.id).join(',');
  const [issue]=await database('issues?id=eq.'+encodeURIComponent(id)+'&website_id=in.('+ids+')&select=*');
  if(!issue)return null;
  const website=websites.find(w=>w.id===issue.website_id);
  return website?{issue,website}:null;
}
function requestBody(event){
  try{return JSON.parse(event.body||'{}');}
  catch{throw Object.assign(new Error('Invalid request body.'),{status:400,code:'invalid_body'});}
}

async function importWorkspace(database,userId){
  try{
    return await database('rpc/workspace_import_completed_jobs',{method:'POST',body:{p_user:userId}});
  }catch(error){
    if(error?.code==='backend_database'){
      throw Object.assign(new Error('The workspace database is not ready. Apply database/19-platform-workspace.sql before enabling this view.'),{status:503,code:'workspace_schema'});
    }
    throw error;
  }
}

// The dashboard reads monitoring tables that arrive with migrations 22 and 25.
// An older database must still render, so a missing table degrades to "not
// scanned" instead of failing the whole page.
function optionalRows(database,path,label){
  return database(path).catch(error=>{
    console.warn('Workspace dashboard could not read '+label,error.message);
    return null;
  });
}

async function freshnessByWebsite(database,scans){
  const latest=new Map();
  for(const scan of scans||[]){
    if(scan?.website_id&&!latest.has(scan.website_id))latest.set(scan.website_id,scan);
  }
  const result=new Map();
  await Promise.all([...latest.entries()].map(async([websiteId,scan])=>{
    const rows=await optionalRows(database,'scan_decay?scan_id=eq.'+encodeURIComponent(scan.id)+'&select=url,band,severity&limit=400','content decay rows');
    if(rows===null)return;
    result.set(websiteId,contentFreshness({scan,rows}));
  }));
  return result;
}

// Technical health is recorded by migration 27; an older database, or a scan
// before the pass existed, degrades to "not scanned" like content freshness.
async function healthByWebsite(database,scans){
  const latest=new Map();
  for(const scan of scans||[]){
    if(scan?.website_id&&!latest.has(scan.website_id))latest.set(scan.website_id,scan);
  }
  const result=new Map();
  await Promise.all([...latest.entries()].map(async([websiteId,scan])=>{
    const rows=await optionalRows(database,'scan_health?scan_id=eq.'+encodeURIComponent(scan.id)
      +'&select=url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,jsonld_blocks,jsonld_invalid,schema_types,images,images_missing_alt&limit=400','technical health rows');
    if(rows===null)return;
    result.set(websiteId,technicalHealth({scan,rows}));
  }));
  return result;
}

// Page changes are already logged by the runner as a scan_page_changes activity
// row. Read the recent ones for these websites and keep each site's latest
// event, which is only shown when it belongs to that site's latest completed
// scan.
async function changesByWebsite(database,ids,scans){
  const latest=new Map();
  for(const scan of scans||[]){
    if(scan?.website_id&&!latest.has(scan.website_id))latest.set(scan.website_id,scan);
  }
  if(!latest.size)return new Map();
  const events=await database('activity?website_id=in.('+ids+')'
    +'&event_type=eq.scan_page_changes&select=website_id,payload,created_at&order=created_at.desc&limit=200');
  const byWebsite=new Map();
  for(const event of events||[]){
    if(!event?.website_id)continue;
    if(!byWebsite.has(event.website_id))byWebsite.set(event.website_id,[]);
    byWebsite.get(event.website_id).push(event);
  }
  const result=new Map();
  for(const [websiteId,scan] of latest){
    // Pick the event that belongs to this scan. Row order alone is not trusted:
    // an older comparison must never be presented as the latest scan's state.
    const event=(byWebsite.get(websiteId)||[])
      .find(entry=>String(entry?.payload?.scanId||'')===String(scan.id))||null;
    result.set(websiteId,changeSummary({scan,event}));
  }
  return result;
}

async function dashboardData(database,userId){
  await importWorkspace(database,userId);
  const websites=await database(ownerPath('websites',userId,'&select=id,name,url,url_host,created_at,updated_at&order=created_at.asc'));
  if(!websites.length){
    return {enabled:true,websites:[],activity:[],stats:{websites:0,openIssues:0,highPriority:0,completedImprovements:0,audits:0,lastAuditAt:null}};
  }
  const ids=websites.map(w=>w.id).join(',');
  const [audits,issues,activity,scans]=await Promise.all([
    database('audit_runs?website_id=in.('+ids+')&select=id,website_id,source,source_job_id,overall_score,pages_scanned,created_at&order=created_at.desc&limit=50'),
    database('issues?website_id=in.('+ids+')&select=id,website_id,finding_id,title,page_url,severity,status,verification,recommended_tool,date_discovered,date_completed,updated_at&order=updated_at.desc&limit=500'),
    database('activity?website_id=in.('+ids+')&select=id,website_id,actor,event_type,payload,created_at&order=created_at.desc&limit=20'),
    optionalRows(database,'scans?website_id=in.('+ids+')&status=eq.done&select=id,website_id,finished_at&order=finished_at.desc&limit=200','monitoring scans')
  ]);
  const freshness=await freshnessByWebsite(database,scans);
  const health=await healthByWebsite(database,scans);
  const changes=await changesByWebsite(database,ids,scans);
  const latest=new Map();
  for(const audit of audits){if(!latest.has(audit.website_id))latest.set(audit.website_id,audit);}
  const byWebsite=new Map(websites.map(w=>[w.id,[]]));
  for(const issue of issues)byWebsite.get(issue.website_id)?.push(issue);
  const websiteNames=new Map(websites.map(w=>[w.id,w.name]));
  const rows=websites.map(w=>{
    const list=byWebsite.get(w.id)||[];
    const open=list.filter(i=>OPEN_STATUSES.has(i.status));
    const audit=latest.get(w.id)||null;
    return {
      ...w,
      latestAudit:audit?{...audit,overall_score:numberOrNull(audit.overall_score)}:null,
      counts:{
        open:open.length,
        high:open.filter(i=>i.severity==='high'||i.severity==='critical').length,
        completed:list.filter(i=>COMPLETED_STATUSES.has(i.status)).length,
        total:list.length
      },
      freshness:freshness.get(w.id)||contentFreshness(),
      health:health.get(w.id)||technicalHealth(),
      changes:changes.get(w.id)||changeSummary()
    };
  });
  const openIssues=issues.filter(i=>OPEN_STATUSES.has(i.status));
  return {
    enabled:true,
    websites:rows,
    activity:activity.map(a=>({...a,website_name:websiteNames.get(a.website_id)||'Website'})),
    stats:{
      websites:rows.length,
      openIssues:openIssues.length,
      highPriority:openIssues.filter(i=>i.severity==='high'||i.severity==='critical').length,
      completedImprovements:issues.filter(i=>COMPLETED_STATUSES.has(i.status)).length,
      audits:audits.length,
      lastAuditAt:audits[0]?.created_at||null
    }
  };
}

async function websiteData(database,userId,id){
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid website ID.'),{status:400,code:'invalid_website'});
  await importWorkspace(database,userId);
  const [website]=await database(ownerPath('websites',userId,'&id=eq.'+encodeURIComponent(id)+'&select=id,name,url,url_host,created_at,updated_at'));
  if(!website)throw Object.assign(new Error('Website not found.'),{status:404,code:'website_not_found'});
  const [audits,issues,activity]=await Promise.all([
    database('audit_runs?website_id=eq.'+encodeURIComponent(id)+'&select=id,website_id,source,source_job_id,overall_score,pages_scanned,pillar_scores,created_at&order=created_at.desc&limit=50'),
    database('issues?website_id=eq.'+encodeURIComponent(id)+'&select=*&order=updated_at.desc&limit=200'),
    database('activity?website_id=eq.'+encodeURIComponent(id)+'&select=id,website_id,actor,event_type,payload,created_at&order=created_at.desc&limit=20')
  ]);
  const open=issues.filter(i=>OPEN_STATUSES.has(i.status));
  return {
    website,
    audits:audits.map(a=>({...a,overall_score:numberOrNull(a.overall_score)})),
    issues:issues.map(decorateIssue),
    activity,
    stats:{
      open:open.length,
      high:open.filter(i=>i.severity==='high'||i.severity==='critical').length,
      completed:issues.filter(i=>COMPLETED_STATUSES.has(i.status)).length,
      total:issues.length,
      lastAuditAt:audits[0]?.created_at||null
    }
  };
}

async function issueData(database,userId,id){
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  const found=await ownedIssue(database,userId,id);
  if(!found)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const {issue,website}=found;
  let finding=null,audit=null;
  if(issue.finding_id){
    const findings=await database('findings?id=eq.'+encodeURIComponent(issue.finding_id)+'&website_id=eq.'+encodeURIComponent(website.id)+'&select=*');
    finding=findings[0]||null;
    if(finding){
      const audits=await database('audit_runs?id=eq.'+encodeURIComponent(finding.audit_run_id)+'&website_id=eq.'+encodeURIComponent(website.id)+'&select=id,website_id,source,source_job_id,overall_score,pages_scanned,created_at');
      audit=audits[0]||null;
      if(audit)audit.overall_score=numberOrNull(audit.overall_score);
    }
  }
  const [verificationRun]=await database('verification_runs?issue_id=eq.'+encodeURIComponent(issue.id)+'&website_id=eq.'+encodeURIComponent(website.id)+'&select=id,status,result,detail,error,created_at,started_at,finished_at&order=created_at.desc&limit=1');
  return {issue:decorateIssue(issue),website,finding,audit,verificationRun:verificationRun||null};
}

// The row is always keyed by the authenticated user. A user_id in the request
// body is ignored so one account can never change another account's opt-out.
async function notificationPrefsData(database,userId){
  const [prefs]=await database('notification_prefs?user_id=eq.'+encodeURIComponent(userId)+'&select=monthly_summary,updated_at&limit=1');
  return {monthly_summary:prefs?.monthly_summary!==false,updated_at:prefs?.updated_at||null};
}

async function updateNotificationPrefs(database,userId,event){
  const body=requestBody(event);
  if(typeof body.monthly_summary!=='boolean'){
    throw Object.assign(new Error('monthly_summary must be true or false.'),{status:400,code:'invalid_notification_pref'});
  }
  const [saved]=await database('notification_prefs?on_conflict=user_id',{
    method:'POST',
    headers:{Prefer:'resolution=merge-duplicates,return=representation'},
    body:{user_id:userId,monthly_summary:body.monthly_summary}
  });
  if(!saved)throw Object.assign(new Error('The notification preference could not be saved.'),{status:503,code:'notification_pref_save_failed'});
  return {monthly_summary:saved.monthly_summary!==false,updated_at:saved.updated_at||null};
}

async function updateIssue(database,userId,event){
  const body=requestBody(event);
  const id=body.id,status=body.status;
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  if(!ISSUE_STATUSES.includes(status))throw Object.assign(new Error('Invalid issue status.'),{status:400,code:'invalid_status'});
  const found=await ownedIssue(database,userId,id);
  if(!found)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const {issue,website}=found;
  if(status==='resolved'&&issue.verification!=='verified'){
    throw Object.assign(new Error('Resolved requires a verified recheck. Complete the issue, then verify it with a later scan.'),{status:409,code:'verification_required'});
  }
  if(!canTransition(issue.status,status)){
    throw Object.assign(new Error('That status change is not available from '+issue.status+'.'),{status:409,code:'invalid_transition'});
  }
  const fromStatus=issue.status;
  const patch={status};
  if(status==='completed'){patch.date_completed=new Date().toISOString();patch.verification='pending';}
  else if(status==='needs_rechecking'){patch.verification='pending';}
  else if(status==='reopened'){patch.date_completed=null;patch.verification='unverified';}
  else if(status==='resolved'){patch.verification='verified';patch.last_verification_at=issue.last_verification_at||new Date().toISOString();patch.date_completed=issue.date_completed||new Date().toISOString();}
  else{patch.verification='unverified';patch.date_completed=null;}
  const updated=await database('issues?id=eq.'+encodeURIComponent(id)+'&website_id=eq.'+encodeURIComponent(website.id),{
    method:'PATCH',headers:{Prefer:'return=representation'},body:patch
  });
  if(!updated?.length)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  await database('activity',{
    method:'POST',headers:{Prefer:'return=representation'},
    body:{website_id:website.id,actor:'customer',event_type:'issue.status_changed',payload:{issueId:id,from:fromStatus,to:status}}
  });
  return decorateIssue(updated[0]);
}

function siteOrigin(env={}){
  const raw=env.PUBLIC_SITE_URL||env.URL||'https://aeogeosearch.com';
  try{
    const u=new URL(raw);
    if(u.protocol!=='https:'||u.username||u.password)throw Error();
    return u.origin;
  }catch{
    throw Object.assign(new Error('The public site address is not configured correctly.'),{status:503,code:'site_configuration'});
  }
}

async function verifyIssue(database,userId,event,{fetchImpl=fetch,sign=signature,env=process.env,now=()=>new Date()}={}){
  const id=requestBody(event).id;
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  const found=await ownedIssue(database,userId,id);
  if(!found)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const {issue,website}=found;
  if(!['completed','needs_rechecking'].includes(issue.status)){
    throw Object.assign(new Error('Complete the action item before running verification.'),{status:409,code:'issue_not_completed'});
  }
  if(!issue.finding_id){
    throw Object.assign(new Error('This action item has no linked finding to verify.'),{status:409,code:'verification_unavailable'});
  }

  const nowDate=now(),nowIso=nowDate.toISOString();
  const queuedBefore=new Date(nowDate.getTime()-10*60*1000).toISOString();
  const runningBefore=new Date(nowDate.getTime()-30*60*1000).toISOString();
  await database('verification_runs?issue_id=eq.'+issue.id+'&status=eq.queued&created_at=lt.'+encodeURIComponent(queuedBefore),{
    method:'PATCH',body:{status:'failed',error:'The verification scan did not finish.',finished_at:nowIso}
  });
  await database('verification_runs?issue_id=eq.'+issue.id+'&status=eq.running&started_at=lt.'+encodeURIComponent(runningBefore),{
    method:'PATCH',body:{status:'failed',error:'The verification scan did not finish.',finished_at:nowIso}
  });
  const activeQuery='verification_runs?issue_id=eq.'+issue.id+'&status=in.(queued,running)&select=id,status,result,detail,error,created_at,started_at,finished_at&order=created_at.desc&limit=1';
  const active=await database(activeQuery);
  if(active.length)return {run:active[0],reused:true};

  let run;
  try{
    [run]=await database('verification_runs',{
      method:'POST',
      headers:{Prefer:'return=representation'},
      body:{issue_id:issue.id,website_id:website.id,status:'queued',detail:{pageUrl:issue.page_url||website.url,check:issue.title}}
    });
  }catch(error){
    const existing=await database(activeQuery);
    if(existing.length)return {run:existing[0],reused:true};
    throw error;
  }
  if(!run)throw Object.assign(new Error('The verification scan could not be queued.'),{status:503,code:'verification_queue_failed'});

  await database('issues?id=eq.'+issue.id+'&website_id=eq.'+website.id,{method:'PATCH',body:{verification:'pending'}});
  try{
    await database('activity',{
      method:'POST',
      body:{website_id:website.id,actor:'scan',event_type:'verification.started',payload:{issueId:issue.id,runId:run.id}}
    });
  }catch(error){
    console.warn('Verification start activity not recorded',run.id,error.message);
  }

  const time=String(nowDate.getTime());
  try{
    const response=await fetchImpl(siteOrigin(env)+'/.netlify/functions/verify-issue-background',{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Verification-Time':time,'X-Verification-Signature':sign(run.id,time)},
      body:JSON.stringify({id:run.id}),
      signal:AbortSignal.timeout(15000)
    });
    if(!response?.ok)throw new Error('Dispatch failed');
  }catch(error){
    console.error('Verification dispatch failed',run.id,error.message);
    try{
      await database('verification_runs?id=eq.'+run.id+'&status=eq.queued',{
        method:'PATCH',body:{status:'failed',error:'The verification scan could not start.',finished_at:now().toISOString()}
      });
      await database('issues?id=eq.'+issue.id+'&website_id=eq.'+website.id,{method:'PATCH',body:{verification:'unverified'}});
    }catch(cleanupError){
      console.error('Verification dispatch cleanup failed',run.id,cleanupError.message);
    }
    throw Object.assign(new Error('The verification scan could not start. Please retry.'),{status:503,code:'verification_dispatch_failed'});
  }
  return {run,reused:false};
}

function createWorkspaceHandler({db=defaultDb,user=defaultUser,env=process.env,fetchImpl=fetch,sign=signature,now=()=>new Date()}={}){
  return async event=>{
    try{
      if(!workspaceEnabled(env)){
        return reply(503,{code:'workspace_disabled',error:'The website workspace is not enabled yet. Your existing audit reports remain available.'});
      }
      const u=await user(event);
      const method=String(event.httpMethod||'GET').toUpperCase();
      const action=event.queryStringParameters?.action||'dashboard';
      if(method==='GET'&&action==='dashboard')return reply(200,await dashboardData(db,u.id));
      if(method==='GET'&&action==='website')return reply(200,await websiteData(db,u.id,event.queryStringParameters?.id));
      if(method==='GET'&&action==='issue')return reply(200,await issueData(db,u.id,event.queryStringParameters?.id));
      if(method==='GET'&&action==='notification-prefs')return reply(200,await notificationPrefsData(db,u.id));
      if(method==='POST'&&action==='notification-prefs')return reply(200,await updateNotificationPrefs(db,u.id,event));
      if(method==='POST'&&action==='issue-status'){
        const issue=await updateIssue(db,u.id,event);
        return reply(200,{issue});
      }
      if(method==='POST'&&action==='verify-issue'){
        return reply(202,await verifyIssue(db,u.id,event,{fetchImpl,sign,env,now}));
      }
      return reply(404,{error:'Unknown request.'});
    }catch(error){
      console.error('workspace-api',error.status||'internal',error.code||'request_failed');
      return reply(error.status||500,{error:error.status?error.message:'Workspace data could not load. Please retry or contact support.',code:error.code||undefined});
    }
  };
}

exports.handler=createWorkspaceHandler();
exports.createWorkspaceHandler=createWorkspaceHandler;
exports.dashboardData=dashboardData;
exports.websiteData=websiteData;
exports.issueData=issueData;
exports.notificationPrefsData=notificationPrefsData;
exports.updateNotificationPrefs=updateNotificationPrefs;
exports.updateIssue=updateIssue;
exports.verifyIssue=verifyIssue;
