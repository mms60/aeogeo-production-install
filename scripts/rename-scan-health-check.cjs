#!/usr/bin/env node
'use strict';

/*
 * §4.7 literal table-rename check — gated, dry-run by default.
 *
 * Renames public.scan_health out of the way, proves the authenticated dashboard
 * still answers 200 and renders "Technical health: not scanned" instead of
 * failing, then always renames it back and proves the restore.
 *
 * Why this is worth doing: the dashboard reads technical health through
 * `optionalRows()` (netlify/functions/workspace-api.js), which swallows a
 * missing relation and falls back to `technicalHealth()`, i.e. status
 * `unknown`. The chip for that state is "Technical health: not scanned"
 * (site/assets/workspace.js, technicalChip). A rename is the only honest way
 * to prove the fallback, because no migration removes the table.
 *
 * SAFETY
 *   - Default mode is a dry run: prints the plan, runs read-only probes, and
 *     never issues DDL.
 *   - Applying needs BOTH `--confirm` AND a pre-check file written by
 *     `--write-precheck` that still validates (same project, same site, table
 *     present, probe absent, a real baseline chip, dashboard 200, fresh).
 *   - The rename is restored in a `finally` block and in SIGINT/SIGTERM/SIGHUP
 *     handlers; the restore is then verified (row count, columns, dashboard,
 *     chip back to the captured baseline).
 *   - The project ref `ftwohoenimegsmtliqgz` (production) is refused outright,
 *     as is any site host that is not a `-test.netlify.app` deploy.
 *
 * WHAT IT ASSERTS
 *   The dashboard API's `health.status` for the fixture website, plus the chip
 *   text derived from it with the same rule the browser uses. The rendered DOM
 *   is still a UI check: this script does not run a browser.
 *
 * REQUIRED
 *   SUPABASE_URL                  Test project URL (the ref is read from it).
 *   SUPABASE_SERVICE_ROLE_KEY     Read-only PostgREST probes and row counts.
 *   SUPABASE_ACCESS_TOKEN         Supabase Management API token; used ONLY for
 *                                 the two ALTER TABLE statements and shape reads.
 *   WORKSPACE_USER_TOKEN          An owner's Supabase access token (the
 *                                 dashboard authenticates with
 *                                 `Authorization: Bearer <token>`).
 *
 * OPTIONAL
 *   PUBLIC_SITE_URL               Defaults to https://aeogeosearch-test.netlify.app
 *   --site <url>                  Overrides it; must still be a -test deploy.
 *   --env-file <path>             Load KEY=VALUE lines first (e.g. .env.test.local).
 *
 * USAGE
 *   node scripts/rename-scan-health-check.cjs                      # dry run
 *   node scripts/rename-scan-health-check.cjs --write-precheck /tmp/pre.json
 *   node scripts/rename-scan-health-check.cjs --precheck /tmp/pre.json --confirm
 *   node scripts/rename-scan-health-check.cjs --self-test          # no network
 *
 * EXIT CODES
 *   0  dry run passed / apply passed and the table is restored
 *   1  an assertion failed; the table was restored
 *   2  refused or could not run; nothing was renamed
 *   3  the rename could not be verified as restored — act immediately
 */

const fs = require('node:fs');
const assert = require('node:assert/strict');

const TABLE = 'scan_health';
const PROBE = 'scan_health_rename_probe';
const PRODUCTION_PROJECT_REF = 'ftwohoenimegsmtliqgz';
const DEFAULT_SITE = 'https://aeogeosearch-test.netlify.app';
const TEST_HOST = /-test\.netlify\.app$/;
const DASHBOARD_PATH = '/.netlify/functions/workspace-api?action=dashboard';
const PRECHECK_MAX_AGE_MS = 30 * 60 * 1000;
const CACHE_WAIT_MS = 20000;
const POLL_MS = 500;
const MANAGED_SQL = 'https://api.supabase.com/v1/projects/';
const NOT_SCANNED_CHIP = 'Technical health: not scanned';

const EXIT = { OK: 0, FAILED: 1, BLOCKED: 2, UNRESTORED: 3 };

