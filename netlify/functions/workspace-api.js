'use strict';
const {db:defaultDb,user:defaultUser,reply,UUID}=require('./lib/db');
const {workspaceEnabled,toolFor,canTransition,ISSUE_STATUSES}=require('./lib/workspace');

const OPEN_STATUSES=new Set(['new','in_progress','needs_rechecking','reopened']);
const COMPLETED_STATUSES=new Set(['completed','resolved']);

function numberOrNull(value){const n=Number(value);return Number.isFinite(n)?n:null;}
function decorateIssue(issue){return {...issue,tool:toolFor(issue.recommended_tool)};}
function ownerPath(table,userId,extra=''){return table+'?owner_id=eq.'+encodeURIComponent(userId)+extra;}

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

async function dashboardData(database,userId){
  await importWorkspace(database,userId);
  const websites=await database(ownerPath('websites',userId,'&select=id,name,url,url_host,created_at,updated_at&order=created_at.asc'));
  if(!websites.length){
    return {enabled:true,websites:[],activity:[],stats:{websites:0,openIssues:0,highPriority:0,completedImprovements:0,audits:0,lastAuditAt:null}};
  }
  const ids=websites.map(w=>w.id).join(',');
  const [audits,issues,activity]=await Promise.all([
    database('audit_runs?website_id=in.('+ids+')&select=id,website_id,source,source_job_id,overall_score,pages_scanned,created_at&order=created_at.desc&limit=50'),
    database('issues?website_id=in.('+ids+')&select=id,website_id,finding_id,title,page_url,severity,status,verification,recommended_tool,date_discovered,date_completed,updated_at&order=updated_at.desc&limit=500'),
    database('activity?website_id=in.('+ids+')&select=id,website_id,actor,event_type,payload,created_at&order=created_at.desc&limit=20')
  ]);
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
      }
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
  const [website]=await database(ownerPath('websites',userId,'&id=eq.'+encodeURIComponent(id)+'&select=*'));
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
  const [issue]=await database('issues?id=eq.'+encodeURIComponent(id)+'&select=*');
  if(!issue)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const [website]=await database(ownerPath('websites',userId,'&id=eq.'+encodeURIComponent(issue.website_id)+'&select=*'));
  if(!website)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  let finding=null,audit=null;
  if(issue.finding_id){
    [finding]=await database('findings?id=eq.'+encodeURIComponent(issue.finding_id)+'&select=*');
    if(finding){
      [audit]=await database('audit_runs?id=eq.'+encodeURIComponent(finding.audit_run_id)+'&select=id,website_id,source,source_job_id,overall_score,pages_scanned,created_at');
      if(audit)audit.overall_score=numberOrNull(audit.overall_score);
    }
  }
  return {issue:decorateIssue(issue),website,finding,audit};
}

async function updateIssue(database,userId,event){
  let body;try{body=JSON.parse(event.body||'{}');}catch{throw Object.assign(new Error('Invalid request body.'),{status:400,code:'invalid_body'});}
  const id=body.id,status=body.status;
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  if(!ISSUE_STATUSES.includes(status))throw Object.assign(new Error('Invalid issue status.'),{status:400,code:'invalid_status'});
  const [issue]=await database('issues?id=eq.'+encodeURIComponent(id)+'&select=*');
  if(!issue)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const [website]=await database(ownerPath('websites',userId,'&id=eq.'+encodeURIComponent(issue.website_id)+'&select=id,name,url'));
  if(!website)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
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
  else if(status==='resolved'){patch.verification='verified';patch.last_verification_at=new Date().toISOString();}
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

function createWorkspaceHandler({db=defaultDb,user=defaultUser,env=process.env}={}){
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
      if(method==='POST'&&action==='issue-status'){
        const issue=await updateIssue(db,u.id,event);
        return reply(200,{issue});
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
exports.updateIssue=updateIssue;
