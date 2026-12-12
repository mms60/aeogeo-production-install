'use strict';
// Phase 4.1 isolation check (test project only).
//
// Every read below is an API call made with a real user's own bearer token, so
// each status is evidence about the running functions, not about this script.
//
// Fixtures and cleanup
// --------------------
// The script writes two fixture rows of its own (a `geo_jobs` report and its
// `scans` row) and calls `create-checkout` once as the non-owner account.
// create-checkout writes the caller's `geo_checkout_sessions` attempt row
// before Stripe, and a row left behind (especially one whose `livemode`
// differs from the current key) turns the next owner checkout into
// 409 CHECKOUT_CLAIM_CHECKOUT. So, exactly like
// artifacts/seed-test-subscription.cjs:
//
//   * every run starts by clearing `geo_checkout_sessions` for both test
//     identities, before anything else, and stops instead of deleting a row
//     whose `lock_until` has not expired (an in-flight checkout);
//   * every run ends in a `finally` block that deletes its job/scan fixtures
//     and clears the checkout attempt rows again, so an aborted run (missing
//     website, failed insert, failing assertion) leaves nothing behind;
//   * both steps verify that no row remains and report it in the output.
//
// The owner `workspace-api?action=dashboard` call also has a write side
// effect: `geo_workspace_sync` inserts a `websites` row for every `geo_jobs`
// hostname (19-platform-workspace.sql), so the fixture job creates
// `example.com` for the owner. The run records the owner's website ids first
// and deletes the ones this run added, which is why the check is scoped to the
// fixture host.
//
// Usage:
//   node artifacts/phase4-1-isolation.cjs
//   node artifacts/phase4-1-isolation.cjs --cleanup-only
//     Clears checkout fixtures and any leftover fixture-host websites rows for
//     both test identities: no fixture insert, no API call. A run that is killed
//     before its finally block can strand the `example.com` row that
//     geo_workspace_sync created, so the next cleanup-only run removes it. The
//     sweep is scoped by owner and host: no other website row can be deleted.
//
// Environment: .env.test.local (TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// TEST_SUPABASE_ANON_KEY, TEST_ORIGIN, TEST_OWNER_EMAIL/PASSWORD,
// OTHER_USER_EMAIL/PASSWORD). No key or token is ever printed.

const fs = require('fs');
const crypto = require('crypto');

