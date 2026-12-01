'use strict';
// Site-level monitoring signals that come from the crawl already performed.
//
// robots.txt and the set of crawled page URLs are hashed, never stored as page
// copy. A hash that changes between two completed scans opens one review item.
// The first scan only records a baseline; it never reports a change.
const crypto=require('node:crypto');

const SEVERITY='medium';
const REOPENABLE=new Set(['completed','resolved']);

function signalKey(websiteId,kind){
  return crypto.createHash('md5').update('site_signal|'+String(kind)+'|'+String(websiteId)).digest('hex');
}

function signalFinding({kind,signals}){
  if(kind==='robots'){
    return {
      kind,
      code:'robots_changed',
      title:'robots.txt changed',
      explanation:'robots.txt is different from the previous scan. Confirm the current rules still allow the crawlers and pages you rely on.',
      recommendation:'Review robots.txt, keep intended sitemap declarations, and re-run a scan to confirm the rules.',
      tool:'robots_generator'
    };
  }
  return {
    kind,
    code:'structure_changed',
    title:'Site structure changed',
    explanation:'The set of crawled pages differs from the previous scan ('+Number(signals.structurePages||0)+' pages now, '+Number(signals.sitemapUrls||0)+' sitemap URLs). Confirm the change was intended.',
    recommendation:'Review the added, removed or redirected pages, then update internal links and the sitemap.',
    tool:'technical_health'
  };
}

function issueRow({websiteId,websiteUrl,item,nowIso}){
  return {
    website_id:websiteId,
    issue_key:signalKey(websiteId,item.kind),
    title:item.title,
    page_url:websiteUrl,
    severity:SEVERITY,
    explanation:item.explanation,
    recommended_correction:item.recommendation,
    recommended_tool:item.tool,
    evidence:{code:item.code,kind:item.kind},
    status:'new',
    verification:'unverified',
    date_discovered:nowIso
  };
}

// current/previous are scans.siteSignals-shaped: {robotsHash,structureHash,...}.
// Only a hash that exists on both sides can be called changed.
function signalPlan({websiteId,websiteUrl,current={},previous={},issues=[],nowIso}={}){
  const create=[];
  const reopenIds=[];
  const changed=[];
  const keys=[signalKey(websiteId,'robots'),signalKey(websiteId,'structure')];
  const byKey=new Map((Array.isArray(issues)?issues:[])
    .filter(issue=>issue?.issue_key&&keys.includes(issue.issue_key))
    .map(issue=>[issue.issue_key,issue]));

  for(const kind of ['robots','structure']){
    const field=kind==='robots'?'robotsHash':'structureHash';
    const before=previous?.[field];
    const after=current?.[field];
    if(!before||!after||before===after)continue;
    const item=signalFinding({kind,signals:current});
    const key=signalKey(websiteId,kind);
    const existing=byKey.get(key);
    changed.push(item.code);
    if(!existing){create.push(issueRow({websiteId,websiteUrl,item,nowIso}));continue;}
    if(REOPENABLE.has(existing.status))reopenIds.push(existing.id);
  }
  return {create,reopenIds:[...new Set(reopenIds)],changed};
}

module.exports={SEVERITY,signalKey,signalFinding,issueRow,signalPlan};
