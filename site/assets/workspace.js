/* Private website workspace. Authentication and ownership stay server-side. */
(()=>{'use strict';
const API='/.netlify/functions/workspace-api';
const SEARCH_API='/.netlify/functions/search-performance';
const supabaseURL='https://ftwohoenimegsmtliqgz.supabase.co';
const publicKey='sb_publishable_0T08Pe4A0ZvoHD5CXrd1iA_BvUyVxAO';
const $=id=>document.getElementById(id);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const OPEN_STATUSES=new Set(['new','in_progress','needs_rechecking','reopened']);
const COMPLETED_STATUSES=new Set(['completed','resolved']);
const STATUS_LABELS={new:'New',in_progress:'In progress',completed:'Completed',needs_rechecking:'Needs rechecking',resolved:'Resolved',reopened:'Reopened'};
const VERIFICATION_LABELS={unverified:'Unverified',pending:'Pending recheck',verified:'Verified',failed:'Still detected'};
const TRANSITIONS={new:['in_progress','completed','reopened'],in_progress:['new','completed','reopened'],completed:['needs_rechecking','resolved','reopened'],needs_rechecking:['completed','resolved','reopened'],resolved:['reopened'],reopened:['in_progress','completed']};
let client;

const getClient=()=>client||(client=window.supabase.createClient(supabaseURL,publicKey,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:false}}));
const statusLabel=v=>STATUS_LABELS[v]||v||'Unknown';
const verificationLabel=v=>VERIFICATION_LABELS[v]||v||'Unknown';
const scoreText=v=>v===null||v===undefined||v===''?'n/a':(Number.isFinite(Number(v))?Math.round(Number(v)):'n/a');
const dateText=v=>{if(!v)return 'Not yet';const d=new Date(v);return Number.isNaN(d.getTime())?'Not recorded':d.toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'});};
const dateTimeText=v=>{if(!v)return 'Not yet';const d=new Date(v);return Number.isNaN(d.getTime())?'Not recorded':d.toLocaleString();};
function safeHTTP(v){try{const u=new URL(v);return u.protocol==='https:'?u.href:'#';}catch{return '#';}}
function pageText(v){if(!v)return 'Website-wide';try{const u=new URL(v);return (u.pathname==='/'?u.hostname:u.pathname)+(u.search||'');}catch{return String(v);}}
function signIn(){const next=location.pathname+location.search+location.hash;location.replace('/login/?next='+encodeURIComponent(next));}
function setVisible(id,visible){const el=$(id);if(el)el.hidden=!visible;}
function websitePath(id){return '/app/websites/'+encodeURIComponent(id);}
function issuePath(websiteId,issueId){return websitePath(websiteId)+'/issues/'+encodeURIComponent(issueId);}
function historyPath(id){return websitePath(id)+'/history';}
function navigate(path,{replace=false}={}){
 const target=path||'/app/dashboard/';
 if(replace)history.replaceState({},'',target);else history.pushState({},'',target);
 route();
}
function routeLink(path,label,className=''){
 return '<a'+(className?' class="'+esc(className)+'"':'')+' data-route href="'+esc(path)+'">'+label+'</a>';
}

async function request(endpoint,action,{query='',body}={}){
 const result=await getClient().auth.getSession();
 if(result.error||!result.data?.session){signIn();throw Object.assign(Error('Please sign in to continue.'),{status:401});}
 const headers={Authorization:'Bearer '+result.data.session.access_token};
 if(body)headers['Content-Type']='application/json';
 const response=await fetch(endpoint+'?action='+encodeURIComponent(action)+query,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
 let payload;try{payload=await response.json();}catch{throw Error('The workspace response could not be read. Please retry.');}
 if(response.status===401){signIn();throw Object.assign(Error('Your session has ended. Sign in again.'),{status:401});}
 if(!response.ok)throw Object.assign(Error(payload.error||'Workspace request failed.'),{code:payload.code,status:response.status});
 return payload;
}
function api(action,options){return request(API,action,options);}
function searchApi(action,options){return request(SEARCH_API,action,options);}

function showGate(title,copy){
 setVisible('workspace-loading',false);setVisible('workspace-app',false);setVisible('workspace-gate',true);
 $('workspace-gate-title').textContent=title;$('workspace-gate-copy').textContent=copy;
}
function showApp(content,breadcrumbs){
 $('workspace-breadcrumbs').innerHTML=breadcrumbs||routeLink('/app/dashboard/','Workspace');
 $('workspace-view').innerHTML=content;
 setVisible('workspace-loading',false);setVisible('workspace-gate',false);setVisible('workspace-app',true);
}
function showError(error){
 if(error?.code==='workspace_disabled'){showGate('The website workspace is not enabled yet.','Your existing audit reports and account remain available. The workspace will appear here when the feature flag is enabled.');return;}
 if(error?.code==='workspace_schema'){showGate('Workspace setup is not complete.','The workspace database migration still needs to be applied. Your existing audit reports and account are unaffected.');return;}
 showApp('<div class="workspace-empty"><h3>This view could not load</h3><p>'+esc(error?.message||'Please retry.')+'</p><button class="workspace-button secondary" id="workspace-retry" type="button">Retry</button> <a class="workspace-link-button secondary" href="/account/">Return to account</a></div>');
 $('workspace-retry')?.addEventListener('click',route);
}
function statCard(value,label){return '<div class="workspace-stat"><strong>'+esc(value)+'</strong><span>'+esc(label)+'</span></div>';}
function activityLabel(item){
 const payload=item.payload||{};
 if(item.event_type==='audit.imported')return 'Saved audit imported'+(payload.score!==null&&payload.score!==undefined?' · score '+esc(Math.round(Number(payload.score))):'');
 if(item.event_type==='issue.status_changed')return 'Action item moved to '+esc(statusLabel(payload.to));
 if(item.event_type==='verification.started')return 'Verification scan started';
 if(item.event_type==='verification.verified')return 'Fix verified';
 if(item.event_type==='verification.still_present')return 'Verification still found the issue';
 if(item.event_type==='verification.inconclusive')return 'Verification scan inconclusive';
 if(item.event_type==='verification.failed')return 'Verification scan failed';
 return esc(String(item.event_type||'Workspace update').replace(/[._]/g,' '));
}
function activityList(items){
 if(!items.length)return '<p class="workspace-note">No workspace activity yet. Your first imported audit will appear here.</p>';
 return '<ul class="workspace-activity">'+items.map(item=>'<li><span class="workspace-activity-dot" aria-hidden="true"></span><div><p><strong>'+esc(item.website_name||'')+'</strong> · '+activityLabel(item)+'</p><time datetime="'+esc(item.created_at||'')+'">'+esc(dateTimeText(item.created_at))+'</time></div></li>').join('')+'</ul>';
}
function issueRow(issue){
 return '<a class="workspace-issue" data-route href="'+esc(issuePath(issue.website_id,issue.id))+'"><span class="workspace-severity '+esc(issue.severity)+'">'+esc(issue.severity)+'</span><span class="workspace-issue-main"><strong>'+esc(issue.title)+'</strong><small>'+esc(pageText(issue.page_url))+(issue.website_name?' · '+esc(issue.website_name):'')+'</small></span><span class="workspace-status '+esc(issue.status)+'">'+esc(statusLabel(issue.status))+'</span></a>';
}
function issueBlock(title,items,empty){
 return '<section class="workspace-section"><div class="workspace-section-head"><h2>'+esc(title)+'</h2><p>'+items.length+' item'+(items.length===1?'':'s')+'</p></div>'+(items.length?'<div class="workspace-list">'+items.map(issueRow).join('')+'</div>':'<div class="workspace-empty"><p>'+esc(empty)+'</p></div>')+'</section>';
}
function auditRows(audits){
 if(!audits.length)return '<p class="workspace-note">No saved audits are linked to this website yet.</p>';
 return '<div class="workspace-list">'+audits.map(a=>'<div class="workspace-card"><div class="workspace-section-head"><div><strong>'+esc(a.source==='geo_audit_free'?'Free audit':a.source==='import'?'Imported audit':'Paid audit')+'</strong><p class="workspace-note">'+esc(dateText(a.created_at))+' · '+esc(a.pages_scanned||0)+' pages</p></div><div class="workspace-website-score">'+esc(scoreText(a.overall_score))+'<span class="workspace-note"> / 100</span></div></div>'+(a.source_job_id?'<a class="workspace-link-button secondary" href="/geo-audit/run/?report='+encodeURIComponent(a.source_job_id)+'">Open saved report →</a>':'<p class="workspace-note">This audit was imported without a report link.</p>')+'</div>').join('')+'</div>';
}

async function renderDashboard(){
 const [data,cadence]=await Promise.all([api('dashboard'),api('cadence').catch(()=>({monitoring_cadence:'auto'}))]);
 const stats=data.stats||{};
 const hero='<div class="workspace-hero"><div><p class="eyebrow">Website workspace</p><h1>Your AEO GEO workspace</h1><p>Track saved audit health, outstanding Action Center items and completed improvements for each website.</p></div><a class="workspace-button" href="/geo-audit/run/">Run a new audit →</a></div>';
 const statGrid='<div class="workspace-stats">'+statCard(stats.websites||0,'Websites')+statCard(stats.openIssues||0,'Open action items')+statCard(stats.highPriority||0,'High priority')+statCard(stats.completedImprovements||0,'Completed improvements')+'</div>';
 const changed=(data.websites||[]).reduce((sum,w)=>{const c=w.changes||{};return sum+(c.status==='changed'?(Number(c.added)||0)+(Number(c.updated)||0)+(Number(c.removed)||0):0);},0);
 const next=(data.priorityQueue||[])[0];
 const headline='<div class="workspace-card"><p><strong>What changed:</strong> '+changed+' page change'+(changed===1?'':'s')+' in the latest scans. <strong>Improved:</strong> '+esc(stats.completedImprovements||0)+' completed action item'+(Number(stats.completedImprovements)===1?'':'s')+'. <strong>Still open:</strong> '+esc(stats.openIssues||0)+'.</p><p class="workspace-note">'+(next?'Next: '+esc(next.title)+' · '+esc(next.website_name||'Website'):'Next: run an audit or wait for the next monitoring scan.')+'</p></div>';
 let websites;
 if(!data.websites.length){
  websites='<div class="workspace-empty"><h3>No website workspace yet</h3><p>Run your first GEO audit. Completed audits are imported automatically, and their findings become Action Center items.</p><a class="workspace-button" href="/geo-audit/run/">Open the audit tool →</a></div>';
 }else{
  const freshnessChip=w=>{const f=w.freshness||{};if(f.status==='attention')return '<span class="workspace-chip warn" title="'+esc(f.label||'')+'">'+esc(f.findings)+' content decay '+(Number(f.findings)===1?'finding':'findings')+'</span>';if(f.status==='fresh')return '<span class="workspace-chip good">Content fresh</span>';return '<span class="workspace-chip">Content freshness: not scanned</span>';};
  const changesChip=w=>{const c=w.changes||{};if(c.status==='changed')return '<span class="workspace-chip" title="'+esc(c.label||'')+'">'+esc(c.added)+' added · '+esc(c.updated)+' updated · '+esc(c.removed)+' removed</span>';if(c.status==='unchanged')return '<span class="workspace-chip good">No page changes</span>';return '<span class="workspace-chip">Page changes: not compared</span>';};
  const technicalChip=w=>{const h=w.health||{};if(h.status==='attention')return '<span class="workspace-chip warn" title="'+esc(h.label||'')+'">'+esc(h.issues)+' technical '+(Number(h.issues)===1?'issue':'issues')+'</span>';if(h.status==='clear')return '<span class="workspace-chip good">Technical health clear</span>';return '<span class="workspace-chip">Technical health: not scanned</span>';};
  websites='<div class="workspace-websites">'+data.websites.map(w=>'<a class="workspace-website-card" data-route href="'+esc(websitePath(w.id))+'"><div class="workspace-website-head"><div><h2>'+esc(w.name)+'</h2>'+(w.url_host&&w.url_host!==w.name?'<p>'+esc(w.url_host)+'</p>':'')+'</div><div class="workspace-website-score">'+esc(scoreText(w.latestAudit?.overall_score))+'<span class="workspace-note"> / 100</span></div></div><div class="workspace-website-meta"><span class="workspace-chip">'+esc(w.counts.open)+' open</span><span class="workspace-chip '+(w.counts.high?'warn':'')+'">'+esc(w.counts.high)+' high</span><span class="workspace-chip good">'+esc(w.counts.completed)+' completed</span>'+freshnessChip(w)+technicalChip(w)+changesChip(w)+'<span class="workspace-chip">Last audit '+esc(dateText(w.latestAudit?.created_at))+'</span></div></a>').join('')+'</div>';
 }
 const priority=(data.priorityQueue||[]).length?'<section class="workspace-section"><div class="workspace-section-head"><h2>Fix these first</h2><p>Across all websites</p></div><div class="workspace-list">'+data.priorityQueue.map(issueRow).join('')+'</div></section>':'';
 const cadenceForm='<form class="workspace-form" id="workspace-cadence-form"><label for="workspace-cadence">Monitoring cadence<select id="workspace-cadence" name="monitoring_cadence"><option value="auto"'+(cadence.monitoring_cadence==='auto'?' selected':'')+'>Automatic (use plan allowance)</option><option value="weekly"'+(cadence.monitoring_cadence==='weekly'?' selected':'')+'>Weekly or slower</option><option value="monthly"'+(cadence.monitoring_cadence==='monthly'?' selected':'')+'>Monthly or slower</option></select></label><p class="workspace-note">A preference can slow monitoring down, never exceed the scans your plan allows.</p><button class="workspace-button secondary" type="submit">Save cadence</button><p class="workspace-message" id="workspace-cadence-message" role="status" hidden></p></form>';
 const addForm='<form class="workspace-form" id="workspace-add-website"><label for="workspace-new-url">Website address<input id="workspace-new-url" name="url" type="text" inputmode="url" autocomplete="url" placeholder="https://example.com" required></label><label for="workspace-new-name">Name (optional)<input id="workspace-new-name" name="name" type="text" maxlength="120" placeholder="Example Co"></label><button class="workspace-button secondary" type="submit">Add website</button><p class="workspace-message" id="workspace-add-message" role="status" hidden></p></form>';
 const content=hero+headline+statGrid+priority+'<div class="workspace-grid workspace-dashboard-grid"><section class="workspace-section"><div class="workspace-section-head"><h2>Your websites</h2><p>'+esc(data.websites.length)+' connected</p></div>'+websites+'</section><aside class="workspace-section"><div class="workspace-section-head"><h2>Recent activity</h2></div><div class="workspace-card">'+activityList(data.activity||[])+'</div><div class="workspace-card" style="margin-top:14px"><h3>Add a website</h3>'+addForm+'</div><div class="workspace-card" style="margin-top:14px"><h3>Monitoring</h3>'+cadenceForm+'</div><div class="workspace-card" style="margin-top:14px"><h3>What this view does</h3><p class="workspace-note">Audits stay in the existing audit tool. The workspace links every recommendation to the tool that owns the correction, so nothing is recreated here.</p><a class="workspace-button plain" data-route href="/app/settings/billing">Billing and plan →</a><a class="workspace-button plain" href="/account/">Account and saved reports →</a></div></aside></div>';
 showApp(content,routeLink('/app/dashboard/','Workspace'));
 $('workspace-add-website')?.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button'),message=$('workspace-add-message');
  button.disabled=true;if(message)message.hidden=true;
  try{
   await api('create-website',{body:{url:$('workspace-new-url').value,name:$('workspace-new-name').value}});
   await renderDashboard();
  }catch(error){if(message){message.hidden=false;message.className='workspace-message error';message.textContent=error.message;}button.disabled=false;}
 });
 $('workspace-cadence-form')?.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button'),message=$('workspace-cadence-message');
  button.disabled=true;if(message)message.hidden=true;
  try{
   await api('cadence',{body:{monitoring_cadence:$('workspace-cadence').value}});
   if(message){message.hidden=false;message.className='workspace-message';message.textContent='Monitoring cadence saved.';}
  }catch(error){if(message){message.hidden=false;message.className='workspace-message error';message.textContent=error.message;}}
  finally{button.disabled=false;}
 });
}

