'use strict';
const {db:defaultDb,reply,verifySignature:defaultVerifySignature,UUID}=require('./lib/db');
const {crawlSite:defaultCrawlSite}=require('./lib/audit-engine');
const {verifyFinding,issuePatchForVerification,verificationEventType}=require('./lib/verification');
const {verifyManualIssue}=require('./lib/manual-verification');

function header(event,name){
  return event.headers?.[name.toLowerCase()]||event.headers?.[name]||'';
}

async function recordActivity(db,run,issue,result,detail){
  try{
    await db('activity',{
      method:'POST',
      headers:{Prefer:'return=representation'},
      body:{
        website_id:run.website_id,
        actor:'scan',
        event_type:verificationEventType(result),
        payload:{
          issueId:issue.id,
          runId:run.id,
          ...(detail?.checked!==undefined?{checkedPages:detail.checked}:{}),
          ...(Array.isArray(detail?.failing)?{failingPages:detail.failing.length}:{}),
          ...(detail?.reason?{reason:detail.reason}:{})
        }
      }
    });
  }catch(error){
    console.warn('Verification activity not recorded',run.id,error.message);
  }
}

function createVerificationHandler({
  db=defaultDb,
  verifySignature=defaultVerifySignature,
  crawlSite=defaultCrawlSite,
  now=()=>new Date()
}={}){
  return async event=>{
    let runId;
    try{
      runId=JSON.parse(event.body||'{}').id;
    }catch{
      return reply(400,{error:'Invalid verification run.'});
    }
    if(!UUID.test(runId||'')||!verifySignature(runId,header(event,'x-verification-time'),header(event,'x-verification-signature'))){
      return reply(401,{error:'Invalid signature'});
    }

    let run=null;
    try{
      const claimed=await db('verification_runs?id=eq.'+runId+'&status=eq.queued',{
        method:'PATCH',
        headers:{Prefer:'return=representation'},
        body:{status:'running',started_at:now().toISOString()}
      });
      if(!claimed?.length)return reply(200,{ok:true});
      run=claimed[0];

      const [issue]=await db('issues?id=eq.'+run.issue_id+'&website_id=eq.'+run.website_id+'&select=*');
      if(!issue)throw new Error('The linked issue is unavailable.');
      const [website]=await db('websites?id=eq.'+run.website_id+'&select=id,url,url_host');
      if(!website)throw new Error('The website is unavailable.');

      let outcome;
      if(issue.finding_id){
        const [finding]=await db('findings?id=eq.'+issue.finding_id+'&website_id=eq.'+website.id+'&select=*');
        if(!finding)throw new Error('The linked finding is unavailable.');
        const report=await crawlSite(website.url,{pageLimit:25});
        outcome=verifyFinding({report,issue,finding});
      }else{
        // Monitoring issue: re-crawl the page the customer pasted and compare it
        // with the evidence that opened the issue. An unreachable page is an
        // inconclusive recheck, not a worker failure.
        const target=String(run.detail?.pageUrl||'');
        if(!target)throw new Error('The updated page URL is missing from this verification run.');
        const captured={html:'',url:target};
        try{
          await crawlSite(target,{pageLimit:1,onPageHtml:(html,url)=>{captured.html=html;captured.url=url;}});
          outcome=verifyManualIssue({issue,html:captured.html,pageUrl:captured.url,today:now()});
        }catch(error){
          console.warn('Manual verification could not crawl the page',run.id,error.message);
          outcome={result:'inconclusive',detail:{reason:'page_not_reachable',page:target}};
        }
      }
      const finishedAt=now().toISOString();

      await db('verification_runs?id=eq.'+run.id+'&status=eq.running',{
        method:'PATCH',
        body:{status:'completed',result:outcome.result,detail:outcome.detail,finished_at:finishedAt}
      });
      await db('issues?id=eq.'+issue.id+'&website_id=eq.'+run.website_id+'&status=in.(completed,needs_rechecking)',{
        method:'PATCH',
        headers:{Prefer:'return=representation'},
        body:issuePatchForVerification(outcome.result,issue,finishedAt)
      });
      await recordActivity(db,run,issue,outcome.result,outcome.detail);
      console.log('Verification completed',JSON.stringify({runId:run.id,result:outcome.result,checked:outcome.detail?.checked||0}));
    }catch(error){
      console.error('Verification failed',runId,error.message);
      if(run){
        const finishedAt=now().toISOString();
        try{
          await db('verification_runs?id=eq.'+run.id+'&status=eq.running',{
            method:'PATCH',
            body:{status:'failed',error:'The verification scan could not complete.',finished_at:finishedAt}
          });
          await db('issues?id=eq.'+run.issue_id+'&website_id=eq.'+run.website_id+'&status=in.(completed,needs_rechecking)',{
            method:'PATCH',
            body:{verification:'pending'}
          });
          await recordActivity(db,run,{id:run.issue_id},'failed',{reason:'scan_error'});
        }catch(cleanupError){
          console.error('Verification cleanup failed',runId,cleanupError.message);
        }
      }
    }
    return reply(200,{ok:true});
  };
}

exports.handler=createVerificationHandler();
exports.createVerificationHandler=createVerificationHandler;
