'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const search = require('../netlify/functions/lib/search-performance');
const refresh = require('../netlify/functions/search-performance-refresh');

const owner = '11111111-1111-4111-8111-111111111111';
const websiteId = '33333333-3333-4333-8333-333333333333';
const otherWebsiteId = '44444444-4444-4444-8444-444444444444';
const refreshSecret = 'refresh-token-value-that-must-never-leak';
const tokenSecret = 't'.repeat(48);
const stateSecret = 's'.repeat(48);

function env(extra = {}) {
  return {
    APP_WORKSPACE_ENABLED: 'true',
    SEARCH_REFRESH_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    GOOGLE_OAUTH_CLIENT_SECRET: 'client-secret',
    SEARCH_TOKEN_SECRET: tokenSecret,
    GOOGLE_OAUTH_STATE_SECRET: stateSecret,
    PUBLIC_SITE_URL: 'https://aeogeosearch.com',
    ...extra
  };
}

const now = new Date('2026-12-02T05:00:00Z');
const recently = new Date('2026-12-02T03:00:00Z').toISOString();
const wayOld = new Date('2026-11-20T05:00:00Z').toISOString();

function connection(id, website, extra = {}) {
  return {
    id,
    website_id: website,
    provider: 'gsc',
    property: 'https://sample.example/',
    property_name: 'sample.example',
    status: 'connected',
    refresh_token_cipher: search.encryptToken(refreshSecret, tokenSecret),
    last_synced_at: wayOld,
    ...extra
  };
}

function fakeDb(state) {
  return async function db(pathname, options = {}) {
    const [table, query = ''] = pathname.split('?');
    const params = new URLSearchParams(query);
    state.calls.push({table, query, options});
    if (table === 'search_connections' && !options.method) {
      const status = params.get('status') || '';
      let rows = status.startsWith('eq.')
        ? state.connections.filter(row => row.status === status.slice(3))
        : state.connections.slice();
      const order = params.get('order') || '';
      if (order.startsWith('last_synced_at')) {
        rows = [...rows].sort((a, b) => String(a.last_synced_at || '').localeCompare(String(b.last_synced_at || '')));
      }
      const limit = Number(params.get('limit'));
      if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
      return rows.map(row => ({...row}));
    }
    if (table === 'websites') {
      return state.websites.filter(row => ('eq.' + row.id === params.get('id')));
    }
    if (table === 'search_connections' && options.method === 'PATCH') {
      const id = params.get('id', '').replace('eq.', '');
      const row = state.connections.find(row => row.id === id);
      if (row) Object.assign(row, options.body);
      state.writes.push({table, body: options.body});
      return row ? [row] : [];
    }
    if (table === 'search_performance_snapshots' && options.method === 'POST') {
      state.snapshots.push(options.body);
      return [options.body];
    }
    throw new Error('Unexpected database path: ' + pathname);
  };
}

function baseState() {
  return {
    websites: [{id: websiteId, name: 'Sample site', url: 'https://sample.example/', url_host: 'sample.example'}],
    connections: [connection('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', websiteId)],
    snapshots: [],
    writes: [],
    calls: []
  };
}

function fetchFor() {
  return async url => {
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return {ok: true, status: 200, json: async () => ({access_token: 'scheduled-access-token', expires_in: 3599})};
    }
    if (String(url).includes('searchAnalytics/query')) {
      return {ok: true, status: 200, json: async () => ({rows: [
        {keys: ['https://sample.example/'], clicks: 5, impressions: 120},
        {keys: ['https://sample.example/pricing'], clicks: 2, impressions: 60}
      ]})};
    }
    throw new Error('unexpected fetch ' + url);
  };
}

/* ------------------------------ gates ------------------------------ */

test('the job is a no-op unless both workspace and refresh flags are on', async () => {
  for (const flags of [
    {APP_WORKSPACE_ENABLED: 'false'},
    {SEARCH_REFRESH_ENABLED: ''},
    {SEARCH_REFRESH_ENABLED: 'no'}
  ]) {
    const state = baseState();
    const handler = refresh.createSearchRefreshHandler({db: fakeDb(state), env: env(flags), now: () => now});
    const response = await handler();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(JSON.parse(response.body), {ok: true, active: false});
    assert.equal(state.calls.length, 0);
  }
  assert.equal(refresh.enabled(env()), true);
});

test('missing Google secrets are reported once instead of erroring every connection', async () => {
  const state = baseState();
  const handler = refresh.createSearchRefreshHandler({
    db: fakeDb(state),
    env: env({GOOGLE_OAUTH_CLIENT_ID: '', GOOGLE_OAUTH_CLIENT_SECRET: ''}),
    now: () => now
  });
  const response = await handler();
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.configured, false);
  assert.deepEqual(body.missing, ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET']);
  assert.equal(state.snapshots.length, 0);
  assert.equal(state.writes.length, 0);
});

/* ------------------------------ due selection ------------------------------ */

test('a connection read in the last twenty hours is not refreshed again', () => {
  assert.equal(refresh.due(connection('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', websiteId, {last_synced_at: recently}), now), false);
  assert.equal(refresh.due(connection('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', websiteId, {last_synced_at: wayOld}), now), true);
  assert.equal(refresh.due(connection('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', websiteId, {last_synced_at: null}), now), true);
});