const SEARCH_PROVIDER_LABELS={gsc:'Google Search Console',ga4:'Google Analytics 4'};
async function searchState(id){
 try{return await searchApi('connections',{query:'&website_id='+encodeURIComponent(id)});}
 catch(error){return {error};}
}
function searchRow(row){
 const tone=row.delta<0?'warn':row.delta>0?'good':'';
 const sign=row.delta>0?'+':'';
 return '<tr><td>'+esc(pageText(row.page))+'</td><td>'+esc(row.current)+'</td><td>'+esc(row.previous)+'</td><td><span class="workspace-chip '+tone+'">'+sign+esc(row.delta)+'</span></td></tr>';
}
function searchTable(title,rows,empty){
 return '<div class="workspace-card"><h3>'+esc(title)+'</h3>'+(rows&&rows.length?'<table class="workspace-performance"><thead><tr><th scope="col">Page</th><th scope="col">This window</th><th scope="col">Previous</th><th scope="col">Change</th></tr></thead><tbody>'+rows.map(searchRow).join('')+'</tbody></table>':'<p class="workspace-note">'+esc(empty)+'</p>')+'</div>';
}
function searchTables(provider,perf){
 if(!perf||!perf.metrics)return '';
 const metrics=perf.metrics;
 const parts=[];
 if(provider==='gsc'){
  parts.push(searchTable('Pages with fewer clicks',metrics.clicks?.losing,'No page lost clicks between these two windows.'));
  parts.push(searchTable('Pages with more clicks',metrics.clicks?.gaining,'No page gained clicks between these two windows.'));
  parts.push(searchTable('Pages with fewer impressions',metrics.impressions?.losing,'No page lost impressions between these two windows.'));
 }else{
  parts.push(searchTable('Pages with fewer sessions',metrics.sessions?.losing,'No page lost sessions between these two windows.'));
  parts.push(searchTable('Pages with more sessions',metrics.sessions?.gaining,'No page gained sessions between these two windows.'));
 }
 const w=perf.window||{};
 const range=w.currentStart?'<p class="workspace-note">'+esc(w.currentStart)+' to '+esc(w.currentEnd)+' compared with '+esc(w.previousStart)+' to '+esc(w.previousEnd)+'. Fetched '+esc(dateText(perf.fetchedAt))+' from '+esc(SEARCH_PROVIDER_LABELS[provider]||provider)+'.</p>':'';
 const disclaimer=perf.disclaimer?'<p class="workspace-note">'+esc(perf.disclaimer)+'</p>':'';
 return range+parts.join('')+disclaimer;
}
function searchConnectionCard(state,provider){
 const connection=(state.connections||[]).find(item=>item.provider===provider);
 const latest=(state.latest||{})[provider];
 const label=SEARCH_PROVIDER_LABELS[provider]||provider;
 let body;
 if(!connection||connection.status==='revoked'){
  body='<p class="workspace-note">Connect '+esc(label)+' to see which pages are losing clicks or impressions. Access is read-only.</p><button class="workspace-button secondary" type="button" data-search-connect="'+esc(provider)+'">Connect '+esc(label)+'</button>';
 }else if(connection.status==='needs_reauth'){
  body='<p class="workspace-message error">'+esc(connection.last_error||'This connection needs to be renewed.')+'</p><button class="workspace-button secondary" type="button" data-search-connect="'+esc(provider)+'">Reconnect '+esc(label)+'</button>';
 }else if(!connection.property){
  body='<div data-search-property="'+esc(provider)+'"><p class="workspace-note">Choose the '+esc(label)+' property to read.</p><button class="workspace-button secondary" type="button" data-search-properties="'+esc(provider)+'">Load properties</button></div>';
 }else{
  body='<p class="workspace-note">'+esc(connection.property_name||connection.property)+' · last read '+esc(connection.last_synced_at?dateText(connection.last_synced_at):'not yet')+'. A scheduled refresh reads the current window every day.</p><div class="workspace-website-meta"><button class="workspace-button secondary" type="button" data-search-sync="'+esc(provider)+'">Read latest from Google</button><button class="workspace-button plain" type="button" data-search-disconnect="'+esc(provider)+'">Disconnect</button></div>'+(latest?searchTables(provider,latest):'<p class="workspace-note">Nothing saved yet. Read the latest window to store it here.</p>');
 }
 return '<div class="workspace-card" data-search-card="'+esc(provider)+'"><h3>'+esc(label)+'</h3>'+body+'</div>';
}
function searchSection(state){
 if(!state)return '';
 const heading='<div class="workspace-section-head"><h2>Search performance</h2><p>Refreshed daily from Google</p></div>';
 if(state.error){
  return '<section class="workspace-section">'+heading+'<div class="workspace-card"><p class="workspace-note">'+esc(state.error.message||'Search performance could not load.')+'</p></div></section>';
 }
 if(!state.configured){
  return '<section class="workspace-section">'+heading+'<div class="workspace-card"><p class="workspace-note">Google connections are not configured on this deployment yet. The website owner needs to set '+esc((state.missing||[]).join(', '))+' before Search Console or Analytics can be connected.</p></div></section>';
 }
 const notice=new URLSearchParams(location.search).get('search_error');
 const noticeText=notice?'<p class="workspace-message error">The Google connection was not saved ('+esc(notice)+'). Try again.</p>':'';
 return '<section class="workspace-section">'+heading+noticeText+'<p class="workspace-message" data-search-message role="status" hidden></p><div class="workspace-grid">'+searchConnectionCard(state,'gsc')+searchConnectionCard(state,'ga4')+'</div></section>';
}
function searchMessage(text,tone){
 const el=document.querySelector('[data-search-message]');
 if(!el)return;
 el.hidden=false;el.className='workspace-message'+(tone?' '+tone:'');el.textContent=text;
}
async function selectSearchProperty(id,provider,property){
 await searchApi('select-property',{body:{website_id:id,provider,property}});
 await renderWebsite(id);
}
function wireSearch(id){
 document.querySelectorAll('[data-search-connect]').forEach(button=>button.addEventListener('click',async()=>{
  const provider=button.getAttribute('data-search-connect');
  button.disabled=true;
  try{
   const start=await searchApi('start',{body:{website_id:id,provider}});
   if(!start?.url)throw Error('Google sign-in could not be started.');
   location.assign(start.url);
  }catch(error){searchMessage(error.message,'error');button.disabled=false;}
 }));
 document.querySelectorAll('[data-search-properties]').forEach(button=>button.addEventListener('click',async()=>{
  const provider=button.getAttribute('data-search-properties');
  const host=document.querySelector('[data-search-property="'+provider+'"]');
  button.disabled=true;
  try{
   const data=await searchApi('properties',{query:'&website_id='+encodeURIComponent(id)+'&provider='+encodeURIComponent(provider)});
   const options=(data.properties||[]).map(option=>'<option value="'+esc(option.property)+'">'+esc(option.label||option.property)+'</option>').join('');
   if(!options){searchMessage('Google returned no properties for this account.','error');button.disabled=false;return;}
   if(!host){button.disabled=false;return;}
   host.innerHTML='<p class="workspace-note">Choose the '+esc(SEARCH_PROVIDER_LABELS[provider]||provider)+' property to read.</p><form class="workspace-form"><label for="search-property-'+esc(provider)+'">Property<select id="search-property-'+esc(provider)+'" name="property">'+options+'</select></label><button class="workspace-button secondary" type="submit">Use this property</button></form>';
   host.querySelector('form')?.addEventListener('submit',async event=>{
    event.preventDefault();
    const submit=event.currentTarget.querySelector('button');
    submit.disabled=true;
    try{await selectSearchProperty(id,provider,event.currentTarget.querySelector('select').value);}
    catch(error){searchMessage(error.message,'error');submit.disabled=false;}
   });
  }catch(error){searchMessage(error.message,'error');button.disabled=false;}
 }));
 document.querySelectorAll('[data-search-sync]').forEach(button=>button.addEventListener('click',async()=>{
  const provider=button.getAttribute('data-search-sync');
  button.disabled=true;
  try{await searchApi('sync',{body:{website_id:id,provider}});await renderWebsite(id);}
  catch(error){searchMessage(error.message,'error');button.disabled=false;}
 }));
 document.querySelectorAll('[data-search-disconnect]').forEach(button=>button.addEventListener('click',async()=>{
  const provider=button.getAttribute('data-search-disconnect');
  if(!window.confirm('Disconnect '+SEARCH_PROVIDER_LABELS[provider]+'? The saved readings stay in the workspace; new ones stop until you reconnect.'))return;
  button.disabled=true;
  try{await searchApi('disconnect',{body:{website_id:id,provider}});await renderWebsite(id);}
  catch(error){searchMessage(error.message,'error');button.disabled=false;}
 }));
}

