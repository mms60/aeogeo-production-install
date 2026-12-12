'use strict';
// Scheduled monitoring scheduler (Phase 3).
//
// It never crawls. It finds websites whose plan allowance and cadence allow a
// monitoring scan now, queues one scan row per website per day, and optionally
// dispatches the signed scan to a runner. Allowance enforcement uses the same
// geo_plan_catalog scans_per_month and geo_usage_periods counters that
// geo_reserve_job charges, so the scheduler cannot schedule past a paid limit.
const {db:defaultDb,reply,signature}=require('./lib/db');
const {dueWebsites,periodDay,scanLockKey,MAX_USERS_PER_RUN,MAX_SCANS_PER_RUN}=require('./lib/monitoring');

const STALE_QUEUED_MS=2*60*60*1000;
const STALE_RUNNING_MS=6*60*60*1000;

const RUNNER_PATH='/.netlify/functions/run-scan-background';

function httpsEndpoint(value){
  try{
    const url=new URL(String(value||''));
    return url.protocol==='https:'&&!url.username&&!url.password?url.toString():null;
  }catch{
    return null;
  }
}

// Where queued scans are sent. An explicit MONITOR_SCAN_ENDPOINT still wins, so a
// separate runner can be used. Otherwise dispatch to this deploy's own runner:
// a scheduled invocation has no request origin, and DEPLOY_PRIME_URL keeps a
// branch deploy on its own code instead of the production function.
function scanEndpoint(env){
  const explicit=httpsEndpoint(env.MONITOR_SCAN_ENDPOINT);
  if(explicit)return explicit;
  for(const base of [env.DEPLOY_PRIME_URL,env.URL]){
    const origin=httpsEndpoint(base);
    if(!origin)continue;
    try{
      const url=new URL(origin);
      if(url.pathname!=='/')continue;
      return new URL(RUNNER_PATH,url.origin).toString();
    }catch{}
  }
  return null;
}

async function dispatchScan(scanId,{endpoint,fetchImpl,time,sign,env}){
  const stamp=String(time);
  const signatureValue=sign(scanId,stamp,env);
  const response=await fetchImpl(endpoint,{
    method:'POST',
    headers:{
      'Content-Type':'application/json',
      'x-monitor-time':stamp,
      'x-monitor-signature':signatureValue
    },
    body:JSON.stringify({id:scanId})
  });
  if(response&&response.ok===false)throw new Error('Scan runner rejected the dispatch.');
  return true;
}