test('connections without a property, token or connection are skipped', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.equal(refresh.due(connection(id, websiteId, {property: ''}), now), false);
  assert.equal(refresh.due(connection(id, websiteId, {refresh_token_cipher: null}), now), false);
  assert.equal(refresh.due(connection(id, websiteId, {status: 'needs_reauth'}), now), false);
  assert.equal(refresh.due(connection(id, websiteId, {status: 'pending_property'}), now), false);
});

test('the daily batch is capped and reads the oldest connections first', async () => {
  const state = baseState();
  state.connections = [];
  for (let index = 0; index < 40; index++) {
    state.connections.push(connection(
      String(index).padStart(8, '0') + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      websiteId,
      {last_synced_at: new Date(Date.parse(wayOld) - index * 60_000).toISOString()}
    ));
  }
  const due = await refresh.dueConnections(fakeDb(state), {now: () => now, limit: 25});
  assert.equal(due.length, 25);
  assert.equal(due[0].last_synced_at < due[24].last_synced_at, true);
  assert.equal(state.calls[0].query.includes('limit=100'), true);
});

/* ------------------------------ refresh run ------------------------------ */

test('the scheduled run stores the current window with the disclaimer and no token', async () => {
  const state = baseState();
  const handler = refresh.createSearchRefreshHandler({db: fakeDb(state), env: env(), fetchImpl: fetchFor('gsc'), now: () => now});
  const response = await handler();
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.refreshed, 1);
  assert.equal(body.failed, 0);
  assert.equal(response.body.includes(refreshSecret), false);
  assert.equal(response.body.includes('scheduled-access-token'), false);

  assert.equal(state.snapshots.length, 1);
  const snapshot = state.snapshots[0];
  assert.equal(snapshot.provider, 'gsc');
  assert.equal(snapshot.window_start, '2026-11-04');
  assert.equal(snapshot.window_end, '2026-12-01');
  assert.equal(snapshot.compared_start, '2026-10-07');
  assert.equal(snapshot.compared_end, '2026-11-03');
  assert.equal(snapshot.rows.disclaimer, search.DISCLAIMER);
  assert.equal(JSON.stringify(snapshot).includes(refreshSecret), false);
  assert.equal(state.connections[0].last_synced_at, now.toISOString());
  // The refreshed access token is sealed, never stored as plaintext.
  assert.equal(state.connections[0].access_token_cipher.startsWith('v1:'), true);
  assert.equal(JSON.stringify(state.connections[0]).includes('scheduled-access-token'), false);
});

test('one revoked account does not stop the rest of the batch', async () => {
  const state = baseState();
  const goodId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const badId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  state.connections = [
    connection(badId, websiteId, {provider: 'ga4', property: 'properties/123', last_synced_at: wayOld}),
    connection(goodId, websiteId, {last_synced_at: dayBefore()})
  ];
  function dayBefore() {
    return new Date(Date.parse(wayOld) + 1).toISOString();
  }
  const goodConnections = state.connections.filter(row => row.id === goodId);
  let first = true;
  const fetchImpl = async (url) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      if (first) {
        first = false;
        return {ok: false, status: 400, json: async () => ({error: 'invalid_grant'})};
      }
      return {ok: true, status: 200, json: async () => ({access_token: 'second-access-token', expires_in: 3599})};
    }
    return {ok: true, status: 200, json: async () => ({rows: [{keys: ['https://sample.example/'], clicks: 1, impressions: 10}]})};
  };
  const handler = refresh.createSearchRefreshHandler({db: fakeDb(state), env: env(), fetchImpl, now: () => now});
  const response = await handler();
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.reauth, 1);
  assert.equal(body.refreshed, 1);
  assert.equal(body.failed, 0);
  assert.equal(state.connections.find(row => row.id === badId).status, 'needs_reauth');
  assert.equal(state.connections.find(row => row.id === goodId).status, 'connected');
  assert.equal(state.snapshots.length, 1);
  assert.equal(state.snapshots[0].provider, 'gsc');
  assert.equal(goodConnections.length, 1);
});

test('a non-auth failure is recorded and the batch continues', async () => {
  const state = baseState();
  const fetchImpl = async url => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return {ok: true, status: 200, json: async () => ({access_token: 'access', expires_in: 3599})};
    }
    return {ok: false, status: 503, json: async () => ({error: 'backend'})};
  };
  const handler = refresh.createSearchRefreshHandler({db: fakeDb(state), env: env(), fetchImpl, now: () => now});
  const response = await handler();
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).failed, 1);
  assert.match(state.connections[0].last_error, /Google could not complete/);
  assert.equal(state.snapshots.length, 0);
});

/* ------------------------------ wiring ------------------------------ */

test('the daily schedule is declared in netlify.toml', () => {
  const toml = fs.readFileSync(path.join(__dirname, '..', 'netlify.toml'), 'utf8');
  const block = toml.match(/\[functions\."search-performance-refresh"\]\n((?:  .*\n)+)/);
  assert.ok(block, 'search-performance-refresh function block');
  assert.match(block[1], /schedule = "@daily"/);
  assert.match(block[1], /timeout = 900/);
  assert.match(toml, /SEARCH_REFRESH_ENABLED/);
});

test('the workspace says the window refreshes daily', () => {
  const workspace = fs.readFileSync(path.join(__dirname, '..', 'site', 'assets', 'workspace.js'), 'utf8');
  assert.match(workspace, /Refreshed daily from Google/);
  assert.match(workspace, /A scheduled refresh reads the current window every day\./);
  assert.match(workspace, /perf\.disclaimer/);
});
