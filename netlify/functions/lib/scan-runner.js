'use strict';
// Pure helpers for the monitoring scan runner. The runner itself only does I/O:
// claim a queued scan, reserve through geo_reserve_job, crawl, then hand the
// results to these functions so the diff and reopen rules stay testable.
const {fingerprintForFix}=require('./verification');
const {classifyScan}=require('./monitoring');

// A monitoring scan crawls the same ceiling as a paid audit. geo_reserve_job
// further caps this at the plan's per_audit and remaining monthly pages.
const PAGE_LIMIT=25;
// A single scan should never write an unbounded result set.
const MAX_RESULTS=400;
const MAX_REOPEN=200;
const MAX_SKIPPED_URLS=500;

// Reasons geo_reserve_job already returns. The runner never invents an
// allowance decision; it only explains the one the database made.
const REASON_TEXT={
  scan_limit_reached:'The plan’s monitoring scans are used up for this period.',
  scan_not_in_plan:'This plan does not include monitoring scans.',
  page_limit_reached:'The plan’s monthly page allowance is too low for another monitoring scan.',
  domain_limit_reached:'The plan’s website limit has been reached.',
  plan_not_ready:'The plan is not available for reservation yet.',
  billing_hold:'Billing needs attention before another scan can run.',
  subscription_required:'An active subscription is required for monitoring.'
};

function allowanceText(reason){
  return REASON_TEXT[reason]||'The scan allowance did not permit this run.';
}

function claimPatch(nowIso){
  return {status:'running',started_at:nowIso};
}

function failedPatch(message,nowIso){
  return {
    status:'failed',
    error:String(message||'The scan could not complete.').slice(0,500),
    finished_at:nowIso
  };
}

function donePatch(report,nowIso){
  const pages=Math.max(0,Math.floor(Number(report?.pageCount)||0));
  // Completeness means the crawl did not stop early (page limit, seen-limit or
  // deadline). A robots/oversized/HTTP skip does not make a crawl incomplete:
  // those URLs are known and recorded in skipped_urls, so the next scan must
  // not call them removed just because a skip counted as partial coverage.
  const skippedUrls=[...new Set((Array.isArray(report?.skipped)?report.skipped:[])
    .map(entry=>entry&&entry.url).filter(Boolean))].slice(0,MAX_SKIPPED_URLS);
  return {
    status:'done',
    pages_scanned:pages,
    crawl_complete:report?.truncated!==true,
    skipped_urls:skippedUrls,
    finished_at:nowIso
  };
}

// Migration 26 adds crawl_complete and skipped_urls to scans. A database that has
// not applied it rejects a completion PATCH that names them, which would fail the
// scan before it can be charged. This is the same completion
// without the coverage columns: the next crawl then treats this scan's coverage as
// unknown, which can only suppress added/removed reporting, never invent it.
function donePatchBase(patch){
  const {crawl_complete,skipped_urls,...base}=patch;
  return base;
}

// A completion PATCH that names crawl_complete/skipped_urls fails on a database
// that predates migration 26. Only that shape may fall back to donePatchBase:
// PostgREST answers PGRST204 (unknown column) or Postgres 42703
// (undefined_column), usually with "Could not find the 'x' column …". Any other
// failure — an outage, a permission error, a bad request — must surface instead
// of silently dropping the coverage columns.
function isMissingColumnError(error){
  if(!error)return false;
  if(Number(error.upstreamStatus)>=500)return false;
  const code=String(error.upstreamCode||'');
  if(code==='PGRST204'||code==='42703')return true;
  const body=error.upstreamBody&&typeof error.upstreamBody==='object'?error.upstreamBody:{};
  const message=String(body.message||error.upstreamMessage||error.message||'');
  return /could not find the '[^']+' column/i.test(message)
    || /column\s+"?[\w.]+"?[^.]{0,60}does not exist/i.test(message)
    || /undefined column/i.test(message);
}

// The reserved page count can be lower than the crawl ceiling when the plan's
// remaining monthly pages are nearly exhausted.
function pageLimitFor(value){
  return Math.max(1,Math.min(PAGE_LIMIT,Math.floor(Number(value)||PAGE_LIMIT)));
}

function severityFor(priority){
  const value=String(priority||'').toLowerCase();
  return ['critical','high','medium','low'].includes(value)?value:'medium';
}

