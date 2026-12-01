#!/usr/bin/env node
'use strict';
// Stripe test-mode webhook backlog - read-only.
//
// Lists recent test-mode Stripe events whose pending_webhooks count is above
// zero, and names the webhook endpoints that currently subscribe to each
// event type. A non-zero count means Stripe has not received a 2xx from at
// least one endpoint yet; matching the type to an endpoint is how you tell
// which handler is failing without replaying events by hand.
//
// Nothing is written here: only GET requests to /v1/events and
// /v1/webhook_endpoints. Keys are never printed.
//
// Run it locally:
//   node scripts/list-stripe-pending-webhooks.cjs
//   node scripts/list-stripe-pending-webhooks.cjs --limit 200 --json
//   node scripts/list-stripe-pending-webhooks.cjs --env-file .env.test.local
//
// Required env var: STRIPE_SECRET_KEY_TEST (or STRIPE_SECRET_KEY when that key
// is itself a test-mode key). Live-mode keys are refused.
//
// Exit codes: 0 no pending deliveries, 1 pending deliveries found, 2 the
// check could not run.

const API = 'https://api.stripe.com/v1/';
const STRIPE_VERSION = '2025-02-24.acacia';
const PAGE_SIZE = 100;
const MAX_LIMIT = 1000;
const TEST_KEY = /^(?:sk|rk)_test_/;

function usage(log = console.log) {
  log('Usage: node scripts/list-stripe-pending-webhooks.cjs [--limit N] [--json] [--env-file PATH]');
  log('');
  log('  --limit N        Recent events to scan, newest first (default 100, max ' + MAX_LIMIT + ')');
  log('  --json           Print the findings as JSON');
  log('  --env-file PATH  Load STRIPE_SECRET_KEY_TEST from PATH');
  log('');
  log('Exit codes: 0 no pending deliveries, 1 pending deliveries found, 2 the check could not run.');
  log('Reads only. Nothing is changed in Stripe.');
}

function parseArgs(argv) {
  const args = {limit: 100, json: false, envFile: null, help: false};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--limit' || arg.startsWith('--limit=')) {
      const value = arg.startsWith('--limit=') ? arg.slice(8) : argv[++index];
      const limit = Number(value);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new Error('--limit must be a whole number between 1 and ' + MAX_LIMIT + '.');
      }
      args.limit = limit;
    } else if (arg === '--env-file' || arg.startsWith('--env-file=')) {
      const value = arg.startsWith('--env-file=') ? arg.slice(11) : argv[++index];
      if (!value) throw new Error('--env-file needs a path.');
      args.envFile = value;
    } else {
      throw new Error('Unknown argument: ' + arg);
    }
  }
  return args;
}

function testKey(env = process.env) {
  const direct = String(env.STRIPE_SECRET_KEY_TEST || '').trim();
  const fallback = String(env.STRIPE_SECRET_KEY || '').trim();
  const key = direct || (TEST_KEY.test(fallback) ? fallback : '');
  if (!key) throw new Error('Set STRIPE_SECRET_KEY_TEST to a test-mode Stripe key (or pass --env-file).');
  if (!TEST_KEY.test(key)) throw new Error('STRIPE_SECRET_KEY_TEST is not a test-mode key; this script only reads test mode.');
  return key;
}

async function stripeGet(key, path) {
  const response = await fetch(API + path, {
    headers: {Authorization: 'Bearer ' + key, 'Stripe-Version': STRIPE_VERSION},
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = body?.error?.code ? ' (' + body.error.code + ')' : '';
    throw new Error('Stripe ' + path.split('?')[0] + ' failed: HTTP ' + response.status + code);
  }
  return body;
}

async function listEvents(key, limit, request = stripeGet) {
  const events = [];
  let after = null;
  while (events.length < limit) {
    const query = new URLSearchParams({limit: String(Math.min(PAGE_SIZE, limit - events.length))});
    if (after) query.set('starting_after', after);
    const body = await request(key, 'events?' + query.toString());
    const rows = Array.isArray(body?.data) ? body.data : [];
    events.push(...rows.slice(0, limit - events.length));
    if (!body?.has_more || rows.length === 0) break;
    after = rows[rows.length - 1].id;
  }
  return events;
}

async function listEndpoints(key, request = stripeGet) {
  const endpoints = [];
  let after = null;
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({limit: String(PAGE_SIZE)});
    if (after) query.set('starting_after', after);
    const body = await request(key, 'webhook_endpoints?' + query.toString());
    const rows = Array.isArray(body?.data) ? body.data : [];
    endpoints.push(...rows);
    if (!body?.has_more || rows.length === 0) return endpoints;
    after = rows[rows.length - 1].id;
  }
  throw new Error('Stripe returned more than ' + PAGE_SIZE * 20 + ' webhook endpoints.');
}