const usage = (log = console.log) => {
  log('Usage: node scripts/rename-scan-health-check.cjs [--site URL] [--env-file PATH] [--json]');
  log('       node scripts/rename-scan-health-check.cjs --write-precheck <file>');
  log('       node scripts/rename-scan-health-check.cjs --precheck <file> --confirm');
  log('       node scripts/rename-scan-health-check.cjs --self-test');
  log('');
  log('Default is a dry run: read-only probes, no DDL. Applying needs --confirm');
  log('AND a pre-check written by --write-precheck in the last 30 minutes.');
  log('Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ACCESS_TOKEN,');
  log('              WORKSPACE_USER_TOKEN');
};

function parseArgs(argv) {
  const opts = { site: '', envFile: '', precheck: '', writePrecheck: '', confirm: false, json: false, selfTest: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--confirm') opts.confirm = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--site') opts.site = String(argv[++i] || '');
    else if (arg === '--env-file') opts.envFile = String(argv[++i] || '');
    else if (arg === '--precheck') opts.precheck = String(argv[++i] || '');
    else if (arg === '--write-precheck') opts.writePrecheck = String(argv[++i] || '');
    else throw Object.assign(new Error('Unknown argument: ' + arg), { code: 'USAGE' });
  }
  if (opts.precheck && opts.writePrecheck) throw Object.assign(new Error('Use --precheck or --write-precheck, not both.'), { code: 'USAGE' });
  return opts;
}