async function renderWebsite(id){
 const [data,search]=await Promise.all([api('website',{query:'&id='+encodeURIComponent(id)}),searchState(id)]);
 const w=data.website;
 const open=data.issues.filter(i=>OPEN_STATUSES.has(i.status));
 const completed=data.issues.filter(i=>COMPLETED_STATUSES.has(i.status));
 const latest=data.audits[0]||null,previous=data.audits[1]||null;
 const delta=latest&&previous&&latest.overall_score!==null&&latest.overall_score!==undefined&&previous.overall_score!==null&&previous.overall_score!==undefined?Math.round(Number(latest.overall_score)-Number(previous.overall_score)):null;
 const deltaText=delta===null?'':'<span class="workspace-chip '+(delta>=0?'good':'warn')+'">'+(delta>=0?'+':'')+delta+' vs previous</span>';
 const hero='<div class="workspace-hero"><div><p class="eyebrow">Website workspace</p><h1>'+esc(w.name)+'</h1>'+(w.url_host&&w.url_host!==w.name?'<p>'+esc(w.url_host)+'</p>':'')+'<div class="workspace-website-meta"><a class="workspace-url" href="'+esc(safeHTTP(w.url))+'" target="_blank" rel="noopener noreferrer">Visit website ↗</a>'+routeLink(historyPath(w.id),'Scan history →','workspace-link-button secondary')+'</div></div><div class="workspace-score"><strong>'+esc(scoreText(latest?.overall_score))+'</strong><span>Latest score</span>'+deltaText+'</div></div>';
 const stats='<div class="workspace-stats">'+statCard(data.stats.open,'Open items')+statCard(data.stats.high,'High priority')+statCard(data.stats.completed,'Completed')+statCard(data.audits.length,'Saved audits')+'</div>';
 const content=hero+stats+searchSection(search)+'<div class="workspace-detail-grid"><div>'+issueBlock('Action Center',open,'No open Action Center items. Re-run an audit to look for new recommendations.')+(completed.length?issueBlock('Completed improvements',completed,''):'')+'<section class="workspace-section"><div class="workspace-section-head"><h2>Saved audits</h2><p>Historical comparison</p></div>'+auditRows(data.audits)+'</section></div><aside><section class="workspace-section"><div class="workspace-section-head"><h2>Recent activity</h2></div><div class="workspace-card">'+activityList((data.activity||[]).map(a=>({...a,website_name:w.name})))+'</div><div class="workspace-card" style="margin-top:14px"><h3>Need another view?</h3><p class="workspace-note">Open the full audit tool for page-level evidence, score breakdowns and the downloadable report.</p><a class="workspace-button secondary" href="/geo-audit/run/">Open audit tool →</a></div></section></aside></div>';
 showApp(content,routeLink('/app/dashboard/','Workspace'));
 wireSearch(id);
}

