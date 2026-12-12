'use strict';

const DAY_MS=24*60*60*1000;
// Scheduling caps keep one cron run bounded. Both are deliberately small: the
// scheduler runs hourly, so a large backlog is drained over several runs.
const MAX_USERS_PER_RUN=200;
const MAX_SCANS_PER_RUN=25;

// Average days between monitoring scans, derived from the plan allowance. A
// Starter plan (2) scans roughly twice a month, Agency (20) about every 1.5 days.
function scanIntervalMs(scansPerMonth){
  const allowance=Number(scansPerMonth)||0;
  return allowance>0?Math.round(30*DAY_MS/allowance):Infinity;
}

// A customer preference can only make scans less frequent, never denser than
// the plan allowance. `auto` leaves the allowance-derived cadence unchanged.
function cadenceIntervalMs(cadence){
  if(cadence==='weekly')return 7*DAY_MS;
  if(cadence==='monthly')return 30*DAY_MS;
  return 0;
}

// Slots this paid period still allows, from the same counters geo_reserve_job
// charges: scans_used after a finished scan, scans_reserved while one is active.
function remainingScanSlots({scansPerMonth,scansUsed,scansReserved}={}){
  const allowance=Math.max(0,Math.floor(Number(scansPerMonth)||0));
  const used=Math.max(0,Number(scansUsed)||0);
  const reserved=Math.max(0,Number(scansReserved)||0);
  return Math.max(0,allowance-used-reserved);
}

function periodDay(date=new Date()){
  return new Date(date).toISOString().slice(0,10);
}

// One scan per website per scheduling day. The unique index on job_lock_key
// turns a duplicate scheduler run into a no-op instead of a second scan.
function scanLockKey(websiteId,day){
  return String(websiteId)+':'+String(day);
}

// Decide which websites are due for a monitoring scan right now.
// - a queued or running scan defers the website
// - the cadence for the plan's scan allowance defers a recently scanned website
// - the remaining paid allowance caps the batch, never-scanned websites first,
//   then the ones scanned longest ago
function dueWebsites({
  websites=[],
  scans=[],
  scansPerMonth=0,
  scansUsed=0,
  scansReserved=0,
  cadence='auto',
  now=new Date(),
  limit=MAX_SCANS_PER_RUN
}={}){
  const interval=Math.max(scanIntervalMs(scansPerMonth),cadenceIntervalMs(cadence));
  const nowMs=new Date(now).getTime();
  const lastScanAt=new Map();
  const active=new Set();
  for(const scan of scans){
    if(!scan||!scan.website_id)continue;
    if(['queued','running'].includes(scan.status))active.add(scan.website_id);
    // Only a completed scan resets the cadence clock. A failed attempt is not a
    // scan the customer received, and letting it defer the next attempt would
    // cost a whole interval for one failure.
    if(scan.status!=='done')continue;
    const at=Date.parse(scan.created_at||'');
    if(!Number.isFinite(at))continue;
    const previous=lastScanAt.get(scan.website_id);
    if(previous===undefined||at>previous)lastScanAt.set(scan.website_id,at);
  }

  const candidates=[];
  const skipped={running:0,cadence:0,allowance:0};
  for(const website of websites){
    if(!website||!website.id)continue;
    if(active.has(website.id)){skipped.running++;continue;}
    const last=lastScanAt.get(website.id);
    if(last!==undefined&&nowMs-last<interval){skipped.cadence++;continue;}
    candidates.push({website,lastScanAt:last===undefined?null:new Date(last).toISOString()});
  }
  candidates.sort((a,b)=>{
    const left=a.lastScanAt||'',right=b.lastScanAt||'';
    if(left===right)return String(a.website.id).localeCompare(String(b.website.id));
    return left<right?-1:1;
  });

  let slots=remainingScanSlots({scansPerMonth,scansUsed,scansReserved});
  const max=Math.max(0,Number(limit)||0);
  const due=[];
  for(const candidate of candidates){
    if(due.length>=max||slots<=0){skipped.allowance++;continue;}
    due.push(candidate);
    slots--;
  }
  return {due,skipped,intervalMs:interval};
}

// Fingerprint diff between the previous scan and the current one.
// newly_detected: present now, absent before. resolved: gone now. recurring: both.
function classifyScan({previous=[],current=[]}={}){
  const before=new Set((previous||[]).map(String).filter(Boolean));
  const after=new Set((current||[]).map(String).filter(Boolean));
  const newlyDetected=[...after].filter(value=>!before.has(value)).sort();
  const resolved=[...before].filter(value=>!after.has(value)).sort();
  const recurring=[...after].filter(value=>before.has(value)).sort();
  return {newlyDetected,resolved,recurring,previousCount:before.size,currentCount:after.size};
}

module.exports={
  DAY_MS,
  MAX_USERS_PER_RUN,
  MAX_SCANS_PER_RUN,
  scanIntervalMs,
  cadenceIntervalMs,
  remainingScanSlots,
  periodDay,
  scanLockKey,
  dueWebsites,
  classifyScan
};
