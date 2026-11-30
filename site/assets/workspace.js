/* Private website workspace. Authentication and ownership stay server-side. */
(()=>{'use strict';
const API='/.netlify/functions/workspace-api';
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
const scoreText=v=>v===null||v===undefined||v===''?'—':(Number.isFinite(Number(v))?Math.round(Number(v)):'—');
const dateText=v=>{if(!v)return 'Not yet';const d=new Date(v);return Number.isNaN(d.getTime())?'Not recorded':d.toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'});};
const dateTimeText=v=>{if(!v)return 'Not yet';const d=new Date(v);return Number.isNaN(d.getTime())?'Not recorded':d.toLocaleString();};
function safeHTTP(v){try{const u=new URL(v);return u.protocol==='https:'?u.href:'#';}catch{return '#';}}
function pageText(v){if(!v)return 'Website-wide';try{const u=new URL(v);return (u.pathname==='/'?u.hostname:u.pathname)+(u.search||'');}catch{return String(v);}}
function signIn(){const next=location.pathname+location.search+location.hash;location.replace('/login/?next='+encodeURIComponent(next));}
function setVisible(id,visible){const el=$(id);if(el)el.hidden=!visible;}

async function api(action,{query='',body}={}){
 const result=await getClient().auth.getSession();
 if(result.error||!result.data?.session){signIn();throw Object.assign(Error('Please sign in to continue.'),{status:401});}
 const headers={Authorization:'Bearer '+result.data.session.access_token};
 if(body)headers['Content-Type']='application/json';
 const response=await fetch(API+'?action='+encodeURIComponent(action)+query,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,cache:'no-store'});
 let payload;try{payload=await response.json();}catch{throw Error('The workspace response could not be read. Please retry.');}
 if(response.status===401){signIn();throw Object.assign(Error('Your session has ended. Sign in again.'),{status:401});}
 if(!response.ok)throw Object.assign(Error(payload.error||'Workspace request failed.'),{code:payload.code,status:response.status});
 return payload;
}

function showGate(title,copy){
 setVisible('workspace-loading',false);setVisible('workspace-app',false);setVisible('workspace-gate',true);
 $('workspace-gate-title').textContent=title;$('workspace-gate-copy').textContent=copy;
}
function showApp(content,breadcrumbs){
 $('workspace-breadcrumbs').innerHTML=breadcrumbs||'<a href="#/">Workspace</a>';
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
 return '<a class="workspace-issue" href="#/issue/'+esc(issue.id)+'"><span class="workspace-severity '+esc(issue.severity)+'">'+esc(issue.severity)+'</span><span class="workspace-issue-main"><strong>'+esc(issue.title)+'</strong><small>'+esc(pageText(issue.page_url))+'</small></span><span class="workspace-status '+esc(issue.status)+'">'+esc(statusLabel(issue.status))+'</span></a>';
}
function issueBlock(title,items,empty){
 return '<section class="workspace-section"><div class="workspace-section-head"><h2>'+esc(title)+'</h2><p>'+items.length+' item'+(items.length===1?'':'s')+'</p></div>'+(items.length?'<div class="workspace-list">'+items.map(issueRow).join('')+'</div>':'<div class="workspace-empty"><p>'+esc(empty)+'</p></div>')+'</section>';
}
function auditRows(audits){
 if(!audits.length)return '<p class="workspace-note">No saved audits are linked to this website yet.</p>';
 return '<div class="workspace-list">'+audits.map(a=>'<div class="workspace-card"><div class="workspace-section-head"><div><strong>'+esc(a.source==='geo_audit_free'?'Free audit':'Paid audit')+'</strong><p class="workspace-note">'+esc(dateText(a.created_at))+' · '+esc(a.pages_scanned||0)+' pages</p></div><div class="workspace-website-score">'+esc(scoreText(a.overall_score))+'<span class="workspace-note"> / 100</span></div></div>'+(a.source_job_id?'<a class="workspace-link-button secondary" href="/geo-audit/run/?report='+encodeURIComponent(a.source_job_id)+'">Open saved report →</a>':'<p class="workspace-note">This audit was imported without a report link.</p>')+'</div>').join('')+'</div>';
}

async function renderDashboard(){
 const data=await api('dashboard');
 const stats=data.stats||{};
 const hero='<div class="workspace-hero"><div><p class="eyebrow">Website workspace</p><h1>Your AEOGEO workspace</h1><p>Track saved audit health, outstanding Action Center items and completed improvements for each website.</p></div><a class="workspace-button" href="/geo-audit/run/">Run a new audit →</a></div>';
 const statGrid='<div class="workspace-stats">'+statCard(stats.websites||0,'Websites')+statCard(stats.openIssues||0,'Open action items')+statCard(stats.highPriority||0,'High priority')+statCard(stats.completedImprovements||0,'Completed improvements')+'</div>';
 let websites;
 if(!data.websites.length){
  websites='<div class="workspace-empty"><h3>No website workspace yet</h3><p>Run your first GEO audit. Completed audits are imported automatically, and their findings become Action Center items.</p><a class="workspace-button" href="/geo-audit/run/">Open the audit tool →</a></div>';
 }else{
  const freshnessChip=w=>{const f=w.freshness||{};if(f.status==='attention')return '<span class="workspace-chip warn" title="'+esc(f.label||'')+'">'+esc(f.findings)+' content decay '+(Number(f.findings)===1?'finding':'findings')+'</span>';if(f.status==='fresh')return '<span class="workspace-chip good">Content fresh</span>';return '<span class="workspace-chip">Content freshness: not scanned</span>';};
  const changesChip=w=>{const c=w.changes||{};if(c.status==='changed')return '<span class="workspace-chip" title="'+esc(c.label||'')+'">'+esc(c.added)+' added · '+esc(c.updated)+' updated · '+esc(c.removed)+' removed</span>';if(c.status==='unchanged')return '<span class="workspace-chip good">No page changes</span>';return '<span class="workspace-chip">Page changes: not compared</span>';};
  const technicalChip=w=>{const h=w.health||{};if(h.status==='attention')return '<span class="workspace-chip warn" title="'+esc(h.label||'')+'">'+esc(h.issues)+' technical '+(Number(h.issues)===1?'issue':'issues')+'</span>';if(h.status==='clear')return '<span class="workspace-chip good">Technical health clear</span>';return '<span class="workspace-chip">Technical health: not scanned</span>';};
  websites='<div class="workspace-websites">'+data.websites.map(w=>'<a class="workspace-website-card" href="#/website/'+esc(w.id)+'"><div class="workspace-website-head"><div><h2>'+esc(w.name)+'</h2>'+(w.url_host&&w.url_host!==w.name?'<p>'+esc(w.url_host)+'</p>':'')+'</div><div class="workspace-website-score">'+esc(scoreText(w.latestAudit?.overall_score))+'<span class="workspace-note"> / 100</span></div></div><div class="workspace-website-meta"><span class="workspace-chip">'+esc(w.counts.open)+' open</span><span class="workspace-chip '+(w.counts.high?'warn':'')+'">'+esc(w.counts.high)+' high</span><span class="workspace-chip good">'+esc(w.counts.completed)+' completed</span>'+freshnessChip(w)+technicalChip(w)+changesChip(w)+'<span class="workspace-chip">Last audit '+esc(dateText(w.latestAudit?.created_at))+'</span></div></a>').join('')+'</div>';
 }
 const content=hero+statGrid+'<div class="workspace-grid"><section class="workspace-section"><div class="workspace-section-head"><h2>Your websites</h2><p>'+esc(data.websites.length)+' connected</p></div>'+websites+'</section><aside class="workspace-section"><div class="workspace-section-head"><h2>Recent activity</h2></div><div class="workspace-card">'+activityList(data.activity||[])+'</div><div class="workspace-card" style="margin-top:14px"><h3>What this view does</h3><p class="workspace-note">Audits stay in the existing audit tool. The workspace links every recommendation to the tool that owns the correction, so nothing is recreated here.</p><a class="workspace-button plain" href="/account/">Account and saved reports →</a></div></aside></div>';
 showApp(content,'<a href="#/">Workspace</a>');
}

async function renderWebsite(id){
 const data=await api('website',{query:'&id='+encodeURIComponent(id)});
 const w=data.website;
 const open=data.issues.filter(i=>OPEN_STATUSES.has(i.status));
 const completed=data.issues.filter(i=>COMPLETED_STATUSES.has(i.status));
 const latest=data.audits[0]||null,previous=data.audits[1]||null;
 const delta=latest&&previous&&latest.overall_score!==null&&latest.overall_score!==undefined&&previous.overall_score!==null&&previous.overall_score!==undefined?Math.round(Number(latest.overall_score)-Number(previous.overall_score)):null;
 const deltaText=delta===null?'':'<span class="workspace-chip '+(delta>=0?'good':'warn')+'">'+(delta>=0?'+':'')+delta+' vs previous</span>';
 const hero='<div class="workspace-hero"><div><p class="eyebrow">Website workspace</p><h1>'+esc(w.name)+'</h1>'+(w.url_host&&w.url_host!==w.name?'<p>'+esc(w.url_host)+'</p>':'')+'<a class="workspace-url" href="'+esc(safeHTTP(w.url))+'" target="_blank" rel="noopener noreferrer">Visit website ↗</a></div><div class="workspace-score"><strong>'+esc(scoreText(latest?.overall_score))+'</strong><span>Latest score</span>'+deltaText+'</div></div>';
 const stats='<div class="workspace-stats">'+statCard(data.stats.open,'Open items')+statCard(data.stats.high,'High priority')+statCard(data.stats.completed,'Completed')+statCard(data.audits.length,'Saved audits')+'</div>';
 const content=hero+stats+'<div class="workspace-detail-grid"><div>'+issueBlock('Action Center',open,'No open Action Center items. Re-run an audit to look for new recommendations.')+(completed.length?issueBlock('Completed improvements',completed,''):'')+'<section class="workspace-section"><div class="workspace-section-head"><h2>Saved audits</h2><p>Historical comparison</p></div>'+auditRows(data.audits)+'</section></div><aside><section class="workspace-section"><div class="workspace-section-head"><h2>Recent activity</h2></div><div class="workspace-card">'+activityList((data.activity||[]).map(a=>({...a,website_name:w.name})))+'</div><div class="workspace-card" style="margin-top:14px"><h3>Need another view?</h3><p class="workspace-note">Open the full audit tool for page-level evidence, score breakdowns and the downloadable report.</p><a class="workspace-button secondary" href="/geo-audit/run/">Open audit tool →</a></div></section></aside></div>';
 showApp(content,'<a href="#/">Workspace</a>');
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
 const verificationBlock='<p class="workspace-message'+verificationTone+'" id="issue-verification" role="status">'+esc(verificationCopy)+'</p>'+(canVerify?'<button class="workspace-button secondary" id="issue-verify" type="button">'+(runStale?'Retry verification':'Verify fix')+'</button>':'')+(runActive&&!runStale?'<button class="workspace-button secondary" type="button" disabled>Verification running…</button>':'');
 const pages=Array.isArray(issue.evidence?.affectedPages)?issue.evidence.affectedPages:[];
 const reportLink=data.audit?.source_job_id?'<a class="workspace-link-button secondary" href="/geo-audit/run/?report='+encodeURIComponent(data.audit.source_job_id)+'">Open saved audit →</a>':'';
 const statusForm=transitions.length?'<form class="workspace-form" id="issue-status-form"><label for="issue-status">Update status<select id="issue-status" name="status"><option value="">Choose next status…</option>'+transitions.map(s=>'<option value="'+esc(s)+'">'+esc(statusLabel(s))+'</option>').join('')+'</select></label><button class="workspace-button" type="submit">Save status</button></form>':'<p class="workspace-note">This item has no available status transition.</p>';
 const content='<div class="workspace-detail"><p class="eyebrow">Action Center</p><h1>'+esc(issue.title)+'</h1><div class="workspace-website-meta"><span class="workspace-severity '+esc(issue.severity)+'">'+esc(issue.severity)+'</span><span class="workspace-status '+esc(issue.status)+'">'+esc(statusLabel(issue.status))+'</span><span class="workspace-chip">'+esc(verificationLabel(issue.verification))+'</span></div><div class="workspace-detail-grid" style="margin-top:24px"><div><div class="workspace-detail-block"><h2>Why this matters</h2><p>'+esc(issue.explanation||'Review the audit evidence before changing the page.')+'</p></div><div class="workspace-detail-block"><h2>Recommended correction</h2><div class="workspace-card"><p>'+esc(issue.recommended_correction||'Open the linked tool to review the recommendation.')+'</p><div class="workspace-website-meta"><a class="workspace-button" href="'+esc(tool.href)+'" target="_blank" rel="noopener noreferrer">Open '+esc(tool.label)+' →</a>'+reportLink+'</div></div></div><div class="workspace-detail-block"><h2>Evidence</h2><p class="workspace-note">Imported from the saved audit. Confirm the page still matches this evidence before editing.</p>'+(pages.length?'<ul class="workspace-evidence">'+pages.slice(0,20).map(page=>'<li><a href="'+esc(safeHTTP(page))+'" target="_blank" rel="noopener noreferrer">'+esc(pageText(page))+'</a></li>').join('')+'</ul>':'<p class="workspace-note">No page-specific evidence was recorded for this recommendation.</p>')+(issue.evidence?.priority?'<p class="workspace-note">Audit priority: '+esc(issue.evidence.priority)+'</p>':'')+'</div></div><aside><div class="workspace-card"><h3>Item details</h3><dl class="workspace-kv"><dt>Website</dt><dd><a href="#/website/'+esc(website.id)+'">'+esc(website.name)+'</a></dd><dt>Affected page</dt><dd>'+esc(pageText(issue.page_url))+'</dd><dt>Discovered</dt><dd>'+esc(dateText(issue.date_discovered))+'</dd><dt>Completed</dt><dd>'+esc(dateText(issue.date_completed))+'</dd><dt>Verification</dt><dd>'+esc(verificationLabel(issue.verification))+'</dd><dt>Last updated</dt><dd>'+esc(dateTimeText(issue.updated_at))+'</dd></dl></div><div class="workspace-card" style="margin-top:14px"><h3>Status</h3><p class="workspace-note">Complete the item, then run a verification scan. “Resolved” becomes available only after the scan confirms the finding is gone.</p>'+verificationBlock+statusForm+'<p class="workspace-message" id="issue-message" role="status" aria-live="polite" hidden></p></div><div class="workspace-card" style="margin-top:14px"><h3>Keep the work moving</h3><p class="workspace-note">Use the linked tool for the correction, then return here to record the outcome.</p><a class="workspace-button secondary" href="#/website/'+esc(website.id)+'">Back to website →</a></div></aside></div></div>';
 showApp(content,'<a href="#/">Workspace</a><span aria-hidden="true">/</span><a href="#/website/'+esc(website.id)+'">'+esc(website.name)+'</a><span aria-hidden="true">/</span><span>Action item</span>');
 const form=$('issue-status-form');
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
 const expected='#/issue/'+id;
 for(let attempt=0;attempt<120;attempt++){
  await new Promise(resolve=>setTimeout(resolve,5000));
  if(location.hash!==expected)return;
  try{
   const data=await api('issue',{query:'&id='+encodeURIComponent(id)});
   const run=data.verificationRun;
   if(!run||!['queued','running'].includes(run.status)){await renderIssue(id);return;}
  }catch{return;}
 }
 if(location.hash===expected)await renderIssue(id);
}

async function route(){
 setVisible('workspace-loading',true);setVisible('workspace-gate',false);setVisible('workspace-app',false);
 const raw=location.hash.replace(/^#\/?/,'');
 const [kind,id]=raw.split('/');
 try{
  if(kind==='website'&&id)await renderWebsite(id);
  else if(kind==='issue'&&id)await renderIssue(id);
  else await renderDashboard();
 }catch(error){showError(error);}
}

$('workspace-signout')?.addEventListener('click',async()=>{
 try{await getClient().auth.signOut({scope:'local'});}finally{location.replace('/login/?signed_out=1');}
});
window.addEventListener('hashchange',route);
route();
})();
