'use strict';
const {db:defaultDb,user:defaultUser,reply,UUID,signature}=require('./lib/db');
const {workspaceEnabled,toolFor,canTransition,ISSUE_STATUSES}=require('./lib/workspace');
const {contentFreshness}=require('./lib/decay-monitor');
const {technicalHealth}=require('./lib/technical-health');
const {changeSummary}=require('./lib/page-changes');
const {sameSitePageUrl,normalizePageUrl}=require('./lib/verification');
const {PLANS}=require('./lib/plans');
const {getPage}=require('./lib/crawler');
const {textFromHtml,normalizeText,revisionSummary}=require('./lib/revisions');

const OPEN_STATUSES=new Set(['new','in_progress','needs_rechecking','reopened']);
const COMPLETED_STATUSES=new Set(['completed','resolved']);
const SEVERITY_RANK={critical:0,high:1,medium:2,low:3};

function numberOrNull(value){const n=Number(value);return Number.isFinite(n)?n:null;}
function priorityIssues(issues,websiteNames){
  return [...(issues||[])].filter(issue=>OPEN_STATUSES.has(issue.status)).sort((a,b)=>{
    const severity=(SEVERITY_RANK[a.severity]??9)-(SEVERITY_RANK[b.severity]??9);
    if(severity)return severity;
    return String(b.updated_at||'').localeCompare(String(a.updated_at||''));
  }).slice(0,20).map(issue=>({...issue,website_name:websiteNames.get(issue.website_id)||'Website'}));
}
function decorateIssue(issue){return {...issue,tool:toolFor(issue.recommended_tool)};}
function ownerPath(table,userId,extra=''){return table+'?owner_id=eq.'+encodeURIComponent(userId)+extra;}
async function ownedWebsites(database,userId){return database(ownerPath('websites',userId,'&select=id,name,url,url_host'));}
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
  const baseSelect='url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,jsonld_blocks,jsonld_invalid,schema_types,images,images_missing_alt';
  await Promise.all([...latest.entries()].map(async([websiteId,scan])=>{
    let rows=await optionalRows(database,'scan_health?scan_id=eq.'+encodeURIComponent(scan.id)
      +'&select='+baseSelect+',schema_properties,schema_required_missing,identity&limit=400','technical health rows');
    // Migration 28 adds the richer facts; an older database still renders the
    // base health chip rather than showing every site as unscanned.
    if(rows===null){
      rows=await optionalRows(database,'scan_health?scan_id=eq.'+encodeURIComponent(scan.id)
        +'&select='+baseSelect+'&limit=400','technical health rows');
    }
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
    priorityQueue:priorityIssues(openIssues,websiteNames),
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

async function priorityData(database,userId){
  await importWorkspace(database,userId);
  const websites=await ownedWebsites(database,userId);
  if(!websites.length)return {issues:[],websiteCount:0};
  const ids=websites.map(w=>w.id).join(',');
  const issues=await database('issues?website_id=in.('+ids+')&select=id,website_id,title,page_url,severity,status,verification,recommended_tool,date_discovered,date_completed,updated_at&order=updated_at.desc&limit=500');
  return {issues:priorityIssues(issues,new Map(websites.map(w=>[w.id,w.name]))),websiteCount:websites.length};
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
  let revision=null;
  try{
    [revision]=await database('website_revisions?issue_id=eq.'+encodeURIComponent(issue.id)+'&website_id=eq.'+encodeURIComponent(website.id)+'&select=id,page_url,similarity,changed_words,summary,created_at&order=created_at.desc&limit=1');
  }catch(error){console.warn('Revision history unavailable',error.message);}
  return {issue:decorateIssue(issue),website,finding,audit,verificationRun:verificationRun||null,revision:revision||null};
}

async function historyData(database,userId,id){
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid website ID.'),{status:400,code:'invalid_website'});
  const [website]=await database(ownerPath('websites',userId,'&id=eq.'+encodeURIComponent(id)+'&select=id,name,url,url_host'));
  if(!website)throw Object.assign(new Error('Website not found.'),{status:404,code:'website_not_found'});
  const scans=await optionalRows(database,'scans?website_id=eq.'+encodeURIComponent(id)
    +'&select=id,status,created_at,started_at,finished_at,pages_scanned,crawl_complete,error&order=created_at.desc&limit=30','website history')||[];
  const ids=scans.map(scan=>scan.id).filter(Boolean);
  const comparisons=ids.length
    ?(await optionalRows(database,'scan_comparisons?scan_id=in.('+ids.map(encodeURIComponent).join(',')+')&select=scan_id,previous_scan_id,newly_detected,resolved,recurring,created_at','scan comparisons')||[])
    :[];
  const byScan=new Map(comparisons.map(row=>[row.scan_id,row]));
  const events=await optionalRows(database,'activity?website_id=eq.'+encodeURIComponent(id)
    +'&event_type=in.(scan_completed,scan_failed,scan_page_changes,scan_decay,scan_technical_health)&select=id,event_type,payload,created_at&order=created_at.desc&limit=100','scan activity')||[];
  return {
    website,
    scans:scans.map(scan=>({...scan,comparison:byScan.get(scan.id)||null})),
    activity:events
  };
}

async function billingData(database,userId,now=new Date()){
  const [subscription]=await database('geo_subscriptions?user_id=eq.'+encodeURIComponent(userId)+'&select=plan,status,paid_through,billing_mode,subscription_id,cancel_at_period_end');
  const plan=subscription?.plan?PLANS[subscription.plan]||null:null;
  let catalog=null;
  if(subscription?.plan){
    try{[catalog]=await database('geo_plan_catalog?id=eq.'+encodeURIComponent(subscription.plan)+'&select=id,domains,per_audit,monthly_pages,scans_per_month,approved');}
    catch{}
  }
  const nowIso=now.toISOString();
  const periods=await optionalRows(database,'geo_usage_periods?user_id=eq.'+encodeURIComponent(userId)
    +'&period_start=lte.'+encodeURIComponent(nowIso)+'&period_end=gt.'+encodeURIComponent(nowIso)
    +'&select=period_start,period_end,used_pages,reserved_pages,scans_used,scans_reserved&order=period_start.desc&limit=1','billing usage')||[];
  const websites=await ownedWebsites(database,userId);
  const active=!!subscription&&['active','past_due','canceled'].includes(subscription.status)
    &&Date.parse(subscription.paid_through)>now.getTime();
  return {
    subscription:subscription||null,
    active,
    plan:plan?{id:subscription.plan,name:plan.name,monthly:plan.monthly,annual:plan.annual,
      domains:catalog?.domains??plan.domains,pagesPerAudit:catalog?.per_audit??plan.pagesPerAudit,
      monthlyPages:catalog?.monthly_pages??plan.monthlyPages,scansPerMonth:catalog?.scans_per_month??plan.scansPerMonth}:null,
    usage:periods[0]||null,
    websites:{used:websites.length,limit:catalog?.domains??plan?.domains??0}
  };
}

function websiteInput(body){
  const raw=typeof body.url==='string'?body.url.trim():'';
  if(!raw)throw Object.assign(new Error('Enter the website address.'),{status:400,code:'website_url_required'});
  let url;
  try{url=new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw)?raw:'https://'+raw);}
  catch{throw Object.assign(new Error('Enter a valid website address.'),{status:400,code:'invalid_website_url'});}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password){
    throw Object.assign(new Error('Enter a public http or https website address.'),{status:400,code:'invalid_website_url'});
  }
  const hostname=url.hostname.toLowerCase();
  if(!hostname.includes('.')||hostname==='localhost'||hostname.endsWith('.local')||hostname.endsWith('.internal')){
    throw Object.assign(new Error('Enter a public website hostname.'),{status:400,code:'invalid_website_url'});
  }
  url.hash='';
  return {url:url.toString(),hostname,name:(typeof body.name==='string'?body.name.trim():'').slice(0,120)||hostname};
}

