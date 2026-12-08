'use strict';
// Daily retry of the previous-month monitoring summaries (Phase 3).
//
// For each subscribed account it reads the completed scans in the previous UTC
// month, builds the five answers from scan_comparisons, stores the result in
// monthly_summaries. Production sends one copy through the existing owner-notice
// channel; a test deployment stores the same summary but never posts to the
// production contact form. Sent months stay skipped; failed notices and months
// that had no completed scan yet are rebuilt and retried on the next daily run.
// notification_prefs can stop delivery without losing the summary.
const {db: defaultDb, reply} = require('./lib/db');
const {buildMonthlySummary, monthRange} = require('./lib/monthly-summary');
const {changeSummary} = require('./lib/page-changes');
const {lookupCustomerEmail, postOwnerNotice} = require('./lib/owner-notice');

const WEBSITES_PER_ACCOUNT = 50;
const SCANS_PER_WEBSITE = 200;
const SUMMARY_ROWS_PER_WEBSITE = 1000;
const PRODUCTION_HOSTNAMES = new Set([
  'aeogeosearch.com',
  'www.aeogeosearch.com',
  'aeogeosearch-site.netlify.app'
]);

function clean(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function insideMonth(value, range) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) && time >= Date.parse(range.startIso) && time < Date.parse(range.endExclusiveIso);
}

