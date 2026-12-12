'use strict';
// Monitoring scan runner (Phase 3).
//
// schedule-monitor queues one signed scan id per website per day. This function
// claims that scan, reserves it through geo_reserve_job (the same allowance the
// scheduler and paid audits use), crawls with the audit engine, writes one
// scan_results row per fingerprint, records the diff, reopens issues that came
// back, and closes the reservation through geo_finish_job.
//
// It never schedules and never decides an allowance: if the database refuses the
// reservation, the scan fails with the reason the database returned.
const {db:defaultDb,reply,verifySignature:defaultVerifySignature,UUID}=require('./lib/db');
const {crawlSite:defaultCrawl}=require('./lib/audit-engine');
const {analysePage}=require('./lib/content-decay-crawler');
const {decayPayload,issuePlan,completedPatch}=require('./lib/decay-monitor');
const {MAX_PAGE_ROWS,dedupeSnapshots,snapshotFor,changePlan,pageChangePlan,pageChangeReopenPatch}=require('./lib/page-changes');
const {MAX_HEALTH_ROWS,technicalSnapshot,healthPlan,legacyHealthRow,summary:healthSummary}=require('./lib/technical-health');
const {signalPlan,signalKey}=require('./lib/site-signals');
const {verifyFinding,issuePatchForVerification,verificationEventType}=require('./lib/verification');
const {subscriptionBillingMode}=require('./lib/plans');
const {
  PAGE_LIMIT,
  allowanceText,
  claimPatch,
  failedPatch,
  donePatch,
  donePatchBase,
  isMissingColumnError,
  pageLimitFor,
  resultRows,
  comparisonRow,
  reopenPatch,
  reopenTargets,
  reportSummary
}=require('./lib/scan-runner');

function header(event,name){
  return event.headers?.[name.toLowerCase()]||event.headers?.[name]||'';
}