async function createWebsite(database,userId,event,now=new Date()){
  const body=requestBody(event);
  const input=websiteInput(body);
  const [subscription]=await database('geo_subscriptions?user_id=eq.'+encodeURIComponent(userId)+'&select=plan,status,paid_through');
  const active=!!subscription&&['active','past_due','canceled'].includes(subscription.status)
    &&Date.parse(subscription.paid_through)>now.getTime();
  if(!active||!subscription.plan){
    throw Object.assign(new Error('An active subscription is required to add a website.'),{status:403,code:'subscription_required'});
  }
  const plan=PLANS[subscription.plan];
  let catalog=null;
  try{[catalog]=await database('geo_plan_catalog?id=eq.'+encodeURIComponent(subscription.plan)+'&select=domains');}catch{}
  const limit=Math.max(1,Number(catalog?.domains??plan?.domains??1));
  const existing=await database(ownerPath('websites',userId,'&select=id,url_host'));
  if((existing||[]).some(site=>site.url_host===input.hostname)){
    throw Object.assign(new Error('That website is already in your workspace.'),{status:409,code:'website_exists'});
  }
  if((existing||[]).length>=limit){
    throw Object.assign(new Error('Your plan allows '+limit+' website'+(limit===1?'':'s')+'. Remove one or upgrade to add another.'),{status:409,code:'domain_limit_reached'});
  }
  let created;
  try{
    [created]=await database('websites',{
      method:'POST',headers:{Prefer:'return=representation'},
      body:{owner_id:userId,name:input.name,url:input.url,url_host:input.hostname}
    });
  }catch(error){
    if(/duplicate|unique/i.test(String(error.message||''))){
      throw Object.assign(new Error('That website is already in your workspace.'),{status:409,code:'website_exists'});
    }
    throw error;
  }
  if(!created)throw Object.assign(new Error('The website could not be added.'),{status:503,code:'website_create_failed'});
  try{
    await database('activity',{method:'POST',body:{website_id:created.id,actor:'customer',event_type:'website.created',payload:{hostname:input.hostname}}});
  }catch{}
  return {website:created,websites:{used:(existing||[]).length+1,limit}};
}