const env = {};
for (const line of fs.readFileSync(__dirname + '/../.env.test.local', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const SB = env.TEST_SUPABASE_URL.replace(/\/$/, '');
const ANON = env.TEST_SUPABASE_ANON_KEY;
const SR = env.SUPABASE_SERVICE_ROLE_KEY;
const ORIGIN = env.TEST_ORIGIN.replace(/\/$/, '');

const CLEANUP_ONLY = process.argv.includes('--cleanup-only');
const FIXTURE_TARGET = 'https://example.com/';
const FIXTURE_HOST = 'example.com';

const out = [];
const log = (label, value) => { out.push(label + ': ' + value); };

async function signIn(email, password) {
  const r = await fetch(SB + '/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const j = await r.json();
  return { status: r.status, token: j.access_token, id: j.user?.id, email: j.user?.email };
}

const srHeaders = { apikey: SR, Authorization: 'Bearer ' + SR, 'Content-Type': 'application/json' };
async function sr(path, opts = {}) {
  const r = await fetch(SB + '/rest/v1/' + path, { ...opts, headers: { ...srHeaders, ...(opts.headers || {}) } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function api(fn, action, { token, method = 'GET', body, id } = {}) {
  const qs = action ? '?action=' + action + (id ? '&id=' + encodeURIComponent(id) : '') : '';
  const r = await fetch(ORIGIN + '/.netlify/functions/' + fn + qs, {
    method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = null;
  try { j = await r.json(); } catch { j = null; }
  return { status: r.status, body: j };
}

// geo_checkout_sessions is keyed by user and holds the in-flight attempt, the
// lock and the livemode the attempt was started in. A stale row is what turns
// the next create-checkout into 409 CHECKOUT_CLAIM_CHECKOUT, so it is cleared
// for both test identities before and after the run. `strict` is used before
// the run (a locked or unreadable table stops it); the post-run call reports
// the problem and fails the exit code instead, so a real failure is not masked.
async function clearCheckoutFixtures(userIds, { strict = true } = {}) {
  const ids = userIds.filter(Boolean);
  if (!ids.length) { log('checkout fixtures', 'skipped: no user id'); return; }
  const filter = 'user_id=in.(' + ids.map(encodeURIComponent).join(',') + ')';
  const rows = await sr('geo_checkout_sessions?' + filter + '&select=user_id,livemode,state,customer_id,lock_until,updated_at');
  if (rows.status >= 300) {
    const message = 'read failed HTTP ' + rows.status + ' ' + JSON.stringify(rows.body).slice(0, 160);
    if (strict) throw new Error('checkout fixtures: ' + message);
    log('checkout fixtures', message);
    process.exitCode = 1;
    return;
  }
  if (!rows.body.length) { log('checkout fixtures', 'none'); return; }

  const locked = rows.body.filter(row => row.lock_until && Date.parse(row.lock_until) > Date.now());
  if (locked.length) {
    const message = 'a checkout attempt still holds the lock (lock_until ' + locked[0].lock_until +
      '); refusing to delete an in-flight row. Wait for it to expire, then rerun with --cleanup-only.';
    if (strict) throw new Error('checkout fixtures: ' + message);
    log('checkout fixtures', 'left in place: ' + message);
    process.exitCode = 1;
    return;
  }

  const summary = rows.body.map(row => row.user_id.slice(0, 8) + '/livemode=' + row.livemode +
    '/state=' + row.state + '/customer=' + (row.customer_id || '-')).join(', ');
  log('checkout fixtures found', summary);
  const del = await sr('geo_checkout_sessions?' + filter, { method: 'DELETE' });
  if (del.status >= 300) {
    const message = 'delete failed HTTP ' + del.status + ' ' + JSON.stringify(del.body).slice(0, 160);
    if (strict) throw new Error('checkout fixtures: ' + message);
    log('checkout fixtures', message);
    process.exitCode = 1;
    return;
  }
  const left = await sr('geo_checkout_sessions?' + filter + '&select=user_id');
  if (left.status >= 300 || !Array.isArray(left.body) || left.body.length) {
    const message = (Array.isArray(left.body) ? left.body.length : 'unknown number of') + ' row(s) still present after the delete';
    if (strict) throw new Error('checkout fixtures: ' + message);
    log('checkout fixtures', message);
    process.exitCode = 1;
    return;
  }
  log('checkout fixtures', 'deleted ' + rows.body.length + ' row(s); none remain');
}

// Deletes this run's own job/scan rows and verifies they are gone. Idempotent,
// so it is safe from the finally block after a partial insert or an abort.
async function removeFixtures(jobId, scanId) {
  const parts = [];
  if (jobId) {
    const d = await sr('geo_jobs?id=eq.' + jobId, { method: 'DELETE' });
    parts.push('report=' + d.status);
  }
  if (scanId) {
    const d = await sr('scans?id=eq.' + scanId, { method: 'DELETE' });
    parts.push('scan=' + d.status);
  }
  const leftJobs = jobId ? await sr('geo_jobs?select=id&id=eq.' + jobId) : { body: [] };
  const leftScans = scanId ? await sr('scans?select=id&id=eq.' + scanId) : { body: [] };
  const leftJobsCount = Array.isArray(leftJobs.body) ? leftJobs.body.length : 1;
  const leftScansCount = Array.isArray(leftScans.body) ? leftScans.body.length : 1;
  parts.push('remaining jobs=' + leftJobsCount + ' scans=' + leftScansCount);
  if (leftJobsCount || leftScansCount) process.exitCode = 1;
  log('cleanup', parts.join(' '));
}

async function ownerWebsiteIds(ownerId) {
  const rows = await sr('websites?select=id&owner_id=eq.' + ownerId);
  if (!Array.isArray(rows.body)) throw new Error('owner website list failed HTTP ' + rows.status);
  return rows.body.map(row => row.id);
}

// The fixture run's dashboard read makes geo_workspace_sync insert a websites
// row for the fixture host. Only ids that appeared during this run and belong
// to the fixture host are removed; anything else is reported and left alone.
async function removeSyncedWebsite(ownerId, beforeIds) {
  const rows = await sr('websites?select=id,url,url_host&owner_id=eq.' + ownerId);
  if (!Array.isArray(rows.body)) {
    log('fixture website', 'list failed HTTP ' + rows.status + '; not verified');
    process.exitCode = 1;
    return;
  }
  const created = rows.body.filter(row => !beforeIds.includes(row.id));
  const ours = created.filter(row => row.url_host === FIXTURE_HOST);
  for (const row of created) {
    if (!ours.includes(row)) log('fixture website', 'left in place (not the fixture host): ' + row.url_host);
  }
  if (!ours.length) { log('fixture website', 'none created'); return; }
  const filter = 'id=in.(' + ours.map(row => row.id).join(',') + ')&owner_id=eq.' + ownerId;
  const del = await sr('websites?' + filter, { method: 'DELETE' });
  if (del.status >= 300) {
    log('fixture website', 'delete failed HTTP ' + del.status + ' ' + JSON.stringify(del.body).slice(0, 160));
    process.exitCode = 1;
    return;
  }
  const left = await sr('websites?select=id&' + filter);
  if (!Array.isArray(left.body) || left.body.length) {
    log('fixture website', (Array.isArray(left.body) ? left.body.length : 'unknown number of') + ' row(s) still present after the delete');
    process.exitCode = 1;
    return;
  }
  log('fixture website', 'deleted ' + ours.length + ' row(s) (' + ours.map(row => row.url_host).join(',') + '); none remain');
}

// A killed run (closed terminal, SIGKILL, aborted process) never reaches the
// finally block, so the `example.com` websites row the dashboard sync created
// can stay behind. --cleanup-only sweeps every such row for both test
// identities, scoped by owner and host, and verifies none remain.
async function removeLeftoverFixtureWebsites(userIds) {
  const ids = userIds.filter(Boolean);
  if (!ids.length) { log('leftover fixture websites', 'skipped: no user id'); return; }
  const filter = 'owner_id=in.(' + ids.map(encodeURIComponent).join(',') + ')&url_host=eq.' + encodeURIComponent(FIXTURE_HOST);
  const rows = await sr('websites?select=id,url,url_host,owner_id&' + filter);
  if (!Array.isArray(rows.body)) {
    log('leftover fixture websites', 'read failed HTTP ' + rows.status + '; not verified');
    process.exitCode = 1;
    return;
  }
  if (!rows.body.length) { log('leftover fixture websites', 'none'); return; }
  log('leftover fixture websites found', rows.body.map(row => row.owner_id.slice(0, 8) + '/' + row.url_host).join(', '));

  const del = await sr('websites?' + filter, { method: 'DELETE' });
  if (del.status >= 300) {
    log('leftover fixture websites', 'delete failed HTTP ' + del.status + ' ' + JSON.stringify(del.body).slice(0, 160));
    process.exitCode = 1;
    return;
  }
  const left = await sr('websites?select=id&' + filter);
  if (!Array.isArray(left.body) || left.body.length) {
    log('leftover fixture websites', (Array.isArray(left.body) ? left.body.length : 'unknown number of') + ' row(s) still present after the delete');
    process.exitCode = 1;
    return;
  }
  log('leftover fixture websites', 'deleted ' + rows.body.length + ' row(s); none remain');
}

(async () => {
  const owner = await signIn(env.TEST_OWNER_EMAIL, env.TEST_OWNER_PASSWORD);
  const other = await signIn(env.OTHER_USER_EMAIL, env.OTHER_USER_PASSWORD);
  log('owner sign-in', owner.status + ' user=' + owner.id);
  log('other sign-in', other.status + ' user=' + other.id);
  if (!owner.id || !other.id) throw new Error('both test identities must sign in before anything is written');

  await clearCheckoutFixtures([owner.id, other.id]);
  const websitesBefore = await ownerWebsiteIds(owner.id);
  if (CLEANUP_ONLY) {
    await removeLeftoverFixtureWebsites([owner.id, other.id]);
    log('cleanup only', 'no fixture was inserted and no API call was made');
    console.log(out.join('\n'));
    return;
  }

  let jobId = null;
  let scanId = null;
  try {
    const sites = await sr('websites?select=id,name,url,owner_id');
    const site = sites.body.find(w => w.owner_id === owner.id);
    log('owner website rows (service role)', JSON.stringify(sites.body));
    if (!site) throw new Error('owner website missing');

    jobId = crypto.randomUUID();
    scanId = crypto.randomUUID();
    const now = new Date().toISOString();
    const job = await sr('geo_jobs', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        id: jobId, user_id: owner.id, request_id: crypto.randomUUID(),
        target_url: FIXTURE_TARGET, hostname: FIXTURE_HOST,
        status: 'completed', credit_source: 'subscription', reserved_pages: 1,
        page_count: 1, period_start: now, started_at: now, finished_at: now,
        report: { fixture: 'phase-4.1-isolation', score: 42, target_url: 'https://example.com/', pages: 1 }
      })
    });
    const scan = await sr('scans', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        id: scanId, website_id: site.id, kind: 'monitor', status: 'done',
        period_start: '2026-11-01', job_lock_key: 'phase41-' + scanId,
        source_job_id: jobId, pages_scanned: 1, started_at: now, finished_at: now
      })
    });
    log('fixture report insert', job.status + ' id=' + jobId);
    log('fixture scan insert', scan.status + ' id=' + scanId);
    if (job.status >= 300 || scan.status >= 300) {
      throw new Error('FIXTURE ERROR ' + JSON.stringify(job.body) + ' ' + JSON.stringify(scan.body));
    }

    // Owner reads
    const od = await api('workspace-api', 'dashboard', { token: owner.token });
    log('owner dashboard', od.status + ' websites=' + (od.body?.websites?.length) + ' stats=' + JSON.stringify(od.body?.stats));
    log('owner dashboard site', JSON.stringify(od.body?.websites?.map(w => ({ id: w.id, name: w.name, freshness: w.freshness, health: w.health }))));

    const ow = await api('workspace-api', 'website', { token: owner.token, id: site.id });
    log('owner website read', ow.status + ' audits=' + (ow.body?.audits?.length) + ' issues=' + (ow.body?.issues?.length));

    const or = await api('product-api', 'report', { token: owner.token, id: jobId });
    log('owner report read', or.status + ' target=' + or.body?.target_url + ' fixture=' + or.body?.report?.fixture);

    // Other user reads
    const td = await api('workspace-api', 'dashboard', { token: other.token });
    log('other dashboard', td.status + ' websites=' + (td.body?.websites?.length) + ' activity=' + (td.body?.activity?.length) + ' stats=' + JSON.stringify(td.body?.stats));

    const tw = await api('workspace-api', 'website', { token: other.token, id: site.id });
    log('other reads owner website', tw.status + ' code=' + (tw.body?.code || tw.body?.error));

    const tr = await api('product-api', 'report', { token: other.token, id: jobId });
    log('other reads owner report', tr.status + ' error=' + (tr.body?.error || JSON.stringify(tr.body).slice(0, 80)));

    // Direct table access with each user's own token proves the grants, not just app scoping.
    for (const [who, tok] of [['owner', owner.token], ['other', other.token]]) {
      const r = await fetch(SB + '/rest/v1/scans?select=id&id=eq.' + scanId, { headers: { apikey: ANON, Authorization: 'Bearer ' + tok } });
      log(who + ' direct scan read', r.status + ' ' + (await r.text()).slice(0, 70));
      const g = await fetch(SB + '/rest/v1/geo_jobs?select=id&id=eq.' + jobId, { headers: { apikey: ANON, Authorization: 'Bearer ' + tok } });
      log(who + ' direct report read', g.status + ' ' + (await g.text()).slice(0, 70));
    }

    // Checkout attempts
    for (const body of [{ plan: 'starter', period: 'month' }, { plan: 'starter' }, { plan: 'starter', period: 'month', targetUrl: 'https://example.com/' }]) {
      const c = await api('create-checkout', null, { token: other.token, method: 'POST', body });
      log('other create-checkout ' + JSON.stringify(body), c.status + ' ' + JSON.stringify(c.body).slice(0, 160));
      if (c.status !== 400) break;
    }
    const signedOut = await api('workspace-api', 'dashboard', {});
    log('signed-out dashboard', signedOut.status + ' code=' + (signedOut.body?.code || signedOut.body?.error));
  } finally {
    // Runs on success, on an aborted insert and on a thrown assertion, so a
    // failed run never leaves fixtures (or a checkout claim) behind.
    await removeFixtures(jobId, scanId);
    await removeSyncedWebsite(owner.id, websitesBefore);
    await clearCheckoutFixtures([owner.id, other.id], { strict: false });
    console.log(out.join('\n'));
  }
})().catch(e => {
  console.log('FAILED', e.message);
  process.exitCode = 1;
});