function evidencePages(issue, manual){
 const pages=Array.isArray(issue.evidence?.affectedPages)?issue.evidence.affectedPages.filter(Boolean):[];
 if(!pages.length&&manual&&issue.page_url)pages.push(issue.page_url);
 return pages;
}
function evidencePagesHTML(issue, manual){
 const pages=evidencePages(issue, manual);
 return pages.length
  ?'<ul class="workspace-evidence">'+pages.slice(0,20).map(page=>'<li><a href="'+esc(safeHTTP(page))+'" target="_blank" rel="noopener noreferrer">'+esc(pageText(page))+'</a></li>').join('')+'</ul>'
  :'<p class="workspace-note">No affected-page list was recorded for this item.</p>';
}

async function renderIssue(id){
 const data=await api('issue',{query:'&id='+encodeURIComponent(id)});
 const issue=data.issue,website=data.website;
 const tool=issue.tool||{label:'GEO Content Checker',href:'/tools/geo-content-checker/'};
 const run=data.verificationRun;
 const runActive=Boolean(run&&['queued','running'].includes(run.status));
 const runStartedAt=run?.started_at||run?.created_at;
 const runAge=runStartedAt?Date.now()-Date.parse(runStartedAt):NaN;
 const runStale=Boolean(runActive&&Number.isFinite(runAge)&&runAge>(run.status==='running'?30:10)*60*1000);
 const transitions=(TRANSITIONS[issue.status]||[]).filter(status=>status!=='resolved'||issue.verification==='verified');
 const canVerify=['completed','needs_rechecking'].includes(issue.status)&&issue.verification!=='verified'&&(!runActive||runStale);
 const verificationCopy=runActive?
   (runStale?'The scan is taking longer than expected. You can retry.':'Verification scan running. This can take a few minutes.'):
   issue.verification==='verified'?'Verified fixed '+dateTimeText(issue.last_verification_at||run?.finished_at)+'. You can now mark this resolved.':
   issue.verification==='failed'||run?.result==='still_present'?'Still detected '+dateTimeText(issue.last_verification_at||run?.finished_at)+'. Review the page and verify again.':
   run?.status==='failed'?'Verification scan could not complete. You can retry.':
   run?.result==='inconclusive'?'The scan could not confirm this item. Review the page and verify again.':
   (['completed','needs_rechecking'].includes(issue.status)?'No verification scan has run yet.':'Complete the item first, then run verification.');
 const verificationTone=issue.verification==='failed'||run?.result==='still_present'?' error':'';
 // Monitoring issues have no linked audit finding to compare against. The user
 // names the page they updated and the server re-crawls it against the evidence
 // saved on the issue.
 const manual=!data.finding;
 const evidenceIntro=manual
  ?'Recorded by recurring monitoring. Confirm the page still matches this evidence before editing.'
  :'Imported from the saved audit. Confirm the page still matches this evidence before editing.';
 const manualForm='<form class="workspace-form" id="issue-verify-form"><label for="issue-verify-url">Updated page URL<input id="issue-verify-url" name="url" type="url" inputmode="url" autocomplete="url" required value="'+esc(issue.page_url||'')+'" placeholder="https://'+esc(website.url_host||'example.com')+'/page"></label><button class="workspace-button secondary" type="submit">Verify fix</button></form>';
 const verifyControl=canVerify?(manual?manualForm:'<button class="workspace-button secondary" id="issue-verify" type="button">'+(runStale?'Retry verification':'Verify fix')+'</button>'):'';
 const verificationBlock='<p class="workspace-message'+verificationTone+'" id="issue-verification" role="status">'+esc(verificationCopy)+'</p>'+verifyControl+(runActive&&!runStale?'<button class="workspace-button secondary" type="button" disabled>Verification running…</button>':'');
 const previousRevision=data.revision;
 const previousRevisionText=previousRevision?'<p class="workspace-note">Last comparison '+esc(dateTimeText(previousRevision.created_at))+' · '+esc(Math.round(Number(previousRevision.similarity||0)*100))+'% similar · '+esc(previousRevision.changed_words||0)+' changed words.</p>':'<p class="workspace-note">Paste the updated page text or its address. The comparison is saved on this item as evidence of the revision.</p>';
 const revisionBlock='<div class="workspace-card" style="margin-top:14px"><h3>Compare a revision</h3>'+previousRevisionText+'<form class="workspace-form" id="issue-revision-form"><label for="issue-revision-text">Updated page text<textarea id="issue-revision-text" name="text" rows="5" placeholder="Paste the revised page copy"></textarea></label><label for="issue-revision-url">Or the updated page URL<input id="issue-revision-url" name="url" type="url" inputmode="url" autocomplete="url" placeholder="https://'+esc(website.url_host||'example.com')+'/page"></label><button class="workspace-button secondary" type="submit">Compare and save</button><p class="workspace-message" id="issue-revision-message" role="status" hidden></p></form></div>';
 const reportLink=data.audit?.source_job_id?'<a class="workspace-link-button secondary" href="/geo-audit/run/?report='+encodeURIComponent(data.audit.source_job_id)+'">Open saved audit →</a>':'';
 const statusForm=transitions.length?'<form class="workspace-form" id="issue-status-form"><label for="issue-status">Update status<select id="issue-status" name="status"><option value="">Choose next status…</option>'+transitions.map(s=>'<option value="'+esc(s)+'">'+esc(statusLabel(s))+'</option>').join('')+'</select></label><button class="workspace-button" type="submit">Save status</button></form>':'<p class="workspace-note">This item has no available status transition.</p>';
 const content='<div class="workspace-detail"><p class="eyebrow">Action Center</p><h1>'+esc(issue.title)+'</h1><div class="workspace-website-meta"><span class="workspace-severity '+esc(issue.severity)+'">'+esc(issue.severity)+'</span><span class="workspace-status '+esc(issue.status)+'">'+esc(statusLabel(issue.status))+'</span><span class="workspace-chip">'+esc(verificationLabel(issue.verification))+'</span></div><div class="workspace-detail-grid" style="margin-top:24px"><div><div class="workspace-detail-block"><h2>Why this matters</h2><p>'+esc(issue.explanation||'Review the evidence below before changing the page.')+'</p></div><div class="workspace-detail-block"><h2>Recommended correction</h2><div class="workspace-card"><p>'+esc(issue.recommended_correction||'Open the linked tool to review the recommendation.')+'</p><div class="workspace-website-meta"><a class="workspace-button" href="'+esc(tool.href)+'" target="_blank" rel="noopener noreferrer">Open '+esc(tool.label)+' →</a>'+reportLink+'</div></div></div><div class="workspace-detail-block"><h2>Evidence</h2><p class="workspace-note">'+esc(evidenceIntro)+'</p>'+evidencePagesHTML(issue,manual)+(issue.evidence?.priority?'<p class="workspace-note">Priority: '+esc(issue.evidence.priority)+'</p>':'')+'</div></div><aside><div class="workspace-card"><h3>Item details</h3><dl class="workspace-kv"><dt>Website</dt><dd><a data-route href="'+esc(websitePath(website.id))+'">'+esc(website.name)+'</a></dd><dt>Affected page</dt><dd>'+esc(pageText(issue.page_url))+'</dd><dt>Discovered</dt><dd>'+esc(dateText(issue.date_discovered))+'</dd><dt>Completed</dt><dd>'+esc(dateText(issue.date_completed))+'</dd><dt>Verification</dt><dd>'+esc(verificationLabel(issue.verification))+'</dd><dt>Last updated</dt><dd>'+esc(dateTimeText(issue.updated_at))+'</dd></dl></div>'+revisionBlock+'<div class="workspace-card" style="margin-top:14px"><h3>Status</h3><p class="workspace-note">Complete the item, then run a verification scan. “Resolved” becomes available only after the scan confirms the issue no longer appears.'+(manual?' Paste the page you updated and we re-crawl it to compare against this item’s saved evidence.':'')+'</p>'+verificationBlock+statusForm+'<p class="workspace-message" id="issue-message" role="status" aria-live="polite" hidden></p></div><div class="workspace-card" style="margin-top:14px"><h3>Keep the work moving</h3><p class="workspace-note">Use the linked tool for the correction, then return here to record the outcome.</p><a class="workspace-button secondary" data-route href="'+esc(websitePath(website.id))+'">Back to website →</a></div></aside></div></div>';
 showApp(content,routeLink('/app/dashboard/','Workspace')+'<span aria-hidden="true">/</span>'+routeLink(websitePath(website.id),esc(website.name))+'<span aria-hidden="true">/</span><span>Action item</span>');
 const form=$('issue-status-form');
 $('issue-verify-form')?.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button'),input=$('issue-verify-url'),message=$('issue-message');
  const url=String(input?.value||'').trim();
  if(!url){if(message){message.hidden=false;message.className='workspace-message error';message.textContent='Paste the page you updated first.';}return;}
  button.disabled=true;
  if(message)message.hidden=true;
  try{
   await api('verify-issue',{body:{id:issue.id,url}});
   await renderIssue(issue.id);
   waitForVerification(issue.id);
  }catch(error){
   if(message){message.hidden=false;message.className='workspace-message error';message.textContent=error.message;}
   button.disabled=false;
  }
 });
 $('issue-revision-form')?.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button'),message=$('issue-revision-message');
  const text=String($('issue-revision-text')?.value||'').trim();
  const url=String($('issue-revision-url')?.value||'').trim();
  if(!text&&!url){if(message){message.hidden=false;message.className='workspace-message error';message.textContent='Paste the revised text or its page address.';}return;}
  button.disabled=true;if(message)message.hidden=true;
  try{
   await api('revision-compare',{body:{id:issue.id,...(text?{text}:{}),...(url?{url}:{})}});
   await renderIssue(issue.id);
   const next=$('issue-revision-message');
   if(next){next.hidden=false;next.className='workspace-message';next.textContent='Revision comparison saved.';}
  }catch(error){if(message){message.hidden=false;message.className='workspace-message error';message.textContent=error.message;}button.disabled=false;}
 });
 $('issue-verify')?.addEventListener('click',async event=>{
  const button=event.currentTarget,message=$('issue-message');
  button.disabled=true;
  if(message)message.hidden=true;
  try{
   await api('verify-issue',{body:{id:issue.id}});
   await renderIssue(issue.id);
   waitForVerification(issue.id);
  }catch(error){
   if(message){message.hidden=false;message.className='workspace-message error';message.textContent=error.message;}
   button.disabled=false;
  }
 });
 form?.addEventListener('submit',async event=>{
  event.preventDefault();
  const select=$('issue-status'),message=$('issue-message'),button=form.querySelector('button');
  if(!select?.value){message.hidden=false;message.className='workspace-message error';message.textContent='Choose a status first.';return;}
  button.disabled=true;message.hidden=true;
  try{
   await api('issue-status',{body:{id:issue.id,status:select.value}});
   await renderIssue(issue.id);
   const next=$('issue-message');
   if(next){next.hidden=false;next.className='workspace-message';next.textContent='Status updated to '+statusLabel(select.value)+'.';}
  }catch(error){
   message.hidden=false;message.className='workspace-message error';message.textContent=error.message;button.disabled=false;
  }
 });
}