async function cadenceData(database,userId){
  let prefs=[];
  try{prefs=await database('notification_prefs?user_id=eq.'+encodeURIComponent(userId)+'&select=monitoring_cadence,updated_at&limit=1');}
  catch(error){console.warn('Cadence preference unavailable',error.message);}
  const value=prefs[0]?.monitoring_cadence;
  return {monitoring_cadence:['weekly','monthly'].includes(value)?value:'auto',updated_at:prefs[0]?.updated_at||null};
}

async function updateCadence(database,userId,event){
  const body=requestBody(event);
  const value=String(body.monitoring_cadence||'');
  if(!['auto','weekly','monthly'].includes(value)){
    throw Object.assign(new Error('monitoring_cadence must be auto, weekly or monthly.'),{status:400,code:'invalid_cadence'});
  }
  let saved;
  try{
    [saved]=await database('notification_prefs?on_conflict=user_id',{
      method:'POST',
      headers:{Prefer:'resolution=merge-duplicates,return=representation'},
      body:{user_id:userId,monitoring_cadence:value}
    });
  }catch(error){
    throw Object.assign(new Error('The monitoring cadence could not be saved. Apply database/28-workspace-completion.sql first.'),{status:503,code:'cadence_schema'});
  }
  if(!saved)throw Object.assign(new Error('The monitoring cadence could not be saved.'),{status:503,code:'cadence_save_failed'});
  return {monitoring_cadence:saved.monitoring_cadence||value,updated_at:saved.updated_at||null};
}

async function fetchPageText(url,getPageImpl){
  const page=await getPageImpl(url);
  if(!page||page.status!==200||!(page.text||'').trim()){
    throw Object.assign(new Error('The page could not be fetched for comparison. Check the address and try again.'),{status:502,code:'revision_fetch_failed'});
  }
  return textFromHtml(page.text);
}