function endpointsFor(event, endpoints) {
  return endpoints.filter(endpoint => Array.isArray(endpoint.enabled_events)
    && (endpoint.enabled_events.includes('*') || endpoint.enabled_events.includes(event.type)));
}

function summarize(events, endpoints) {
  const pending = events
    .filter(event => Number(event.pending_webhooks) > 0)
    .map(event => ({
      id: event.id,
      type: event.type,
      created: event.created,
      pending_webhooks: event.pending_webhooks,
      endpoints: endpointsFor(event, endpoints).map(endpoint => ({
        id: endpoint.id,
        url: endpoint.url,
        status: endpoint.status || 'unknown',
        description: endpoint.description || ''
      }))
    }));
  return {scanned: events.length, pendingCount: pending.length, events: pending};
}

function printReport(result, endpoints, generatedAt, log = console.log) {
  log('Stripe test-mode webhook backlog - ' + generatedAt);
  log('Scanned ' + result.scanned + ' recent event(s); '
    + result.pendingCount + ' with pending_webhooks > 0.');
  log('Test-mode endpoints: ' + endpoints.length);
  if (result.pendingCount === 0) {
    log('');
    log('No pending webhook deliveries.');
    return;
  }
  log('');
  for (const event of result.events) {
    log('- ' + event.id + '  ' + event.type
      + '  created ' + new Date(event.created * 1000).toISOString()
      + '  pending=' + event.pending_webhooks);
    if (event.endpoints.length === 0) {
      log('    (no enabled endpoint currently subscribes to ' + event.type + ')');
    }
    for (const endpoint of event.endpoints) {
      log('    ' + endpoint.id + '  ' + endpoint.url + '  [' + endpoint.status + ']'
        + (endpoint.description ? '  ' + endpoint.description : ''));
    }
  }
}

async function main({
  argv = process.argv.slice(2),
  env = process.env,
  request = stripeGet,
  now = Date.now,
  log = console.log
} = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    usage(log);
    return 0;
  }
  if (args.envFile) {
    if (typeof process.loadEnvFile !== 'function') {
      throw new Error('--env-file needs Node 20.12 or newer (this is ' + process.version + ').');
    }
    try {
      process.loadEnvFile(args.envFile);
    } catch {
      throw new Error('Could not read the env file: ' + args.envFile);
    }
  }

  const key = testKey(env);
  const [events, endpoints] = await Promise.all([
    listEvents(key, args.limit, request),
    listEndpoints(key, request)
  ]);
  if (events.some(event => event.livemode) || endpoints.some(endpoint => endpoint.livemode)) {
    throw new Error('Stripe returned live-mode objects; this script only reads test mode.');
  }

  const result = summarize(events, endpoints);
  const generatedAt = new Date(now()).toISOString();
  if (args.json) {
    log(JSON.stringify({
      version: 1,
      mode: 'test',
      generatedAt,
      scanned: result.scanned,
      pendingCount: result.pendingCount,
      endpoints: endpoints.map(endpoint => ({
        id: endpoint.id,
        url: endpoint.url,
        status: endpoint.status || 'unknown',
        description: endpoint.description || '',
        enabled_events: endpoint.enabled_events || []
      })),
      events: result.events
    }, null, 2));
  } else {
    printReport(result, endpoints, generatedAt, log);
  }
  return result.pendingCount > 0 ? 1 : 0;
}

async function run(options = {}) {
  const errorLog = options.errorLog || console.error;
  try {
    return await main(options);
  } catch (error) {
    errorLog('Webhook backlog check could not run: ' + error.message);
    return 2;
  }
}

if (require.main === module) {
  run().then(code => {
    process.exitCode = code;
  });
}

module.exports = {
  parseArgs,
  main,
  run,
  summarize,
  endpointsFor,
  listEvents,
  listEndpoints,
  testKey,
  printReport
};