async function waitForVerification(id){
 const expected=location.pathname+location.search+location.hash;
 for(let attempt=0;attempt<120;attempt++){
  await new Promise(resolve=>setTimeout(resolve,5000));
  if(location.pathname+location.search+location.hash!==expected)return;
  try{
   const data=await api('issue',{query:'&id='+encodeURIComponent(id)});
   const run=data.verificationRun;
   if(!run||!['queued','running'].includes(run.status)){await renderIssue(id);return;}
  }catch{return;}
 }
 if(location.pathname+location.search+location.hash===expected)await renderIssue(id);
}

async function renderHistory(id){
 const data=await api('history',{query:'&id='+encodeURIComponent(id)});
 const w=data.website,scans=data.scans||[];
 const rows=scans.length?'<div class="workspace-list">'+scans.map(scan=>{
  const comparison=scan.comparison||{};
  const added=Array.isArray(comparison.newly_detected)?comparison.newly_detected.length:0;
  const resolved=Array.isArray(comparison.resolved)?comparison.resolved.length:0;
  return '<div class="workspace-card"><div class="workspace-section-head"><div><strong>'+esc(scan.status==='done'?'Completed scan':scan.status==='failed'?'Failed scan':'Scan '+scan.status)+'</strong><p class="workspace-note">'+esc(dateTimeText(scan.finished_at||scan.started_at||scan.created_at))+' · '+esc(scan.pages_scanned||0)+' pages</p></div><span class="workspace-chip '+(scan.status==='done'?'good':'warn')+'">'+esc(scan.status)+'</span></div>'+(scan.error?'<p class="workspace-message error">'+esc(scan.error)+'</p>':'')+(comparison.scan_id?'<div class="workspace-website-meta"><span class="workspace-chip">'+added+' new</span><span class="workspace-chip '+(resolved?'good':'')+'">'+resolved+' resolved</span><span class="workspace-chip">'+(Array.isArray(comparison.recurring)?comparison.recurring.length:0)+' recurring</span></div>':'<p class="workspace-note">No comparison was recorded for this scan.</p>')+'</div>';
 }).join('')+'</div>':'<div class="workspace-empty"><p>No monitoring scans yet. A completed audit starts the history.</p></div>';
 const content='<div class="workspace-hero"><div><p class="eyebrow">Scan history</p><h1>'+esc(w.name)+'</h1><p>Every monitoring scan, its page count and what changed since the scan before it.</p></div>'+routeLink(websitePath(w.id),'Back to website →','workspace-button secondary')+'</div><section class="workspace-section"><div class="workspace-section-head"><h2>Monitoring history</h2><p>'+scans.length+' scan'+(scans.length===1?'':'s')+'</p></div>'+rows+'</section>';
 showApp(content,routeLink('/app/dashboard/','Workspace')+'<span aria-hidden="true">/</span>'+routeLink(websitePath(w.id),esc(w.name))+'<span aria-hidden="true">/</span><span>History</span>');
}