async function compareRevision(database,userId,event,{getPageImpl=getPage,now=()=>new Date()}={}){
  const body=requestBody(event);
  const id=body.id;
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  const found=await ownedIssue(database,userId,id);
  if(!found)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const {issue,website}=found;
  const submittedUrl=body.url?sameSitePageUrl(website.url,body.url):null;
  if(body.url&&!submittedUrl){
    throw Object.assign(new Error('Paste a page address on this website.'),{status:400,code:'invalid_revision_url'});
  }
  const baselineUrl=sameSitePageUrl(website.url,issue.page_url||website.url);
  if(!baselineUrl){
    throw Object.assign(new Error('This issue has no comparable page address.'),{status:409,code:'revision_baseline_missing'});
  }
  const pasted=typeof body.text==='string'?normalizeText(body.text):'';
  if(!pasted&&!submittedUrl){
    throw Object.assign(new Error('Paste the updated page text or its address.'),{status:400,code:'revision_source_required'});
  }
  const baselineText=await fetchPageText(baselineUrl,getPageImpl);
  const submittedText=pasted||await fetchPageText(submittedUrl,getPageImpl);
  if(!normalizeText(submittedText)){
    throw Object.assign(new Error('The updated page had no readable text to compare.'),{status:400,code:'revision_empty'});
  }
  const summary=revisionSummary(baselineText,submittedText);
  const at=now().toISOString();
  let saved;
  try{
    [saved]=await database('website_revisions',{
      method:'POST',headers:{Prefer:'return=representation'},
      body:{
        website_id:website.id,issue_id:issue.id,submitted_by:userId,
        page_url:submittedUrl||baselineUrl,source_url:submittedUrl||null,
        baseline_url:baselineUrl,submitted_text:normalizeText(submittedText),baseline_text:normalizeText(baselineText),
        similarity:summary.similarity,changed_words:summary.changedWords,summary,created_at:at
      }
    });
  }catch(error){
    if(/relation .*website_revisions.* does not exist|column .* does not exist/i.test(String(error.message||''))){
      throw Object.assign(new Error('The revision comparison could not be saved. Apply database/28-workspace-completion.sql first.'),{status:503,code:'revision_schema'});
    }
    throw error;
  }
  if(!saved)throw Object.assign(new Error('The revision comparison could not be saved.'),{status:503,code:'revision_save_failed'});
  try{
    await database('activity',{method:'POST',body:{website_id:website.id,actor:'customer',event_type:'revision.compared',payload:{issueId:issue.id,revisionId:saved.id,similarity:summary.similarity,changedWords:summary.changedWords}}});
  }catch{}
  return {revision:saved,comparison:summary};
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
  const body=requestBody(event);
  const id=body.id;
  if(!UUID.test(id||''))throw Object.assign(new Error('Invalid issue ID.'),{status:400,code:'invalid_issue'});
  const found=await ownedIssue(database,userId,id);
  if(!found)throw Object.assign(new Error('Issue not found.'),{status:404,code:'issue_not_found'});
  const {issue,website}=found;
  if(!['completed','needs_rechecking'].includes(issue.status)){
    throw Object.assign(new Error('Complete the action item before running verification.'),{status:409,code:'issue_not_completed'});
  }
  // Monitoring issues have no linked finding. The customer names the page they
  // updated and the worker re-crawls it against the evidence saved on the issue.
  let manualTarget=null;
  if(!issue.finding_id){
    const raw=typeof body.url==='string'?body.url.trim():'';
    if(!raw){
      throw Object.assign(new Error('Paste the page you updated so it can be rechecked.'),{status:400,code:'verification_url_required'});
    }
    manualTarget=sameSitePageUrl(website.url,raw);
    if(!manualTarget){
      let host=website.url_host||'';
      try{host=new URL(website.url).host;}catch{}
      throw Object.assign(new Error('Paste a page address on '+(host||'this website')+'. Verification only re-crawls pages that belong to this website.'),{status:400,code:'invalid_verification_url'});
    }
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
  if(active.length&&manualTarget&&normalizePageUrl(active[0].detail?.pageUrl||'')!==normalizePageUrl(manualTarget)){
    // The user asked to verify a different page than the run already queued.
    // Retire that run instead of silently verifying the previous address.
    await database('verification_runs?id=eq.'+active[0].id+'&status=in.(queued,running)',{
      method:'PATCH',body:{status:'failed',error:'Replaced by a verification of another page.',finished_at:nowIso}
    });
    active.length=0;
  }
  if(active.length)return {run:active[0],reused:true};

  let run;
  try{
    [run]=await database('verification_runs',{
      method:'POST',
      headers:{Prefer:'return=representation'},
      body:{issue_id:issue.id,website_id:website.id,status:'queued',detail:manualTarget
        ?{pageUrl:manualTarget,check:issue.title,manual:true}
        :{pageUrl:issue.page_url||website.url,check:issue.title}}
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
      if(method==='GET'&&action==='history')return reply(200,await historyData(db,u.id,event.queryStringParameters?.id));
      if(method==='GET'&&action==='priority')return reply(200,await priorityData(db,u.id));
      if(method==='GET'&&action==='billing')return reply(200,await billingData(db,u.id,now()));
      if(method==='GET'&&action==='cadence')return reply(200,await cadenceData(db,u.id));
      if(method==='POST'&&action==='create-website')return reply(201,await createWebsite(db,u.id,event,now()));
      if(method==='POST'&&action==='cadence')return reply(200,await updateCadence(db,u.id,event));
      if(method==='POST'&&action==='revision-compare')return reply(201,await compareRevision(db,u.id,event,{now}));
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
exports.historyData=historyData;
exports.priorityData=priorityData;
exports.billingData=billingData;
exports.createWebsite=createWebsite;
exports.cadenceData=cadenceData;
exports.updateCadence=updateCadence;
exports.compareRevision=compareRevision;
exports.notificationPrefsData=notificationPrefsData;
exports.updateNotificationPrefs=updateNotificationPrefs;
exports.updateIssue=updateIssue;
exports.verifyIssue=verifyIssue;