function loadEnvFile(file) {
  if (!file) return;
  if (!fs.existsSync(file)) throw Object.assign(new Error('Env file not found: ' + file), { code: 'USAGE' });
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

const env = (name) => String(process.env[name] || '').trim();

function target() {
  const url = env('SUPABASE_URL');
  let ref = '';
  try { ref = new URL(url).host.split('.')[0]; } catch { ref = ''; }
  return {
    supabaseUrl: url.replace(/\/$/, ''),
    ref,
    site: (env('PUBLIC_SITE_URL') || DEFAULT_SITE).replace(/\/$/, '')
  };
}

// The one hard refusal: this check exists to run against the test project, and
// a rename is destructive enough that "wrong project" must be impossible.
function assertTestTarget(t) {
  const problems = [];
  if (!t.supabaseUrl) problems.push('SUPABASE_URL is not set.');
  if (!t.ref) problems.push('SUPABASE_URL is not a project URL.');
  if (t.ref === PRODUCTION_PROJECT_REF) problems.push('Refusing to run against the production project ' + PRODUCTION_PROJECT_REF + '.');
  let host = '';
  try { host = new URL(t.site).host; } catch { problems.push('Site URL is not a URL: ' + t.site); }
  if (host && !TEST_HOST.test(host)) problems.push('Refusing to run against "' + host + '": only a -test.netlify.app deploy is in scope.');
  if (problems.length) throw Object.assign(new Error(problems.join(' ')), { code: 'TARGET' });
  return t;
}

const auth = () => ({
  apikey: env('SUPABASE_SERVICE_ROLE_KEY'),
  ...(env('SUPABASE_SERVICE_ROLE_KEY').startsWith('sb_secret_') ? {} : { Authorization: 'Bearer ' + env('SUPABASE_SERVICE_ROLE_KEY') })
});

async function rest(path, init = {}, timeoutMs = 15000) {
  const t = target();
  const res = await fetch(t.supabaseUrl + '/rest/v1/' + path, {
    ...init,
    headers: { ...auth(), 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

async function probeTable(table) {
  const res = await rest(table + '?select=*&limit=1');
  if (res.status === 200) return { status: 200, exists: true };
  if (res.status === 404) return { status: 404, exists: false };
  throw Object.assign(new Error('Unexpected PostgREST status ' + res.status + ' for ' + table + ': ' + JSON.stringify(res.body)), { code: 'PROBE' });
}

async function countRows(table) {
  const res = await rest(table + '?select=*&limit=1', { headers: { Prefer: 'count=exact' } });
  // PostgREST answers 206 when it returns a bounded range of a larger set.
  if (res.status !== 200 && res.status !== 206) throw Object.assign(new Error('Could not count ' + table + ' (HTTP ' + res.status + ')'), { code: 'PROBE' });
  const range = res.headers.get('content-range') || '';
  const total = Number(range.split('/')[1]);
  if (!Number.isFinite(total)) throw Object.assign(new Error('No exact count for ' + table + ' (content-range: ' + range + ')'), { code: 'PROBE' });
  return total;
}

// Management API is the only DDL channel this workspace can have: PostgREST
// cannot ALTER, and there is no direct database URL in the project env.
async function sql(query) {
  const token = env('SUPABASE_ACCESS_TOKEN');
  if (!token) throw Object.assign(new Error('SUPABASE_ACCESS_TOKEN is required to run DDL.'), { code: 'NO_DDL' });
  const t = target();
  const res = await fetch(MANAGED_SQL + t.ref + '/database/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(30000)
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const message = body && typeof body === 'object' ? body.message || JSON.stringify(body) : String(body);
    throw Object.assign(new Error('DDL failed (HTTP ' + res.status + '): ' + message), { code: 'DDL' });
  }
  return body;
}

async function tableColumns(table) {
  const rows = await sql("select column_name from information_schema.columns where table_schema='public' and table_name='" + table + "' order by ordinal_position;");
  return (Array.isArray(rows) ? rows : []).map((r) => r.column_name);
}

async function dashboard() {
  const t = target();
  const token = env('WORKSPACE_USER_TOKEN');
  if (!token) throw Object.assign(new Error('WORKSPACE_USER_TOKEN is required to read the authenticated dashboard.'), { code: 'NO_SESSION' });
  const res = await fetch(t.site + DASHBOARD_PATH, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    signal: AbortSignal.timeout(20000)
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text: text.slice(0, 400) };
}

// Same rule as technicalChip() in site/assets/workspace.js. Kept as a function
// so the check can state the chip text it expects without a browser.
function chipText(health) {
  const h = health || {};
  if (h.status === 'attention') return String(h.issues) + ' technical ' + (Number(h.issues) === 1 ? 'issue' : 'issues');
  if (h.status === 'clear') return 'Technical health clear';
  return NOT_SCANNED_CHIP;
}

async function waitFor(label, check, budgetMs = CACHE_WAIT_MS) {
  const deadline = Date.now() + budgetMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last && last.ok) return last;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw Object.assign(new Error('Timed out waiting for ' + label + (last && last.detail ? ' (' + last.detail + ')' : '')), { code: 'TIMEOUT' });
}

function pickWebsite(body, preferredId) {
  const list = Array.isArray(body && body.websites) ? body.websites : [];
  if (preferredId) {
    const exact = list.find((w) => w.id === preferredId);
    if (exact) return exact;
  }
  return list.find((w) => w.health && w.health.pages > 0) || list[0] || null;
}

function validatePrecheck(data, { ref, site, now = Date.now() }) {
  const problems = [];
  if (!data || typeof data !== 'object') return ['Pre-check file is not a JSON object.'];
  if (data.kind !== 'scan-health-rename-precheck') problems.push('Wrong pre-check kind.');
  if (data.projectRef !== ref) problems.push('Pre-check was written for project ' + data.projectRef + ', not ' + ref + '.');
  if (String(data.siteUrl || '').replace(/\/$/, '') !== site) problems.push('Pre-check was written for site ' + data.siteUrl + ', not ' + site + '.');
  const age = now - Date.parse(data.createdAt || '');
  if (!Number.isFinite(age)) problems.push('Pre-check has no usable createdAt.');
  else if (age > PRECHECK_MAX_AGE_MS) problems.push('Pre-check is ' + Math.round(age / 60000) + ' min old (limit ' + PRECHECK_MAX_AGE_MS / 60000 + ' min); write a fresh one.');
  else if (age < -60000) problems.push('Pre-check createdAt is in the future.');
  if (data.table !== TABLE) problems.push('Pre-check did not verify ' + TABLE + '.');
  if (data.probeTable !== PROBE) problems.push('Pre-check names the wrong probe table.');
  if (data.tableExists !== true) problems.push(TABLE + ' was not present at pre-check time.');
  if (data.probeAbsent !== true) problems.push(PROBE + ' already exists; a previous run did not restore.');
  if (data.dashboardStatus !== 200) problems.push('Dashboard was not 200 at pre-check time (' + data.dashboardStatus + ').');
  if (!data.websiteId) problems.push('Pre-check recorded no fixture website.');
  if (!['clear', 'attention'].includes(data.baselineHealthStatus)) problems.push('Baseline health was "' + data.baselineHealthStatus + '", so the rename could not prove a change.');
  if (data.baselineChip !== chipText({ status: data.baselineHealthStatus })) problems.push('Baseline chip text does not match its status.');
  if (!Number.isFinite(data.healthRows)) problems.push('Pre-check recorded no ' + TABLE + ' row count.');
  if (!Array.isArray(data.columns) || !data.columns.length) problems.push('Pre-check recorded no column fingerprint.');
  return problems;
}

async function writePrecheck(file) {
  const t = assertTestTarget(target());
  if (!env('SUPABASE_ACCESS_TOKEN')) throw Object.assign(new Error('SUPABASE_ACCESS_TOKEN is required: the pre-check records the exact column shape the restore must match.'), { code: 'NO_DDL' });
  if (!env('WORKSPACE_USER_TOKEN')) throw Object.assign(new Error('WORKSPACE_USER_TOKEN is required to record the dashboard baseline.'), { code: 'NO_SESSION' });

  const table = await probeTable(TABLE);
  if (!table.exists) throw Object.assign(new Error(TABLE + ' is missing; nothing to rename. A previous run may not have restored.'), { code: 'PRECHECK' });
  const probe = await probeTable(PROBE);
  if (probe.exists) throw Object.assign(new Error(PROBE + ' already exists; refusing to write a pre-check over an unrestored rename.'), { code: 'PRECHECK' });

  const healthRows = await countRows(TABLE);
  const dash = await dashboard();
  if (dash.status !== 200) throw Object.assign(new Error('Dashboard returned ' + dash.status + ' at pre-check: ' + dash.text), { code: 'PRECHECK' });
  const site = pickWebsite(dash.body);
  if (!site) throw Object.assign(new Error('Dashboard listed no website to assert against.'), { code: 'PRECHECK' });
  const status = site.health && site.health.status;
  if (!['clear', 'attention'].includes(status)) {
    throw Object.assign(new Error('Baseline health is "' + status + '": the fixture must show a real health chip first, otherwise a rename proves nothing.'), { code: 'PRECHECK' });
  }

  const data = {
    kind: 'scan-health-rename-precheck',
    createdAt: new Date().toISOString(),
    projectRef: t.ref,
    supabaseUrl: t.supabaseUrl,
    siteUrl: t.site,
    table: TABLE,
    probeTable: PROBE,
    tableExists: true,
    probeAbsent: true,
    healthRows,
    columns: await tableColumns(TABLE),
    websiteId: site.id,
    websiteName: site.name || null,
    baselineHealthStatus: status,
    baselineChip: chipText(site.health),
    dashboardStatus: dash.status
  };
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  return data;
}

// Restore is deliberately a module-level singleton: the finally block and the
// signal handlers must never issue two renames at once.
const state = { renamed: false, restorePromise: null, installed: false };

async function restore(precheck) {
  if (state.restorePromise) return state.restorePromise;
  state.restorePromise = (async () => {
    if (state.renamed) {
      await sql('alter table public.' + PROBE + ' rename to ' + TABLE + ';');
      state.renamed = false;
    }
    await waitFor(TABLE + ' to return to PostgREST', async () => {
      const res = await probeTable(TABLE).catch((e) => ({ status: 0, detail: e.message }));
      return { ok: res.status === 200, detail: 'last status ' + res.status };
    });
    await waitFor(PROBE + ' to disappear from PostgREST', async () => {
      const res = await probeTable(PROBE).catch((e) => ({ status: 0, detail: e.message }));
      return { ok: res.status === 404, detail: 'last status ' + res.status };
    });
    const rows = await countRows(TABLE);
    if (precheck && rows !== precheck.healthRows) throw Object.assign(new Error('Restore row-count mismatch: ' + rows + ' rows, expected ' + precheck.healthRows + '.'), { code: 'RESTORE' });
    if (precheck && Array.isArray(precheck.columns)) {
      const columns = await tableColumns(TABLE);
      if (columns.join(',') !== precheck.columns.join(',')) throw Object.assign(new Error('Restore column mismatch: ' + columns.join(',')), { code: 'RESTORE' });
    }
    if (precheck) {
      const dash = await dashboard();
      if (dash.status !== 200) throw Object.assign(new Error('Dashboard returned ' + dash.status + ' after the restore: ' + dash.text), { code: 'RESTORE' });
      const site = pickWebsite(dash.body, precheck.websiteId);
      const status = site && site.health && site.health.status;
      if (status !== precheck.baselineHealthStatus) throw Object.assign(new Error('Chip did not return to the baseline: "' + status + '" instead of "' + precheck.baselineHealthStatus + '".'), { code: 'RESTORE' });
    }
    return true;
  })();
  return state.restorePromise;
}

function installSignalHandlers(getPrecheck) {
  if (state.installed) return;
  state.installed = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      console.error('\n' + signal + ' received — restoring public.' + TABLE + ' before exit.');
      restore(getPrecheck())
        .then(() => { console.error('Restore verified after ' + signal + '.'); process.exit(signal === 'SIGINT' ? 130 : 143); })
        .catch((error) => { console.error('RESTORE FAILED after ' + signal + ': ' + error.message); console.error('Manual fix: alter table public.' + PROBE + ' rename to ' + TABLE + ';'); process.exit(EXIT.UNRESTORED); });
    });
  }
}

async function apply(precheck, opts) {
  const log = opts.json ? () => {} : console.log;
  installSignalHandlers(() => precheck);
  let failure = null;
  try {
    log('Renaming public.' + TABLE + ' -> public.' + PROBE + ' ...');
    await sql('alter table public.' + TABLE + ' rename to ' + PROBE + ';');
    state.renamed = true;

    await waitFor(TABLE + ' to leave the PostgREST schema cache', async () => {
      const res = await probeTable(TABLE).catch((e) => ({ status: 0, detail: e.message }));
      return { ok: res.status === 404, detail: 'last status ' + res.status };
    });
    log('  scan_health is gone from the API surface.');

    const probe = await probeTable(PROBE);
    if (probe.status !== 200) throw Object.assign(new Error('The renamed table is not readable as ' + PROBE + '.'), { code: 'ASSERT' });

    const dash = await dashboard();
    if (dash.status !== 200) throw Object.assign(new Error('Dashboard returned ' + dash.status + ' with ' + TABLE + ' renamed (expected 200, never 500). Body: ' + dash.text), { code: 'ASSERT' });
    const site = pickWebsite(dash.body, precheck.websiteId);
    if (!site) throw Object.assign(new Error('Dashboard 200 but the fixture website is missing.'), { code: 'ASSERT' });
    const status = site.health && site.health.status;
    if (status !== 'unknown') throw Object.assign(new Error('Expected health.status "unknown" while ' + TABLE + ' is renamed, saw "' + status + '".'), { code: 'ASSERT' });
    const chip = chipText(site.health);
    if (chip !== NOT_SCANNED_CHIP) throw Object.assign(new Error('Expected chip "' + NOT_SCANNED_CHIP + '", derived "' + chip + '".'), { code: 'ASSERT' });
    log('  dashboard 200; health.status "unknown"; chip "' + chip + '".');
    log('  note: the chip text is derived from the API field the browser renders — the DOM itself is a UI check.');
  } catch (error) {
    failure = error;
  } finally {
    log('Restoring public.' + PROBE + ' -> public.' + TABLE + ' ...');
    await restore(precheck);
    log('  restore verified: ' + precheck.healthRows + ' rows, ' + precheck.columns.length + ' columns, chip back to "' + precheck.baselineChip + '".');
  }
  if (failure) throw failure;
  return { healthRows: precheck.healthRows, baselineChip: precheck.baselineChip, observedChip: NOT_SCANNED_CHIP };
}

function selfTest() {
  let checked = 0;
  const eq = (actual, expected) => { checked++; assert.equal(actual, expected); };
  const same = (actual, expected) => { checked++; assert.deepEqual(actual, expected); };
  const throws = (fn, pattern) => { checked++; assert.throws(fn, pattern); };
  const match = (text, pattern) => { checked++; assert.match(text, pattern); };

  eq(chipText({ status: 'unknown' }), NOT_SCANNED_CHIP);
  eq(chipText(undefined), NOT_SCANNED_CHIP);
  eq(chipText({ status: 'clear' }), 'Technical health clear');
  eq(chipText({ status: 'attention', issues: 1 }), '1 technical issue');
  eq(chipText({ status: 'attention', issues: 3 }), '3 technical issues');

  const fresh = {
    kind: 'scan-health-rename-precheck', createdAt: new Date().toISOString(), projectRef: 'abcdefghijklmnopqrst',
    siteUrl: 'https://aeogeosearch-test.netlify.app', table: TABLE, probeTable: PROBE, tableExists: true,
    probeAbsent: true, healthRows: 16, columns: ['scan_id'], websiteId: 'w1', baselineHealthStatus: 'clear',
    baselineChip: 'Technical health clear', dashboardStatus: 200
  };
  const ok = { ref: fresh.projectRef, site: fresh.siteUrl, now: Date.now() };
  same(validatePrecheck(fresh, ok), []);
  match(validatePrecheck({ ...fresh, tableExists: false }, ok).join(' '), /was not present/);
  match(validatePrecheck({ ...fresh, probeAbsent: false }, ok).join(' '), /did not restore/);
  match(validatePrecheck({ ...fresh, baselineHealthStatus: 'unknown', baselineChip: NOT_SCANNED_CHIP }, ok).join(' '), /could not prove a change/);
  match(validatePrecheck({ ...fresh, dashboardStatus: 500 }, ok).join(' '), /was not 200/);
  match(validatePrecheck({ ...fresh, projectRef: 'someoneelse' }, ok).join(' '), /was written for project/);
  match(validatePrecheck({ ...fresh, createdAt: new Date(Date.now() - PRECHECK_MAX_AGE_MS - 1000).toISOString() }, ok).join(' '), /old/);
  match(validatePrecheck({ ...fresh, columns: [] }, ok).join(' '), /column fingerprint/);
  throws(() => assertTestTarget({ supabaseUrl: 'https://' + PRODUCTION_PROJECT_REF + '.supabase.co', ref: PRODUCTION_PROJECT_REF, site: 'https://aeogeosearch-test.netlify.app' }), /production project/);
  throws(() => assertTestTarget({ supabaseUrl: 'https://x.supabase.co', ref: 'x', site: 'https://aeogeosearch.com' }), /only a -test/);
  console.log('self-test: ' + checked + ' assertions passed (no network, no DDL).');
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) { usage(); return EXIT.OK; }
  if (opts.selfTest) { selfTest(); return EXIT.OK; }
  loadEnvFile(opts.envFile);
  if (opts.site) process.env.PUBLIC_SITE_URL = opts.site;

  const t = assertTestTarget(target());
  const say = (line) => { if (!opts.json) console.log(line); };

  if (opts.writePrecheck) {
    const data = await writePrecheck(opts.writePrecheck);
    say('Wrote pre-check ' + opts.writePrecheck);
    say('  project ' + data.projectRef + ' · ' + data.healthRows + ' rows · ' + data.columns.length + ' columns');
    say('  baseline chip "' + data.baselineChip + '" on ' + data.websiteId);
    say('Apply with: node scripts/rename-scan-health-check.cjs --precheck ' + opts.writePrecheck + ' --confirm');
    return EXIT.OK;
  }

  // Everything below is the plan + read-only verification of its preconditions.
  const plan = [
    'rename public.' + TABLE + ' -> public.' + PROBE,
    'assert PostgREST stops serving ' + TABLE + ' and serves ' + PROBE,
    'assert dashboard 200 (never 500) and health.status "unknown"',
    'assert chip "' + NOT_SCANNED_CHIP + '"',
    'restore ' + PROBE + ' -> ' + TABLE + ' in finally + signals',
    'verify rows, columns and the baseline chip after restore'
  ];
  const notes = [];
  const table = await probeTable(TABLE).catch((e) => { notes.push(e.message); return null; });
  const probe = await probeTable(PROBE).catch((e) => { notes.push(e.message); return null; });
  const rows = table && table.exists ? await countRows(TABLE).catch((e) => { notes.push(e.message); return null; }) : null;

  let precheck = null;
  let problems = [];
  if (opts.precheck) {
    if (!fs.existsSync(opts.precheck)) problems.push('Pre-check file not found: ' + opts.precheck);
    else {
      try { precheck = JSON.parse(fs.readFileSync(opts.precheck, 'utf8')); } catch (e) { problems.push('Pre-check is not valid JSON: ' + e.message); }
      if (precheck) problems = problems.concat(validatePrecheck(precheck, { ref: t.ref, site: t.site }));
    }
  } else {
    problems.push('No --precheck: a recorded pre-check is required before anything is renamed.');
  }
  if (!opts.confirm) problems.push('No --confirm: the rename is not authorised in this invocation.');
  if (!env('SUPABASE_ACCESS_TOKEN')) problems.push('SUPABASE_ACCESS_TOKEN is not set, so no DDL channel exists.');
  if (!env('WORKSPACE_USER_TOKEN')) problems.push('WORKSPACE_USER_TOKEN is not set, so the dashboard assertion cannot run.');

  const summary = {
    mode: opts.confirm ? 'apply' : 'dry-run',
    target: { projectRef: t.ref, site: t.site },
    plan,
    observed: { tableExists: table ? table.exists : null, probeExists: probe ? probe.exists : null, healthRows: rows },
    precheck: precheck || null,
    problems
  };

  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log('Mode: ' + summary.mode + ' (' + (opts.confirm ? 'confirmed' : 'dry run; nothing will be renamed') + ')');
    console.log('Target: ' + t.ref + ' · ' + t.site);
    console.log('Plan:');
    plan.forEach((line, i) => console.log('  ' + (i + 1) + '. ' + line));
    console.log('Observed: ' + TABLE + (table && table.exists ? ' present' : ' NOT confirmed') +
      ' · ' + PROBE + (probe ? (probe.exists ? ' PRESENT (unrestored run!)' : ' absent') : ' unknown') +
      (rows === null ? '' : ' · ' + rows + ' rows'));
    notes.forEach((note) => console.log('  note: ' + note));
    if (problems.length) { console.log('Refusals:'); problems.forEach((p) => console.log('  - ' + p)); }
  }

  if (!opts.confirm) {
    // A dry run is not a failure when it only lacks the apply-time gate: it
    // reports what is missing. It *is* a failure when the target itself is not
    // safe to rename (probe table already present, or the table is absent).
    const unsafe = (probe && probe.exists) || !(table && table.exists);
    say(unsafe
      ? 'Dry run: this target is not safe to rename — see the observations above.'
      : 'Dry run: target safe to rename. To apply: write a pre-check, then add --precheck <file> --confirm.');
    if (problems.length) say('Would refuse on apply (' + problems.length + ' reason' + (problems.length === 1 ? '' : 's') + ', listed above).');
    return unsafe ? EXIT.BLOCKED : EXIT.OK;
  }
  if (problems.length) throw Object.assign(new Error('Refusing to rename: ' + problems.join(' ')), { code: 'REFUSED' });

  const result = await apply(precheck, opts);
  if (opts.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  else console.log('PASS: dashboard stayed 200 with ' + TABLE + ' renamed, chip flipped to "' + result.observedChip + '", and the restore verified.');
  return EXIT.OK;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      const code = error.code === 'RESTORE' ? EXIT.UNRESTORED : error.code === 'ASSERT' || error.code === 'DDL' || error.code === 'TIMEOUT' || error.code === 'PROBE' ? EXIT.FAILED : EXIT.BLOCKED;
      console.error('FAILED [' + (error.code || 'ERROR') + ']: ' + error.message);
      if (code === EXIT.UNRESTORED) console.error('The table may still be named public.' + PROBE + '. Fix: alter table public.' + PROBE + ' rename to ' + TABLE + ';');
      process.exitCode = code;
    });
}

module.exports = { chipText, validatePrecheck, assertTestTarget, TABLE, PROBE, NOT_SCANNED_CHIP };