function money(cents){return Number.isFinite(Number(cents))?'$'+(Number(cents)/100).toFixed(0):'n/a';}

async function renderBilling(){
 const data=await api('billing');
 const plan=data.plan,sub=data.subscription,usage=data.usage||{};
 const planBlock=plan?'<div class="workspace-card"><div class="workspace-section-head"><div><h2>'+esc(plan.name)+'</h2><p class="workspace-note">'+esc(sub?.status||'inactive')+' · renews '+esc(dateText(sub?.paid_through))+'</p></div><div class="workspace-website-score"><strong>'+money(plan.monthly)+'</strong><span>/ month</span></div></div><div class="workspace-website-meta"><span class="workspace-chip">'+esc(data.websites?.used||0)+' / '+esc(data.websites?.limit||0)+' websites</span><span class="workspace-chip">'+esc(usage.used_pages??0)+' / '+esc(plan.monthlyPages||0)+' pages used</span><span class="workspace-chip">'+esc(usage.scans_used??0)+' / '+esc(plan.scansPerMonth||0)+' scans used</span></div></div>':'<div class="workspace-empty"><h3>No active subscription</h3><p>An active plan is required to add websites and run recurring monitoring.</p><a class="workspace-button" href="/pricing">See plans →</a></div>';
 const content='<div class="workspace-hero"><div><p class="eyebrow">Billing</p><h1>Plan and usage</h1><p>Your plan, this period\'s usage and website allowance. Payment details and invoices stay in your account.</p></div><a class="workspace-button secondary" href="/account/">Open account →</a></div>'+planBlock+'<section class="workspace-section"><div class="workspace-section-head"><h2>What the plan includes</h2></div><div class="workspace-card"><p class="workspace-note">Monitoring scans use the same page allowance as audits. A cadence preference can slow scans down, never exceed the scans shown here.</p><a class="workspace-button plain" data-route href="/app/dashboard/">Back to workspace →</a></div></section>';
 showApp(content,routeLink('/app/dashboard/','Workspace')+'<span aria-hidden="true">/</span><span>Billing</span>');
}