function createScanHandler({
  db=defaultDb,
  verifySignature=defaultVerifySignature,
  crawl=defaultCrawl,
  now=()=>new Date()
}={}){
  async function recordActivity(websiteId,eventType,payload){
    try{
      await db('activity',{method:'POST',body:{website_id:websiteId,actor:'scan',event_type:eventType,payload}});
    }catch(error){
      console.warn('Scan activity not recorded',websiteId,error.message);
    }
  }

  // Content decay runs on the pages this scan already fetched (see the
  // onPageHtml hook below), so it adds no requests and no page allowance. The
  // comparison against the previous scan is what makes it monitoring rather
  // than a one-off report: a problem that is gone completes its issue, and a
  // problem that came back reopens it.
  async function recordDecay(scan,previousScanId,decayPages,at){
    // Nothing to compare when the crawl exposed no page HTML (for example a
    // stubbed crawler); skip the extra queries instead of recording emptiness.
    if(!decayPages.length)return null;
    const {rows}=decayPayload({scanId:scan.id,websiteId:scan.website_id,pages:decayPages,today:now()});
    if(rows.length)await db('scan_decay',{method:'POST',body:rows});

    // Completion is driven by the open decay issues, not the previous scan's
    // rows: an earlier scan may never have crawled an issue's page. The URL is
    // required, not just the fingerprint, so a finding is only resolved when
    // this crawl actually fetched that page.
    const issues=await db('issues?website_id=eq.'+encodeURIComponent(scan.website_id)
      +'&select=id,issue_key,status,page_url,recommended_tool');
    const plan=issuePlan({
      websiteId:scan.website_id,
      rows,
      issues,
      scannedUrls:decayPages.map(page=>page.url),
      nowIso:at
    });

    if(plan.create.length)await db('issues',{method:'POST',body:plan.create});
    if(plan.reopenIds.length)await db('issues?id=in.('+plan.reopenIds.join(',')+')',{method:'PATCH',body:reopenPatch()});
    if(plan.completeIds.length)await db('issues?id=in.('+plan.completeIds.join(',')+')',{method:'PATCH',body:completedPatch(at)});

    const counts={findings:rows.length,created:plan.create.length,completed:plan.completeIds.length,reopened:plan.reopenIds.length,unverified:plan.unverified.length};
    await recordActivity(scan.website_id,'scan_decay',{scanId:scan.id,...counts});
    return counts;
  }

  // Recurring technical health runs on the same fetched HTML: title,
  // description, H1, canonical, noindex, viewport, lang, JSON-LD and image alt
  // coverage. A schema type that disappears between scans opens an issue; a
  // finding that is gone completes it, but only when this crawl fetched the page.
  async function recordTechnicalHealth(scan,previous,healthPages,at){
    if(!healthPages.length)return null;
    // (scan_id, url) is unique and a redirect can deliver one page twice.
    const unique=[...new Map(healthPages.map(row=>[row.url,row])).values()].slice(0,MAX_HEALTH_ROWS);
    const rows=unique.map(row=>({...row,scan_id:scan.id,website_id:scan.website_id}));
    try{
      await db('scan_health',{method:'POST',body:rows});
    }catch(error){
      // Migration 28 adds schema_properties / identity. Without it, store the
      // facts migration 27 knows and keep the scan rather than losing the run.
      if(!/schema_properties|schema_required_missing|identity|column .* does not exist/i.test(String(error.message||'')))throw error;
      await db('scan_health',{method:'POST',body:rows.map(legacyHealthRow)});
    }

    // Migration 27 may not be applied yet; compare without history rather than
    // failing the scan.
    let previousRows=[];
    if(previous?.id){
      try{previousRows=await db('scan_health?scan_id=eq.'+previous.id+'&select=url,schema_types,schema_properties');}
      catch{previousRows=[];}
    }
    const issues=await db('issues?website_id=eq.'+encodeURIComponent(scan.website_id)
      +'&select=id,issue_key,status,page_url,recommended_tool,evidence');
    const plan=healthPlan({
      websiteId:scan.website_id,
      rows,
      previousRows,
      issues,
      nowIso:at
    });

    if(plan.create.length)await db('issues',{method:'POST',body:plan.create});
    if(plan.reopenIds.length)await db('issues?id=in.('+plan.reopenIds.join(',')+')',{method:'PATCH',body:reopenPatch()});
    if(plan.completeIds.length)await db('issues?id=in.('+plan.completeIds.join(',')+')',{method:'PATCH',body:completedPatch(at)});

    const totals=healthSummary(plan.findings);
    const counts={pages:rows.length,findings:totals.findings,pagesAffected:totals.pagesAffected,
      issues:totals.issues,high:totals.high,review:totals.review,
      created:plan.create.length,completed:plan.completeIds.length,
      reopened:plan.reopenIds.length,unverified:plan.unverified.length,byCode:totals.byCode};
    await recordActivity(scan.website_id,'scan_technical_health',{scanId:scan.id,...counts});
    return counts;
  }

  // Page-level change detection: the crawl's own HTML is hashed per page, and
  // the next scan compares hashes. Additions and removals are only reported when
  // the crawl that lacked the page covered the site completely, so a truncated
  // run cannot invent a new page or a deleted one.
  async function recordPageChanges(scan,previous,snapshots,complete,skipped,at){
    // Dedupe before the row limit and the insert: (scan_id, url) is unique and a
    // duplicate from a redirect would reject the whole batch.
    const unique=dedupeSnapshots(snapshots);
    if(!unique.length)return null;
    const rows=unique.slice(0,MAX_PAGE_ROWS).map(page=>({...page,scan_id:scan.id,website_id:scan.website_id}));
    await db('scan_pages',{method:'POST',body:rows});
    let baseline=previous;
    let before=previous?.id
      ?(await db('scan_pages?scan_id=eq.'+previous.id+'&select=url,content_hash,title'))
      :[];
    if(previous?.id&&!before.length){
      // The page-change pass can fail after the crawl was marked complete, and
      // that scan then has no snapshot rows. Comparing against it would call
      // every page new, so walk back over the finished scans and use the newest
      // one that actually recorded pages, keeping its coverage flags with it.
      // Scans that never finished are not candidates at all.
      const candidates=await db('scans?website_id=eq.'+encodeURIComponent(scan.website_id)
        +'&id=neq.'+scan.id+'&status=eq.done&select=id,crawl_complete,skipped_urls&order=created_at.desc&limit=25');
      for(const earlier of candidates||[]){
        const pages=await db('scan_pages?scan_id=eq.'+earlier.id+'&select=url,content_hash,title');
        if(!pages||!pages.length) continue;
        baseline=earlier;
        before=pages;
        break;
      }
    }
    const plan=changePlan({
      current:rows,
      previous:before,
      complete,
      previousComplete:baseline?.crawl_complete===true,
      skipped,
      previousSkipped:baseline?.skipped_urls||[]
    });
    const counts={pages:rows.length,added:plan.added.length,updated:plan.updated.length,removed:plan.removed.length,unchanged:plan.unchanged,complete};

    // A page change is review work for the Action Center. A failure to write an
    // issue must not lose the hashes or the comparison the customer paid for, so
    // this side is recorded separately from the page-change counts.
    let issueCounts=null;
    try{
      const issues=await db('issues?website_id=eq.'+encodeURIComponent(scan.website_id)
        +'&select=id,issue_key,status,page_url,evidence');
      const changeIssues=pageChangePlan({
        websiteId:scan.website_id,
        plan,
        current:rows,
        previous:before,
        issues,
        complete,
        scanId:scan.id,
        previousScanId:baseline?.id||null,
        nowIso:at
      });
      if(changeIssues.create.length)await db('issues',{method:'POST',body:changeIssues.create});
      if(changeIssues.reopenIds.length){
        await db('issues?id=in.('+changeIssues.reopenIds.join(',')+')',{method:'PATCH',body:pageChangeReopenPatch(at)});
      }
      if(changeIssues.completeIds.length){
        await db('issues?id=in.('+changeIssues.completeIds.join(',')+')',{method:'PATCH',body:completedPatch(at)});
      }
      issueCounts={
        created:changeIssues.create.length,
        completed:changeIssues.completeIds.length,
        reopened:changeIssues.reopenIds.length,
        unverified:changeIssues.unverified.length,
        truncated:changeIssues.truncated
      };
    }catch(error){
      console.warn('Scan page-change issue pass failed',scan.id,error.message);
      await recordActivity(scan.website_id,'scan_page_change_issues_failed',{scanId:scan.id,reason:String(error.message||'page_change_issues_error').slice(0,300)});
    }

    await recordActivity(scan.website_id,'scan_page_changes',{scanId:scan.id,...counts,...(issueCounts?{issues:issueCounts}:{})});
    return counts;
  }

  // A scheduled scan is also the next check for audit findings the customer
  // completed. The crawl already fetched the affected pages, so re-running the
  // original metric costs no extra request: a passing metric verifies the fix, a
  // failing one sends the issue back to Needs rechecking.
  async function recheckCompletedIssues(scan,report,at){
    const pending=await db('issues?website_id=eq.'+encodeURIComponent(scan.website_id)
      +'&status=in.(completed,needs_rechecking)&verification=eq.pending'
      +'&finding_id=not.is.null&select=id,finding_id,title,status,verification,page_url,evidence,date_completed');
    if(!pending?.length)return {checked:0,verified:0,stillPresent:0,inconclusive:0};
    const findingIds=[...new Set(pending.map(issue=>issue.finding_id).filter(Boolean))];
    if(!findingIds.length)return {checked:0,verified:0,stillPresent:0,inconclusive:0};
    const findings=await db('findings?website_id=eq.'+encodeURIComponent(scan.website_id)
      +'&id=in.('+findingIds.join(',')+')&select=*');
    const byId=new Map((findings||[]).map(finding=>[finding.id,finding]));
    const counts={checked:0,verified:0,stillPresent:0,inconclusive:0};
    for(const issue of pending){
      const finding=byId.get(issue.finding_id);
      if(!finding)continue;
      const outcome=verifyFinding({report,issue,finding});
      counts.checked++;
      if(outcome.result==='verified')counts.verified++;
      else if(outcome.result==='still_present')counts.stillPresent++;
      else counts.inconclusive++;
      await db('issues?id=eq.'+issue.id+'&website_id=eq.'+encodeURIComponent(scan.website_id),{
        method:'PATCH',body:issuePatchForVerification(outcome.result,issue,at)
      });
      await recordActivity(scan.website_id,verificationEventType(outcome.result),{
        issueId:issue.id,scanId:scan.id,automatic:true,...outcome.detail
      });
    }
    return counts;
  }

  // robots.txt and the crawled page set are hashed by the audit engine. A change
  // between two completed scans opens one review item; the first scan only
  // establishes a baseline. Storing the hashes is best-effort so a database
  // without migration 28 still completes the scan.
  async function recordSiteSignals(scan,website,previous,report,at){
    const current=report?.siteSignals;
    if(!current||(!current.robotsHash&&!current.structureHash))return null;
    let previousSignals={};
    if(previous?.id){
      try{
        const [row]=await db('scans?id=eq.'+encodeURIComponent(previous.id)+'&select=robots_hash,robots_status,structure_hash,sitemap_urls,structure_pages');
        if(row)previousSignals={robotsHash:row.robots_hash,structureHash:row.structure_hash,sitemapUrls:row.sitemap_urls,structurePages:row.structure_pages};
      }catch{}
    }

    const keys=[signalKey(scan.website_id,'robots'),signalKey(scan.website_id,'structure')];
    const issues=await db('issues?website_id=eq.'+encodeURIComponent(scan.website_id)
      +'&issue_key=in.('+keys.join(',')+')&select=id,issue_key,status');
    const plan=signalPlan({
      websiteId:scan.website_id,
      websiteUrl:website.url,
      current,
      previous:previousSignals,
      issues,
      nowIso:at
    });
    if(plan.create.length)await db('issues',{method:'POST',body:plan.create});
    if(plan.reopenIds.length)await db('issues?id=in.('+plan.reopenIds.join(',')+')',{method:'PATCH',body:reopenPatch()});
    try{
      await db('scans?id=eq.'+scan.id,{method:'PATCH',body:{
        robots_hash:current.robotsHash||null,
        structure_hash:current.structureHash||null,
        sitemap_urls:Number(current.sitemapUrls)||0,
        structure_pages:Number(current.structurePages)||0
      }});
    }catch(error){
      console.warn('Scan site signal facts not stored',scan.id,error.message);
    }
    const counts={robotsChanged:plan.changed.includes('robots_changed'),structureChanged:plan.changed.includes('structure_changed'),
      created:plan.create.length,reopened:plan.reopenIds.length};
    await recordActivity(scan.website_id,'scan_site_signals',{scanId:scan.id,...counts});
    return counts;
  }

  async function reopenRecurring(websiteId,scanId,fingerprints,at){
    const list=reopenTargets(fingerprints);
    if(!list.length)return [];
    const findings=await db('findings?website_id=eq.'+encodeURIComponent(websiteId)
      +'&fingerprint=in.('+list.join(',')+')&select=id,fingerprint');
    const findingIds=(findings||[]).map(row=>row.id).filter(Boolean);
    if(!findingIds.length)return [];
    const issues=await db('issues?finding_id=in.('+findingIds.join(',')+')'
      +'&status=in.(completed,resolved)&select=id');
    const issueIds=(issues||[]).map(row=>row.id).filter(Boolean);
    if(!issueIds.length)return [];
    await db('issues?id=in.('+issueIds.join(',')+')',{method:'PATCH',body:reopenPatch()});
    await recordActivity(websiteId,'scan_reopened_issues',{scanId,issueIds,at});
    return issueIds;
  }

  return async event=>{
    let scanId;
    try{
      scanId=JSON.parse(event.body||'{}').id;
    }catch{
      return reply(400,{error:'Invalid scan.'});
    }
    // schedule-monitor signs with the same dedicated HMAC secret as verification.
    if(!UUID.test(scanId||'')||!verifySignature(scanId,header(event,'x-monitor-time'),header(event,'x-monitor-signature'))){
      return reply(401,{error:'Invalid signature'});
    }

    const nowIso=now().toISOString();
    let scan=null,jobId=null,claimed=false;
    try{
      const claimedRows=await db('scans?id=eq.'+scanId+'&status=eq.queued',{
        method:'PATCH',
        headers:{Prefer:'return=representation'},
        body:claimPatch(nowIso)
      });
      // Another runner already claimed it, or the scan was failed as stale.
      if(!claimedRows?.length)return reply(200,{ok:true,skipped:'not_queued'});
      scan=claimedRows[0];
      claimed=true;

      const [website]=await db('websites?id=eq.'+encodeURIComponent(scan.website_id)+'&select=id,url,url_host,owner_id');
      if(!website)throw new Error('The monitored website is unavailable.');

      // geo_reserve_job only honours a subscription whose billing_mode matches the
      // one it is asked to reserve in. The subscription row is the single source of
      // truth, shared with start-audit, so both paths treat a test-mode account alike.
      const [subscription]=await db('geo_subscriptions?user_id=eq.'+encodeURIComponent(website.owner_id)+'&select=billing_mode&limit=1');

      // request_id is unique per user, and the scan id is already a UUID: a
      // retried dispatch returns the original reservation instead of a second one.
      const reserved=await db('rpc/geo_reserve_job',{
        method:'POST',
        body:{
          p_user:website.owner_id,
          p_request:scan.id,
          p_url:website.url,
          p_host:website.url_host,
          p_pages:PAGE_LIMIT,
          p_billing_mode:subscriptionBillingMode(subscription),
          p_scan:true
        }
      });
      if(!reserved?.allowed){
        const reason=reserved?.reason||'scan_limit_reached';
        // The claim time is not the finish time. Record when the refusal was
        // written so a failed scan does not show a zero-length duration.
        const failedIso=now().toISOString();
        await db('scans?id=eq.'+scan.id+'&status=eq.running',{method:'PATCH',body:failedPatch(allowanceText(reason),failedIso)});
        await recordActivity(scan.website_id,'scan_skipped_allowance',{scanId:scan.id,reason});
        console.log('Monitoring scan not allowed',JSON.stringify({scanId:scan.id,reason}));
        return reply(200,{ok:true,status:'allowance',reason});
      }
      jobId=reserved.id;
      const limit=pageLimitFor(reserved.page_limit);

      await db('scans?id=eq.'+scan.id,{method:'PATCH',body:{source_job_id:jobId}});
      const decayPages=[];
      const pageSnapshots=[];
      const healthPages=[];
      const report=await crawl(website.url,{
        pageLimit:limit,
        onPageHtml:(html,url)=>{
          try{decayPages.push(analysePage(html,url));}catch{/* an unreadable page is not a decay finding */}
          try{const snapshot=snapshotFor({html,url});if(snapshot)pageSnapshots.push(snapshot);}catch{/* hashing is best-effort, like decay */}
          try{const health=technicalSnapshot({html,url});if(health)healthPages.push(health);}catch{/* technical health is best-effort too */}
        }
      });
      if(!report||!(Number(report.pageCount)>0))throw new Error('The scan did not analyse any pages.');

      const rows=resultRows(scan.id,report.fixes||[]);
      if(rows.length){
        await db('scan_results',{method:'POST',body:rows});
      }

      const [previous]=await db('scans?website_id=eq.'+encodeURIComponent(scan.website_id)
        +'&id=neq.'+scan.id+'&status=eq.done&select=id,crawl_complete,skipped_urls&order=created_at.desc&limit=1');
      const previousRows=previous
        ?await db('scan_results?scan_id=eq.'+previous.id+'&select=fingerprint,payload')
        :[];
      // Pages this crawl did not fetch cannot prove a finding is gone: absence
      // from the page ceiling, a robots skip or a failed fetch is unknown, not
      // resolved. A page that now answers 404/410 is confirmed gone and may
      // still resolve its findings.
      const fetchedPages=Array.isArray(report.pages)
        ?new Set([
          ...report.pages.map(page=>page?.url).filter(Boolean),
          ...(Array.isArray(report.skipped)?report.skipped:[])
            .filter(entry=>/HTTP (404|410)\b/.test(String(entry?.reason||'')))
            .map(entry=>entry.url).filter(Boolean)
        ])
        :null;
      const comparison=comparisonRow({
        scanId:scan.id,
        previousScanId:previous?.id||null,
        previous:previousRows.map(row=>row.fingerprint),
        current:rows.map(row=>row.fingerprint),
        previousRows,
        scannedUrls:fetchedPages
      });
      await db('scan_comparisons',{method:'POST',body:comparison});

      const reopened=await reopenRecurring(scan.website_id,scan.id,comparison.recurring,nowIso);
      // Decay is a separate signal set from the audit findings above, and a
      // failure here must not lose a scan the customer already paid a page for.
      let decay=null;
      try{
        decay=await recordDecay(scan,previous?.id||null,decayPages,nowIso);
      }catch(error){
        console.warn('Scan decay pass failed',scan.id,error.message);
        await recordActivity(scan.website_id,'scan_decay_failed',{scanId:scan.id,reason:String(error.message||'decay_error').slice(0,300)});
      }
      let health=null;
      try{
        health=await recordTechnicalHealth(scan,previous,healthPages,nowIso);
      }catch(error){
        console.warn('Scan technical health pass failed',scan.id,error.message);
        await recordActivity(scan.website_id,'scan_technical_health_failed',{scanId:scan.id,reason:String(error.message||'technical_health_error').slice(0,300)});
      }
      let pageChanges=null;
      try{
        const skippedUrls=(Array.isArray(report.skipped)?report.skipped:[])
          .map(entry=>entry?.url).filter(Boolean);
        pageChanges=await recordPageChanges(scan,previous,pageSnapshots,report.truncated!==true,skippedUrls,nowIso);
      }catch(error){
        console.warn('Scan page-change pass failed',scan.id,error.message);
        await recordActivity(scan.website_id,'scan_page_changes_failed',{scanId:scan.id,reason:String(error.message||'page_changes_error').slice(0,300)});
      }
      let siteSignals=null;
      try{
        siteSignals=await recordSiteSignals(scan,website,previous,report,nowIso);
      }catch(error){
        console.warn('Scan site-signal pass failed',scan.id,error.message);
        await recordActivity(scan.website_id,'scan_site_signals_failed',{scanId:scan.id,reason:String(error.message||'site_signals_error').slice(0,300)});
      }
      let rechecks=null;
      try{
        rechecks=await recheckCompletedIssues(scan,report,nowIso);
      }catch(error){
        console.warn('Scan automatic recheck failed',scan.id,error.message);
        await recordActivity(scan.website_id,'scan_recheck_failed',{scanId:scan.id,reason:String(error.message||'recheck_error').slice(0,300)});
      }

      // Complete before charging: a completion the database refuses must never
      // bill the customer. If completion fails, jobId stays set so the handler
      // below releases the page and scan reservation; nothing has been charged.
      // The scan's finish time is taken when the work is done. nowIso is the
      // claim time at the top of the handler, so reusing it made every completed
      // scan finish the instant it started and left the scans row with a zero
      // duration.
      const finishedIso=now().toISOString();
      const completion=donePatch(report,finishedIso);
      try{
        await db('scans?id=eq.'+scan.id+'&status=eq.running',{method:'PATCH',body:completion});
      }catch(error){
        // Migration 26 supplies crawl_complete/skipped_urls; without it the database
        // rejects the whole PATCH. Retry with the columns every schema has so the
        // completion is not lost to a missing migration. The crawl-coverage evidence
        // is simply absent for this scan. Only an unknown-column response may take
        // this path: an outage or permission failure must surface, because retrying
        // would quietly drop coverage instead of reporting that nothing completed.
        if(!isMissingColumnError(error))throw error;
        console.warn('Scan completion retried without crawl coverage columns',scan.id,error.message);
        await db('scans?id=eq.'+scan.id+'&status=eq.running',{method:'PATCH',body:donePatchBase(completion)});
      }
      // Charge only once the scan is done. A refused charge is reverted to failed
      // on a best-effort basis, and the throw keeps jobId set so the handler below
      // releases the reservation. Two windows are not atomic and are not
      // reconciled automatically: a crash between the completion PATCH and this
      // call leaves a done scan uncharged, and a failed revert leaves the same
      // state. Repairing those needs either one database function that does both
      // in a single transaction or a scheduled sweep of done scans whose
      // reservation never charged; neither exists yet.
      try{
        await db('rpc/geo_finish_job',{
          method:'POST',
          body:{p_job:jobId,p_report:reportSummary(report,rows.length),p_error:null}
        });
      }catch(error){
        try{
          // A refused charge reverts the completed scan at the time the revert is
          // written, which is later than both the claim and the completion.
          const revertedIso=now().toISOString();
          await db('scans?id=eq.'+scan.id+'&status=eq.done',{method:'PATCH',body:failedPatch('The monitoring scan could not complete.',revertedIso)});
        }catch(revertError){
          console.error('Monitoring scan completion revert failed',scanId,revertError.message);
        }
        throw error;
      }
      jobId=null;
      await recordActivity(scan.website_id,'scan_completed',{
        scanId:scan.id,
        pages:report.pageCount,
        newlyDetected:comparison.newly_detected.length,
        resolved:comparison.resolved.length,
        recurring:comparison.recurring.length,
        reopened:reopened.length
      });

      console.log('Monitoring scan completed',JSON.stringify({scanId:scan.id,pages:report.pageCount,newlyDetected:comparison.newly_detected.length,resolved:comparison.resolved.length,reopened:reopened.length}));
      return reply(200,{
        ok:true,
        status:'done',
        pages:report.pageCount,
        newlyDetected:comparison.newly_detected.length,
        resolved:comparison.resolved.length,
        recurring:comparison.recurring.length,
        reopened:reopened.length,
        decay,
        health,
        pageChanges,
        siteSignals,
        rechecks
      });
    }catch(error){
      console.error('Monitoring scan failed',scanId,error.message);
      // A failed scan finishes when the failure is recorded, not when the scan
      // was claimed. Reusing nowIso gave every failed scan a zero duration.
      const failedIso=now().toISOString();
      if(claimed&&scan){
        try{
          await db('scans?id=eq.'+scan.id+'&status=in.(queued,running)',{
            method:'PATCH',
            body:failedPatch('The monitoring scan could not complete.',failedIso)
          });
          await recordActivity(scan.website_id,'scan_failed',{scanId:scan.id,reason:'scan_error'});
        }catch(cleanupError){
          console.error('Monitoring scan cleanup failed',scanId,cleanupError.message);
        }
      }
      // Release the page and scan reservation so a failed crawl does not consume
      // the customer's allowance.
      if(jobId){
        try{
          await db('rpc/geo_finish_job',{
            method:'POST',
            body:{p_job:jobId,p_report:{pageCount:0},p_error:'Monitoring scan failed: '+String(error.message||'unknown error').slice(0,300)}
          });
        }catch(finishError){
          console.error('Monitoring scan reservation release failed',scanId,finishError.message);
        }
      }
      return reply(200,{ok:true,status:'failed'});
    }
  };
}


exports.handler=createScanHandler();
exports.createScanHandler=createScanHandler;