// One row per fingerprint, matching the md5 expression used by
// workspace_import_completed_jobs, so a monitoring scan can be compared with
// the findings an audit already produced.
function resultRows(scanId,fixes=[]){
  const seen=new Set();
  const rows=[];
  for(const fix of (Array.isArray(fixes)?fixes:[])){
    if(!fix)continue;
    const affected=(Array.isArray(fix.affected)?fix.affected:[]).filter(Boolean);
    const fingerprint=fingerprintForFix({...fix,affected});
    if(seen.has(fingerprint))continue;
    seen.add(fingerprint);
    rows.push({
      scan_id:scanId,
      fingerprint,
      present:true,
      payload:{
        title:String(fix.title||fix.name||'Monitoring finding').slice(0,300),
        severity:severityFor(fix.priority||fix.severity),
        pillar:fix.pillar||null,
        page:affected[0]||null,
        affectedPages:affected.slice(0,50),
        recommendation:String(fix.fix||'').slice(0,2000)
      }
    });
    if(rows.length>=MAX_RESULTS)break;
  }
  return rows;
}

// The pages a finding was raised on, from the payload the scan stored.
function findingPages(row){
  const payload=row?.payload&&typeof row.payload==='object'?row.payload:{};
  const pages=[payload.page,...(Array.isArray(payload.affectedPages)?payload.affectedPages:[])];
  return [...new Set(pages.map(url=>String(url||'')).filter(Boolean))];
}

// A finding may only count as resolved when this crawl actually fetched every
// page it was raised on. A page the crawl never reached (the page ceiling, a
// robots skip, a failed fetch) leaves the finding unknown, not fixed; a finding
// with no recorded page cannot prove coverage either. Pages that now answer
// 404/410 are confirmed gone and are passed in as fetched by the caller.
function unverifiedFingerprints(previousRows=[],scannedUrls=null){
  if(!(scannedUrls instanceof Set)) return null;
  const unknown=new Set();
  for(const row of Array.isArray(previousRows)?previousRows:[]){
    const fingerprint=String(row?.fingerprint||'');
    if(!fingerprint)continue;
    const pages=findingPages(row);
    if(!pages.length||pages.some(url=>!scannedUrls.has(url)))unknown.add(fingerprint);
  }
  return unknown;
}

// scan_comparisons has one row per scan; the arrays are what the workspace will
// render as "new", "resolved" and "still present".
function comparisonRow({scanId,previousScanId=null,previous=[],current=[],previousRows=[],scannedUrls=null}){
  const comparison=classifyScan({previous,current});
  const unverified=unverifiedFingerprints(previousRows,scannedUrls);
  return {
    scan_id:scanId,
    previous_scan_id:previousScanId||null,
    newly_detected:comparison.newlyDetected,
    resolved:unverified?comparison.resolved.filter(fingerprint=>!unverified.has(fingerprint)):comparison.resolved,
    recurring:comparison.recurring
  };
}

// Recurring means present in the previous scan and still present now. If the
// linked issue was already closed, the monitoring pass reopens it instead of
// silently leaving a resolved item on a still-broken page.
function reopenPatch(){
  return {status:'reopened',verification:'failed',date_completed:null};
}

function reopenTargets(fingerprints=[]){
  return [...new Set((fingerprints||[]).map(String).filter(Boolean))].slice(0,MAX_REOPEN);
}

// geo_finish_job stores this report and charges pageCount pages, which is why it
// must be a number the reservation can cover.
function reportSummary(report,findings=0){
  return {
    version:1,
    target:report?.target||null,
    score:Number(report?.score)||0,
    pageCount:Math.max(0,Math.floor(Number(report?.pageCount)||0)),
    findings:Math.max(0,Math.floor(Number(findings)||0)),
    scannedAt:new Date().toISOString(),
    source:'monitoring scan'
  };
}

module.exports={
  PAGE_LIMIT,
  MAX_RESULTS,
  MAX_REOPEN,
  MAX_SKIPPED_URLS,
  allowanceText,
  claimPatch,
  failedPatch,
  donePatch,
  donePatchBase,
  isMissingColumnError,
  pageLimitFor,
  severityFor,
  resultRows,
  comparisonRow,
  reopenPatch,
  reopenTargets,
  reportSummary
};