async function route(){
 setVisible('workspace-loading',true);setVisible('workspace-gate',false);setVisible('workspace-app',false);
 const hash=location.hash.replace(/^#\/?/,'');
 const [hashKind,hashId]=hash.split('/');
 const parts=location.pathname.replace(/\/+$/,'').split('/').filter(Boolean);
 try{
  if(hashKind==='website'&&hashId)await renderWebsite(hashId);
  else if(hashKind==='issue'&&hashId)await renderIssue(hashId);
  else if(parts[0]==='app'&&parts[1]==='websites'&&parts[2]&&parts[3]==='history')await renderHistory(parts[2]);
  else if(parts[0]==='app'&&parts[1]==='websites'&&parts[2]&&parts[3]==='issues'&&parts[4])await renderIssue(parts[4]);
  else if(parts[0]==='app'&&parts[1]==='websites'&&parts[2]&&parts[3]==='issues')await renderWebsite(parts[2]);
  else if(parts[0]==='app'&&parts[1]==='websites'&&parts[2])await renderWebsite(parts[2]);
  else if(parts[0]==='app'&&parts[1]==='settings'&&parts[2]==='billing')await renderBilling();
  else await renderDashboard();
 }catch(error){showError(error);}
}

$('workspace-signout')?.addEventListener('click',async()=>{
 try{await getClient().auth.signOut({scope:'local'});}finally{location.replace('/login/?signed_out=1');}
});
window.addEventListener('hashchange',route);
window.addEventListener('popstate',route);
document.addEventListener('click',event=>{
 const link=event.target.closest?.('a[data-route]');
 if(!link||event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
 event.preventDefault();
 navigate(link.getAttribute('href'));
});
route();
})();