function originHostname(value) {
  try {
    return new URL(String(value || '')).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

// Netlify does not expose CONTEXT to functions. Use the deploy's runtime origin
// instead: PUBLIC_SITE_URL is the test site's exact origin, while URL can remain
// the production address. Unknown or missing origins keep production delivery.
function isTestDeployment(env = process.env) {
  const hostname = originHostname(env.PUBLIC_SITE_URL) || originHostname(env.URL);
  return Boolean(hostname) && !PRODUCTION_HOSTNAMES.has(hostname);
}

function noticeMessage({website, email, range, scans, summary}) {
  return [
    'AEO GEO Monthly Monitoring Summary',
    '',
    'Website: ' + clean(website.url),
    'Customer account email: ' + clean(email),
    'Period: ' + range.start + ' to ' + range.end,
    'Completed scans: ' + scans.length,
    '',
    ...summary.answers.flatMap(answer => [answer.question, answer.answer, ''])
  ].join('\n').trim();
}

function createMonthlySummariesHandler({
  db = defaultDb,
  now = () => new Date(),
  env = process.env,
  sendNotice = postOwnerNotice,
  customerEmail = lookupCustomerEmail,
  accountLimit = 200
} = {}) {
  return async () => {
    if (env.APP_WORKSPACE_ENABLED !== 'true' || env.MONITORING_ENABLED !== 'true') {
      return reply(200, {ok: true, active: false});
    }

    const range = monthRange(now());
    const nowIso = now().toISOString();
    const result = {
      ok: true,
      active: true,
      period: {start: range.start, end: range.end},
      generated: 0,
      sent: 0,
      skipped: 0,
      failed: 0
    };

    let subscriptions;
    try {
      subscriptions = await db('geo_subscriptions?select=user_id,plan&order=user_id.asc&limit=' + accountLimit);
    } catch (error) {
      console.error('Monthly summaries could not read subscriptions', error.message);
      return reply(503, {ok: false, error: 'Monthly summaries are unavailable.'});
    }

    for (const subscription of (subscriptions || []).slice(0, accountLimit)) {
      if (!subscription?.user_id) continue;
      let websites;
      try {
        websites = await db('websites?owner_id=eq.' + encodeURIComponent(subscription.user_id)
          + '&select=id,url,url_host,name&limit=' + WEBSITES_PER_ACCOUNT);
      } catch (error) {
        result.failed++;
        console.error('Monthly summaries could not read websites', subscription.user_id, error.message);
        continue;
      }

      for (const website of websites || []) {
        try {
          const scans = (await db('scans?website_id=eq.' + encodeURIComponent(website.id)
            + '&status=eq.done&select=id,finished_at&order=finished_at.asc&limit=' + SCANS_PER_WEBSITE))
            .filter(scan => insideMonth(scan.finished_at, range));
          if (!scans.length) {
            result.skipped++;
            continue;
          }

          const [existing] = await db('monthly_summaries?website_id=eq.' + encodeURIComponent(website.id)
            + '&period_start=eq.' + encodeURIComponent(range.start) + '&limit=1');
          if (existing?.state === 'sent') {
            result.skipped++;
            continue;
          }

          const latestScan = scans[scans.length - 1];
          const scanIds = scans.map(scan => scan.id).join(',');
          const comparisons = await db('scan_comparisons?scan_id=in.(' + scanIds
            + ')&select=scan_id,previous_scan_id,newly_detected,resolved,recurring');
          const results = await db('scan_results?scan_id=in.(' + scanIds
            + ')&select=scan_id,fingerprint,payload&limit=' + SUMMARY_ROWS_PER_WEBSITE);
          // Migration 25 may not be applied yet; a summary without decay counts is
          // still worth sending, so a missing table does not fail the month.
          let decay = [];
          try {
            decay = await db('scan_decay?scan_id=eq.' + encodeURIComponent(latestScan.id)
              + '&select=scan_id,url,band,severity&limit=400');
          } catch (error) {
            console.warn('Monthly summary could not read content decay', website.id, error.message);
          }
          // Migration 27 may not be applied yet; the summary still sends without
          // technical health counts rather than failing the month.
          let health = [];
          try {
            health = await db('scan_health?scan_id=eq.' + encodeURIComponent(latestScan.id)
              + '&select=scan_id,url,title_present,description_present,h1_present,canonical_present,noindex,viewport_present,lang_present,jsonld_blocks,jsonld_invalid,schema_types,images,images_missing_alt&limit=400');
          } catch (error) {
            console.warn('Monthly summary could not read technical health', website.id, error.message);
          }
          // Page-change counts are the scan_page_changes activity row the runner
          // already logged. Only the latest scan's own row counts for this month.
          let changes = null;
          try {
            const events = await db('activity?website_id=eq.' + encodeURIComponent(website.id)
              + '&event_type=eq.scan_page_changes&select=payload,created_at&order=created_at.desc&limit=50');
            const event = (events || []).find(entry =>
              String(entry?.payload?.scanId || '') === String(latestScan.id));
            changes = changeSummary({scan: latestScan, event: event || null});
          } catch (error) {
            console.warn('Monthly summary could not read page changes', website.id, error.message);
          }

          const summary = buildMonthlySummary({
            website,
            scans,
            comparisons,
            results,
            decay,
            health,
            changes,
            periodStart: range.start,
            periodEnd: range.end
          });
          const lastComparison = (comparisons || []).find(row => row.scan_id === latestScan.id);

          const body = {
            user_id: subscription.user_id,
            website_id: website.id,
            period_start: range.start,
            period_end: range.end,
            latest_scan_id: latestScan.id,
            previous_scan_id: lastComparison?.previous_scan_id || null,
            scan_count: scans.length,
            answers: summary.answers,
            counts: summary.counts,
            state: 'ready',
            notice_error: null,
            generated_at: nowIso
          };

          let saved;
          if (existing) {
            saved = (await db('monthly_summaries?id=eq.' + encodeURIComponent(existing.id), {
              method: 'PATCH',
              headers: {Prefer: 'return=representation'},
              body
            }))[0];
          } else {
            saved = (await db('monthly_summaries', {
              method: 'POST',
              headers: {Prefer: 'return=representation'},
              body
            }))[0];
          }
          if (!saved?.id) throw new Error('The monthly summary was not stored.');
          result.generated++;

          const [prefs] = await db('notification_prefs?user_id=eq.' + encodeURIComponent(subscription.user_id) + '&limit=1');
          if (prefs?.monthly_summary === false || isTestDeployment(env)) {
            await db('monthly_summaries?id=eq.' + encodeURIComponent(saved.id), {
              method: 'PATCH',
              body: {state: 'skipped'}
            });
            result.skipped++;
            continue;
          }

          try {
            const email = await customerEmail(subscription.user_id, env);
            await sendNotice({
              lastName: 'Monthly Monitoring Summary',
              message: noticeMessage({website, email, range, scans, summary})
            });
            await db('monthly_summaries?id=eq.' + encodeURIComponent(saved.id), {
              method: 'PATCH',
              body: {state: 'sent', sent_at: nowIso, notice_error: null}
            });
            result.sent++;
          } catch (error) {
            result.failed++;
            await db('monthly_summaries?id=eq.' + encodeURIComponent(saved.id), {
              method: 'PATCH',
              body: {state: 'failed', notice_error: String(error.message || 'Owner notice failed.').slice(0, 300)}
            });
            console.error('Monthly summary notice failed', website.id, error.message);
          }
        } catch (error) {
          result.failed++;
          console.error('Monthly summary failed for one website', website.id, error.message);
        }
      }
    }

    console.log('Monthly summaries completed', JSON.stringify(result));
    return reply(200, result);
  };
}

exports.handler = createMonthlySummariesHandler();
exports.createMonthlySummariesHandler = createMonthlySummariesHandler;
exports.isTestDeployment = isTestDeployment;