function createScheduleMonitorHandler({db=defaultDb,now=()=>new Date(),fetchImpl=fetch,env=process.env,sign=signature}={}){
  return async()=>{
    // Two gates on purpose: the workspace flag is already on in production, and
    // scheduling scans before a runner exists would only queue work that expires.
    if(env.APP_WORKSPACE_ENABLED!=='true'||env.MONITORING_ENABLED!=='true')return reply(200,{ok:true,active:false});
    const nowDate=now(),nowIso=nowDate.toISOString(),day=periodDay(nowDate);
    const endpoint=scanEndpoint(env);

    let subscriptions,catalog;
    try{
      [subscriptions,catalog]=await Promise.all([
        db('geo_subscriptions?status=in.(active,past_due)&paid_through=gt.'+encodeURIComponent(nowIso)+'&select=user_id,plan&order=paid_through.asc&limit='+MAX_USERS_PER_RUN),
        db('geo_plan_catalog?approved=eq.true&select=id,scans_per_month,per_audit')
      ]);
    }catch(error){
      console.error('Monitoring schedule could not read entitlement state',error.message);
      return reply(503,{ok:false,error:'Monitoring schedule unavailable.'});
    }

    const plans=new Map((catalog||[]).map(row=>[row.id,row]));
    // Migration 28 adds monitoring_cadence. An older database simply uses the
    // plan cadence, so a missing column must not stop scheduling.
    const cadences=new Map();
    const userIds=(subscriptions||[]).map(row=>row.user_id).filter(Boolean);
    if(userIds.length){
      try{
        const prefs=await db('notification_prefs?user_id=in.('+userIds.map(encodeURIComponent).join(',')+')&select=user_id,monitoring_cadence');
        for(const pref of prefs||[])if(pref?.user_id)cadences.set(pref.user_id,pref.monitoring_cadence);
      }catch(error){
        console.warn('Monitoring cadence preferences unavailable',error.message);
      }
    }
    const result={ok:true,active:true,users:0,queued:0,dispatched:0,
      skipped:{noPlan:0,running:0,cadence:0,allowance:0,duplicate:0},errors:0};

    for(const subscription of (subscriptions||[]).slice(0,MAX_USERS_PER_RUN)){
      const plan=plans.get(subscription.plan);
      if(!plan||!(Number(plan.scans_per_month)>0)){result.skipped.noPlan++;continue;}
      const remaining=MAX_SCANS_PER_RUN-result.queued;
      if(remaining<=0)break;
      try{
        const [usage]=await db('geo_usage_periods?user_id=eq.'+encodeURIComponent(subscription.user_id)
          +'&period_start=lte.'+encodeURIComponent(nowIso)
          +'&period_end=gt.'+encodeURIComponent(nowIso)
          +'&select=period_start,period_end,scans_used,scans_reserved&order=period_start.desc&limit=1');
        if(!usage){result.skipped.noPlan++;continue;}
        const websites=await db('websites?owner_id=eq.'+encodeURIComponent(subscription.user_id)+'&select=id,url,url_host&order=created_at.asc&limit=50');
        if(!websites?.length)continue;
        result.users++;

        const websiteIds=websites.map(site=>site.id).join(',');
        const periodStart=String(usage.period_start).slice(0,10);

        // A runner that died must not block this website forever: the one-active
        // index is cleared by failing the stale row first.
        const staleQueued=new Date(nowDate.getTime()-STALE_QUEUED_MS).toISOString();
        const staleRunning=new Date(nowDate.getTime()-STALE_RUNNING_MS).toISOString();
        await db('scans?website_id=in.('+websiteIds+')&status=eq.queued&created_at=lt.'+encodeURIComponent(staleQueued),{
          method:'PATCH',body:{status:'failed',error:'The scheduled scan did not start.',finished_at:nowIso}
        });
        await db('scans?website_id=in.('+websiteIds+')&status=eq.running&started_at=lt.'+encodeURIComponent(staleRunning),{
          method:'PATCH',body:{status:'failed',error:'The scheduled scan did not finish.',finished_at:nowIso}
        });

        const scans=await db('scans?website_id=in.('+websiteIds+')&period_start=gte.'+encodeURIComponent(periodStart)+'&select=website_id,status,created_at');
        const {due,skipped}=dueWebsites({
          websites,scans,
          scansPerMonth:plan.scans_per_month,
          scansUsed:usage.scans_used,
          scansReserved:usage.scans_reserved,
          cadence:cadences.get(subscription.user_id)||'auto',
          now:nowDate,limit:remaining
        });
        result.skipped.running+=skipped.running;
        result.skipped.cadence+=skipped.cadence;
        result.skipped.allowance+=skipped.allowance;

        for(const {website} of due){
          const lockKey=scanLockKey(website.id,day);
          let scan;
          try{
            [scan]=await db('scans',{
              method:'POST',headers:{Prefer:'return=representation'},
              body:{website_id:website.id,kind:'monitor',status:'queued',period_start:periodStart,job_lock_key:lockKey}
            });
          }catch(error){
            // Unique job_lock_key: either this website was already scheduled
            // today, or a failed attempt is still holding today's key. Release
            // only the failed row and retry once, so a failure does not block
            // the retry it deserves.
            const [held]=await db('scans?job_lock_key=eq.'+encodeURIComponent(lockKey)+'&select=id,status&limit=1');
            if(held?.status!=='failed'){
              result.skipped.duplicate++;
              continue;
            }
            // The release is the claim on the retry slot. Guarding it by id is
            // not enough: two scheduler runs can both read the failed row, and
            // both would free the key and insert a second queued scan. Only the
            // run whose conditional PATCH matches the still-failed row may
            // insert, so the loser counts a duplicate instead of double-booking
            // the day (or charging a second scan for it).
            const released=await db('scans?id=eq.'+encodeURIComponent(held.id)
              +'&status=eq.failed&job_lock_key=eq.'+encodeURIComponent(lockKey),{
              method:'PATCH',headers:{Prefer:'return=representation'},
              body:{job_lock_key:lockKey+':failed:'+held.id}
            });
            if(!released?.length){
              result.skipped.duplicate++;
              continue;
            }
            try{
              [scan]=await db('scans',{
                method:'POST',headers:{Prefer:'return=representation'},
                body:{website_id:website.id,kind:'monitor',status:'queued',period_start:periodStart,job_lock_key:lockKey}
              });
            }catch(retryError){
              result.skipped.duplicate++;
              continue;
            }
          }
          if(!scan){result.skipped.duplicate++;continue;}
          result.queued++;
          if(endpoint){
            try{
              await dispatchScan(scan.id,{endpoint,fetchImpl,time:nowDate.getTime(),sign,env});
              result.dispatched++;
            }catch(error){
              result.errors++;
              console.error('Monitoring scan dispatch failed',scan.id,error.message);
            }
          }
        }
      }catch(error){
        result.errors++;
        console.error('Monitoring schedule failed for one account',error.message);
      }
    }

    console.log('Monitoring schedule completed',JSON.stringify(result));
    return reply(200,result);
  };
}

exports.handler=createScheduleMonitorHandler();
exports.createScheduleMonitorHandler=createScheduleMonitorHandler;
exports.dispatchScan=dispatchScan;
exports.scanEndpoint=scanEndpoint;
