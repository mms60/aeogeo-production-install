'use strict';
const crypto=require('node:crypto');

const PASS_THRESHOLD=70;
const INCONCLUSIVE='inconclusive';

function normalizePageUrl(value){
  try{
    const u=new URL(String(value));
    u.hash='';
    return u.href.replace(/\/$/,'');
  }catch{
    return String(value||'').replace(/\/$/,'');
  }
}

// Must match the fingerprint expression in database/19-platform-workspace.sql:
// md5(coalesce(fix id, fix title, 'recommendation') || '|' || coalesce(page,'') || '|' || coalesce(pillar,''))
function fingerprintForFix(fix={}){
  const affected=Array.isArray(fix.affected)?fix.affected:[];
  const page=affected[0]||'';
  const value=String(fix.id||fix.title||'recommendation')+'|'+String(page)+'|'+String(fix.pillar||'');
  return crypto.createHash('md5').update(value).digest('hex');
}

function affectedPages(issue={},finding={}){
  const findingPages=Array.isArray(finding.affected_pages)?finding.affected_pages.filter(Boolean):[];
  if(findingPages.length)return [...new Set(findingPages)];
  const evidencePages=Array.isArray(issue.evidence?.affectedPages)?issue.evidence.affectedPages.filter(Boolean):[];
  if(evidencePages.length)return [...new Set(evidencePages)];
  const page=issue.page_url||finding.page_url;
  return page?[page]:[];
}

// A verification target for an issue with no linked finding: the customer pastes
// the page they updated. It must be a readable http(s) URL on the same host as
// the website the issue belongs to, so a recheck can never be pointed at another
// site or at a credentialed URL.
function sameSitePageUrl(websiteUrl, input){
  let target, site;
  try{ target = new URL(String(input || '').trim()); }catch{ return null; }
  try{ site = new URL(String(websiteUrl || '')); }catch{ return null; }
  if(!['http:','https:'].includes(target.protocol)) return null;
  if(target.username || target.password) return null;
  const host = value => String(value || '').toLowerCase().replace(/^www\./, '');
  if(!host(target.host) || host(target.host) !== host(site.host)) return null;
  target.hash = '';
  return target.href;
}

function verifyFinding({report,issue={},finding={}}={}){
  const pages=Array.isArray(report?.pages)?report.pages:[];
  const targets=affectedPages(issue,finding);
  if(!targets.length){
    return {result:INCONCLUSIVE,detail:{reason:'no_affected_pages'}};
  }

  const reportPages=new Map(pages.map(page=>[normalizePageUrl(page.url),page]));
  const missing=targets.filter(url=>!reportPages.has(normalizePageUrl(url)));

  const checkName=String(finding.title||issue.title||'');
  const checked=[],failing=[],unavailable=[];
  for(const target of targets){
    const page=reportPages.get(normalizePageUrl(target));
    if(!page){unavailable.push({page:target,reason:'page_not_scanned'});continue;}
    const metric=Array.isArray(page.metrics)?page.metrics.find(item=>item.name===checkName):null;
    if(!metric){unavailable.push({page:target,reason:'check_not_found'});continue;}
    if(metric.score===null||metric.score===undefined){unavailable.push({page:target,reason:'check_unavailable',check:metric.name});continue;}
    checked.push({page:target,check:metric.name,score:metric.score});
    if(metric.score<PASS_THRESHOLD)failing.push({page:target,check:metric.name,score:metric.score});
  }

  if(failing.length){
    return {result:'still_present',detail:{reason:'check_still_failing',threshold:PASS_THRESHOLD,failing,checked:checked.length}};
  }
  if(missing.length){
    return {result:INCONCLUSIVE,detail:{reason:'page_not_scanned',pages:missing.slice(0,20),checked:checked.length}};
  }
  if(unavailable.length){
    return {result:INCONCLUSIVE,detail:{reason:'check_unavailable',threshold:PASS_THRESHOLD,unavailable:unavailable.slice(0,20),checked:checked.length}};
  }
  if(!checked.length){
    return {result:INCONCLUSIVE,detail:{reason:'check_not_found',check:checkName}};
  }
  return {result:'verified',detail:{reason:'all_checks_passing',threshold:PASS_THRESHOLD,checked:checked.length}};
}

function issuePatchForVerification(result,issue={},finishedAt=new Date().toISOString()){
  if(result==='verified'){
    return {
      verification:'verified',
      last_verification_at:finishedAt,
      status:'completed',
      ...(issue.date_completed?{}:{date_completed:finishedAt})
    };
  }
  if(result==='still_present'){
    return {
      verification:'failed',
      last_verification_at:finishedAt,
      status:'needs_rechecking',
      date_completed:null
    };
  }
  return {verification:'pending',last_verification_at:finishedAt};
}

function verificationEventType(result){
  if(result==='verified')return 'verification.verified';
  if(result==='still_present')return 'verification.still_present';
  if(result===INCONCLUSIVE)return 'verification.inconclusive';
  return 'verification.failed';
}

module.exports={
  PASS_THRESHOLD,
  normalizePageUrl,
  fingerprintForFix,
  affectedPages,
  sameSitePageUrl,
  verifyFinding,
  issuePatchForVerification,
  verificationEventType
};
