'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const search = require('../netlify/functions/lib/search-performance');
const {createSearchPerformanceHandler} = require('../netlify/functions/search-performance');
const {createGoogleOAuthCallback} = require('../netlify/functions/google-oauth-callback');

const owner = '11111111-1111-4111-8111-111111111111';
const otherOwner = '22222222-2222-4222-8222-222222222222';
const websiteId = '33333333-3333-4333-8333-333333333333';
const otherWebsiteId = '44444444-4444-4444-8444-444444444444';
const connectionId = '55555555-5555-4555-8555-555555555555';
const refreshSecret = 'refresh-token-value-that-must-never-leak';
const tokenSecret = 't'.repeat(48);
const stateSecret = 's'.repeat(48);

function env(extra = {}) {
  return {
    APP_WORKSPACE_ENABLED: 'true',
    GOOGLE_OAUTH_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    GOOGLE_OAUTH_CLIENT_SECRET: 'client-secret',
    SEARCH_TOKEN_SECRET: tokenSecret,
    GOOGLE_OAUTH_STATE_SECRET: stateSecret,
    PUBLIC_SITE_URL: 'https://aeogeosearch.com',
    ...extra
  };
}

/* ---------------------------- fake database ---------------------------- */

function fakeDb(state) {
  const rowsFor = table => {
    if (!state[table]) state[table] = [];
    return state[table];
  };
  return async function db(pathname, options = {}) {
    const [table, query = ''] = pathname.split('?');
    const params = new URLSearchParams(query);
    const rows = rowsFor(table);
    const matches = row => {
      for (const [key, raw] of params) {
        if (['select', 'order', 'limit', 'on_conflict'].includes(key)) continue;
        if (raw.startsWith('eq.') && String(row[key]) !== raw.slice(3)) return false;
        if (raw.startsWith('in.(')) {
          const list = raw.slice(4, -1).split(',');
          if (!list.includes(String(row[key]))) return false;
        }
        if (raw.startsWith('gt.')) {
          if (!(String(row[key] || '') > raw.slice(3))) return false;
        }
      }
      return true;
    };
    if (options.method === 'POST') {
      const incoming = Array.isArray(options.body) ? options.body : [options.body];
      const keys = (params.get('on_conflict') || '').split(',').filter(Boolean);
      const saved = incoming.map(body => {
        const existing = keys.length ? rows.find(row => keys.every(key => row[key] === body[key])) : null;
        if (existing) {
          Object.assign(existing, body);
          return {...existing};
        }
        const row = {id: 'row-' + (rows.length + 1), ...body};
        rows.push(row);
        return {...row};
      });
      state.writes.push({table, body: incoming});
      return saved;
    }
    if (options.method === 'PATCH') {
      const hits = rows.filter(matches);
      for (const row of hits) Object.assign(row, options.body);
      state.writes.push({table, body: options.body});
      return hits.map(row => ({...row}));
    }
    let hits = rows.filter(matches);
    const order = params.get('order');
    if (order) {
      const [field, direction] = order.split('.');
      hits = [...hits].sort((a, b) => String(a[field] || '').localeCompare(String(b[field] || '')) * (direction === 'desc' ? -1 : 1));
    }
    const limit = Number(params.get('limit'));
    if (Number.isFinite(limit) && limit > 0) hits = hits.slice(0, limit);
    return hits.map(row => ({...row}));
  };
}

function baseState() {
  return {
    websites: [
      {id: websiteId, owner_id: owner, name: 'Sample site', url: 'https://sample.example/', url_host: 'sample.example'},
      {id: otherWebsiteId, owner_id: otherOwner, name: 'Other site', url: 'https://other.example/', url_host: 'other.example'}
    ],
    search_connections: [],
    search_performance_snapshots: [],
    writes: []
  };
}

const signedIn = async () => ({id: owner, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z'});
const event = (action, {method = 'GET', query = {}, body} = {}) => ({
  httpMethod: method,
  queryStringParameters: {action, ...query},
  headers: {authorization: 'Bearer token'},
  body: body === undefined ? undefined : JSON.stringify(body)
});

/* ------------------------------ date windows ------------------------------ */

test('the comparison windows are 28 inclusive days and end yesterday', () => {
  const window = search.windowRange(new Date('2026-12-02T09:00:00Z'));
  assert.deepEqual(window, {
    days: 28,
    currentStart: '2026-11-04',
    currentEnd: '2026-12-01',
    previousStart: '2026-10-07',
    previousEnd: '2026-11-03'
  });
  assert.equal(search.shiftDate(window.currentEnd, 1), search.dateOnly(new Date('2026-12-02T00:00:00Z')));
});

test('the two windows never overlap', () => {
  const window = search.windowRange(new Date('2026-03-01T00:00:00Z'));
  assert.equal(search.shiftDate(window.previousEnd, 1), window.currentStart);
});

/* ------------------------------ page deltas ------------------------------ */

test('pages losing clicks and impressions are ranked by the size of the drop', () => {
  const current = [
    {page: 'https://sample.example/a', clicks: 4, impressions: 100},
    {page: 'https://sample.example/b', clicks: 20, impressions: 400},
    {page: 'https://sample.example/c', clicks: 7, impressions: 90}
  ];
  const previous = [
    {page: 'https://sample.example/a', clicks: 10, impressions: 300},
    {page: 'https://sample.example/b', clicks: 22, impressions: 380},
    {page: 'https://sample.example/c', clicks: 7, impressions: 90}
  ];
  const result = search.compareMetric({current, previous, metric: 'clicks'});
  assert.deepEqual(result.losing.map(row => [row.page, row.delta]), [
    ['/a', -6],
    ['/b', -2]
  ]);
  assert.deepEqual(result.gaining, []);
  assert.equal(result.unchanged, 1);
  assert.deepEqual(result.total, {current: 31, previous: 39, delta: -8});
  const impressions = search.compareMetric({current, previous, metric: 'impressions'});
  assert.equal(impressions.losing[0].page, '/a');
  assert.equal(impressions.losing[0].delta, -200);
});

test('a page that appears only in the current window is a gain, not a loss', () => {
  const result = search.compareMetric({
    current: [{page: '/new', clicks: 5}],
    previous: [],
    metric: 'clicks'
  });
  assert.deepEqual(result.losing, []);
  assert.deepEqual(result.gaining.map(row => [row.page, row.delta]), [['/new', 5]]);
});

test('absolute page URLs and GA4 paths line up on the same key', () => {
  assert.equal(search.pagePath('https://sample.example/pricing?utm=x'), '/pricing');
  assert.equal(search.pagePath('/pricing'), '/pricing');
  const result = search.compareMetric({
    current: [{page: 'https://sample.example/pricing', clicks: 3}],
    previous: [{page: '/pricing', clicks: 9}],
    metric: 'clicks'
  });
  assert.equal(result.losing.length, 1);
  assert.equal(result.losing[0].delta, -6);
});

/* ------------------------------ neutral wording ------------------------------ */

test('the payload carries a disclaimer that rules out a causal claim', () => {
  const payload = search.performancePayload({
    provider: 'gsc',
    window: search.windowRange(new Date('2026-12-02T00:00:00Z')),
    gsc: {current: [{page: '/a', clicks: 1}], previous: [{page: '/a', clicks: 4}]}
  });
  assert.equal(payload.disclaimer, search.DISCLAIMER);
  assert.match(payload.disclaimer, /do not show that/);
  assert.match(payload.disclaimer, /caused the change/);
});

test('generated copy never asserts that a fix produced a change', () => {
  const payload = search.performancePayload({
    provider: 'gsc',
    gsc: {current: [{page: '/a', clicks: 1}], previous: [{page: '/a', clicks: 4}]}
  });
  const copy = JSON.stringify(payload).toLowerCase();
  for (const phrase of ['because of the fix', 'as a result of', 'thanks to the update', 'caused the increase', 'drove the increase']) {
    assert.equal(copy.includes(phrase), false, phrase);
  }
  const workspace = fs.readFileSync(path.join(__dirname, '..', 'site', 'assets', 'workspace.js'), 'utf8').toLowerCase();
  for (const phrase of ['caused by', 'because of your', 'as a result of', 'improved due to']) {
    assert.equal(workspace.includes(phrase), false, phrase);
  }
});

/* ------------------------------ token storage ------------------------------ */

test('refresh tokens are sealed before storage and never stored in plaintext', () => {
  const sealed = search.encryptToken(refreshSecret, tokenSecret);
  assert.equal(sealed.startsWith('v1:'), true);
  assert.equal(sealed.includes(refreshSecret), false);
  assert.equal(search.decryptToken(sealed, tokenSecret), refreshSecret);
  assert.equal(search.decryptToken(sealed, 'x'.repeat(48)), null);
  assert.notEqual(search.encryptToken(refreshSecret, tokenSecret), sealed);
});

test('a missing token secret fails closed instead of storing plaintext', () => {
  assert.throws(() => search.encryptToken('token', ''), error => error.status === 503 && error.code === 'search_token_configuration');
});

/* ------------------------------ OAuth state ------------------------------ */

test('the OAuth state is signed, expires and cannot be edited', () => {
  const now = new Date('2026-12-02T00:00:00Z');
  const state = search.signState({userId: owner, websiteId, provider: 'gsc'}, stateSecret, now);
  assert.deepEqual(search.verifyState(state, stateSecret, now), {userId: owner, websiteId, provider: 'gsc'});
  assert.equal(search.verifyState(state, 'z'.repeat(48), now), null);
  const [payload, signature] = state.split('.');
  const tampered = payload.slice(0, -2) + (payload.slice(-2) === 'aa' ? 'bb' : 'aa') + '.' + signature;
  assert.equal(search.verifyState(tampered, stateSecret, now), null);
  assert.equal(search.verifyState(state, stateSecret, new Date('2026-12-02T00:11:00Z')), null);
});

test('the consent URL asks for offline read-only access to one provider', () => {
  const state = search.signState({userId: owner, websiteId, provider: 'gsc'}, stateSecret, new Date('2026-12-02T00:00:00Z'));
  const url = new URL(search.googleAuthUrl({
    clientId: 'client-id.apps.googleusercontent.com',
    redirectUri: 'https://aeogeosearch.com/.netlify/functions/google-oauth-callback',
    state,
    provider: 'gsc'
  }));
  assert.equal(url.hostname, 'accounts.google.com');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/webmasters.readonly');
  assert.equal(url.searchParams.get('state'), state);
  const ga4 = new URL(search.googleAuthUrl({
    clientId: 'client-id.apps.googleusercontent.com',
    redirectUri: 'https://aeogeosearch.com/.netlify/functions/google-oauth-callback',
    state,
    provider: 'ga4'
  }));
  assert.equal(ga4.searchParams.get('scope'), 'https://www.googleapis.com/auth/analytics.readonly');
  assert.throws(() => search.googleAuthUrl({clientId: '', redirectUri: 'https://x.example/cb', state, provider: 'gsc'}), error => error.status === 503);
});

/* ------------------------------ response shape ------------------------------ */

test('the public connection never includes token material', () => {
  const publicRow = search.publicConnection({
    id: connectionId,
    provider: 'gsc',
    property: 'https://sample.example/',
    property_name: 'sample.example',
    status: 'connected',
    refresh_token_cipher: 'v1:secret',
    access_token_cipher: 'v1:secret',
    access_token_expires_at: '2026-12-02T00:00:00Z'
  });
  assert.deepEqual(Object.keys(publicRow).sort(), [
    'connected_at', 'id', 'last_error', 'last_synced_at', 'property', 'property_name', 'provider', 'provider_label', 'status'
  ]);
});

/* ------------------------------ handler gates ------------------------------ */

test('the handler refuses to serve until the workspace is enabled', async () => {
  const handler = createSearchPerformanceHandler({db: fakeDb(baseState()), user: signedIn, env: env({APP_WORKSPACE_ENABLED: ''})});
  const response = await handler(event('connections', {query: {website_id: websiteId}}));
  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).code, 'workspace_disabled');
});

test('the handler requires a signed-in account', async () => {
  const deny = async () => {
    throw Object.assign(new Error('Please sign in.'), {status: 401, code: 'sign_in_required'});
  };
  const handler = createSearchPerformanceHandler({db: fakeDb(baseState()), user: deny, env: env()});
  const response = await handler(event('connections', {query: {website_id: websiteId}}));
  assert.equal(response.statusCode, 401);
});

test('a deployment without Google credentials reports exactly what is missing', async () => {
  const handler = createSearchPerformanceHandler({
    db: fakeDb(baseState()),
    user: signedIn,
    env: env({GOOGLE_OAUTH_CLIENT_ID: '', GOOGLE_OAUTH_CLIENT_SECRET: '', SEARCH_TOKEN_SECRET: ''})
  });
  const response = await handler(event('connections', {query: {website_id: websiteId}}));
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.configured, false);
  assert.deepEqual(body.missing, ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'SEARCH_TOKEN_SECRET']);
  const start = await handler(event('start', {method: 'POST', body: {website_id: websiteId, provider: 'gsc'}}));
  assert.equal(start.statusCode, 503);
  assert.equal(JSON.parse(start.body).code, 'google_oauth_configuration');
});

test('another account cannot start a connection for a website it does not own', async () => {
  const state = baseState();
  const handler = createSearchPerformanceHandler({db: fakeDb(state), user: signedIn, env: env()});
  const response = await handler(event('start', {method: 'POST', body: {website_id: otherWebsiteId, provider: 'gsc'}}));
  assert.equal(response.statusCode, 404);
  assert.equal(JSON.parse(response.body).code, 'website_not_found');
});

test('connecting returns a Google consent URL carrying a signed state', async () => {
  const handler = createSearchPerformanceHandler({db: fakeDb(baseState()), user: signedIn, env: env()});
  const response = await handler(event('start', {method: 'POST', body: {website_id: websiteId, provider: 'gsc'}}));
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  const url = new URL(body.url);
  const verified = search.verifyState(url.searchParams.get('state'), stateSecret);
  assert.deepEqual(verified, {userId: owner, websiteId, provider: 'gsc'});
});

/* ------------------------------ property picker ------------------------------ */

test('a property that Google did not offer is rejected', async () => {
  const state = baseState();
  state.search_connections.push({
    id: connectionId,
    website_id: websiteId,
    provider: 'gsc',
    property: '',
    property_options: [{property: 'https://sample.example/', label: 'sample.example'}],
    status: 'pending_property',
    refresh_token_cipher: search.encryptToken(refreshSecret, tokenSecret)
  });
  const handler = createSearchPerformanceHandler({db: fakeDb(state), user: signedIn, env: env()});
  const bad = await handler(event('select-property', {
    method: 'POST',
    body: {website_id: websiteId, provider: 'gsc', property: 'sc-domain:someone-else.example'}
  }));
  assert.equal(bad.statusCode, 400);
  assert.equal(JSON.parse(bad.body).code, 'invalid_property');
  const good = await handler(event('select-property', {
    method: 'POST',
    body: {website_id: websiteId, provider: 'gsc', property: 'https://sample.example/'}
  }));
  assert.equal(good.statusCode, 200);
  assert.equal(JSON.parse(good.body).connection.status, 'connected');
  assert.equal(state.search_connections[0].property, 'https://sample.example/');
});

/* ------------------------------ sync ----------------------------------- */

function syncFetch() {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({url: String(url), body: options.body});
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return {ok: true, status: 200, json: async () => ({access_token: 'fresh-access-token', expires_in: 3599})};
    }
    if (String(url).includes('searchAnalytics/query')) {
      const window = JSON.parse(options.body);
      const rows = window.startDate >= '2026-11-04'
        ? [{keys: ['https://sample.example/'], clicks: 4, impressions: 120}, {keys: ['https://sample.example/pricing'], clicks: 9, impressions: 300}]
        : [{keys: ['https://sample.example/'], clicks: 12, impressions: 260}, {keys: ['https://sample.example/pricing'], clicks: 9, impressions: 300}];
      return {ok: true, status: 200, json: async () => ({rows})};
    }
    throw new Error('unexpected fetch ' + url);
  };
  return {fetchImpl, calls};
}

test('a sync stores the comparison, keeps the disclaimer and leaks no token', async () => {
  const state = baseState();
  state.search_connections.push({
    id: connectionId,
    website_id: websiteId,
    provider: 'gsc',
    property: 'https://sample.example/',
    property_name: 'sample.example',
    status: 'connected',
    refresh_token_cipher: search.encryptToken(refreshSecret, tokenSecret)
  });
  const {fetchImpl, calls} = syncFetch();
  const handler = createSearchPerformanceHandler({
    db: fakeDb(state),
    user: signedIn,
    env: env(),
    fetchImpl,
    now: () => new Date('2026-12-02T00:00:00Z')
  });
  const response = await handler(event('sync', {method: 'POST', body: {website_id: websiteId, provider: 'gsc'}}));
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.performance.window.currentStart, '2026-11-04');
  assert.equal(body.performance.window.previousEnd, '2026-11-03');
  assert.equal(body.performance.metrics.clicks.losing[0].page, '/');
  assert.equal(body.performance.metrics.clicks.losing[0].delta, -8);
  assert.equal(body.performance.disclaimer, search.DISCLAIMER);
  assert.equal(response.body.includes(refreshSecret), false);
  assert.equal(response.body.includes('fresh-access-token'), false);

  assert.equal(state.search_performance_snapshots.length, 1);
  const snapshot = state.search_performance_snapshots[0];
  assert.equal(snapshot.provider, 'gsc');
  assert.equal(snapshot.window_end, '2026-12-01');
  assert.equal(snapshot.rows.disclaimer, search.DISCLAIMER);
  assert.equal(JSON.stringify(snapshot).includes(refreshSecret), false);

  // The refreshed access token is sealed at rest, never stored as plaintext.
  assert.equal(state.search_connections[0].access_token_cipher.startsWith('v1:'), true);
  assert.equal(JSON.stringify(state.search_connections[0]).includes('fresh-access-token'), false);
  assert.equal(calls.filter(call => call.url.includes('searchAnalytics')).length, 2);
});

test('a revoked grant marks the connection as needing a reconnect', async () => {
  const state = baseState();
  state.search_connections.push({
    id: connectionId,
    website_id: websiteId,
    provider: 'gsc',
    property: 'https://sample.example/',
    status: 'connected',
    refresh_token_cipher: search.encryptToken(refreshSecret, tokenSecret)
  });
  const fetchImpl = async () => ({ok: false, status: 400, json: async () => ({error: 'invalid_grant'})});
  const handler = createSearchPerformanceHandler({db: fakeDb(state), user: signedIn, env: env(), fetchImpl});
  const response = await handler(event('sync', {method: 'POST', body: {website_id: websiteId, provider: 'gsc'}}));
  assert.equal(response.statusCode, 409);
  assert.equal(JSON.parse(response.body).code, 'search_reauth_required');
  assert.equal(state.search_connections[0].status, 'needs_reauth');
  assert.match(state.search_connections[0].last_error, /Reconnect/);
});

test('disconnecting clears the stored tokens', async () => {
  const state = baseState();
  state.search_connections.push({
    id: connectionId,
    website_id: websiteId,
    provider: 'ga4',
    property: 'properties/123',
    status: 'connected',
    refresh_token_cipher: search.encryptToken(refreshSecret, tokenSecret),
    access_token_cipher: search.encryptToken('access', tokenSecret)
  });
  const handler = createSearchPerformanceHandler({db: fakeDb(state), user: signedIn, env: env()});
  const response = await handler(event('disconnect', {method: 'POST', body: {website_id: websiteId, provider: 'ga4'}}));
  assert.equal(response.statusCode, 200);
  assert.equal(state.search_connections[0].status, 'revoked');
  assert.equal(state.search_connections[0].refresh_token_cipher, null);
  assert.equal(state.search_connections[0].access_token_cipher, null);
});

/* ------------------------------ OAuth callback ------------------------------ */

function callbackFetch() {
  return async url => {
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
      return {ok: true, status: 200, json: async () => ({refresh_token: refreshSecret, access_token: 'access-token-value', expires_in: 3599, scope: 'webmasters.readonly'})};
    }
    if (String(url).includes('/webmasters/v3/sites')) {
      return {ok: true, status: 200, json: async () => ({siteEntry: [{siteUrl: 'https://sample.example/', permissionLevel: 'siteOwner'}]})};
    }
    throw new Error('unexpected fetch ' + url);
  };
}

test('the callback rejects an unsigned or expired state without touching Google', async () => {
  let called = false;
  const callback = createGoogleOAuthCallback({
    db: fakeDb(baseState()),
    env: env(),
    fetchImpl: async () => {
      called = true;
      throw new Error('should not be called');
    }
  });
  const response = await callback({queryStringParameters: {code: 'abc', state: 'forged.state'}});
  assert.equal(response.statusCode, 302);
  assert.match(response.headers.Location, /search_error=state/);
  assert.equal(called, false);
});

test('the callback seals the refresh token and returns to the workspace', async () => {
  const state = baseState();
  const now = new Date('2026-12-02T00:00:00Z');
  const signed = search.signState({userId: owner, websiteId, provider: 'gsc'}, stateSecret, now);
  const callback = createGoogleOAuthCallback({
    db: fakeDb(state),
    env: env(),
    fetchImpl: callbackFetch(),
    now: () => now
  });
  const response = await callback({queryStringParameters: {code: 'auth-code', state: signed}});
  assert.equal(response.statusCode, 302);
  assert.match(response.headers.Location, /\/app\/websites\/33333333-3333-4333-8333-333333333333\?search=gsc/);
  assert.match(response.headers.Location, /search_connected=1/);
  assert.equal(response.headers.Location.includes(refreshSecret), false);

  assert.equal(state.search_connections.length, 1);
  const stored = state.search_connections[0];
  assert.equal(stored.user_id, owner);
  assert.equal(stored.provider, 'gsc');
  assert.equal(stored.status, 'connected');
  assert.equal(stored.property, 'https://sample.example/');
  assert.equal(stored.refresh_token_cipher.includes(refreshSecret), false);
  assert.equal(search.decryptToken(stored.refresh_token_cipher, tokenSecret), refreshSecret);
  assert.deepEqual(stored.scopes, ['https://www.googleapis.com/auth/webmasters.readonly']);
});

test('the callback refuses a website that does not belong to the signed-in account', async () => {
  const state = baseState();
  const now = new Date('2026-12-02T00:00:00Z');
  const signed = search.signState({userId: otherOwner, websiteId, provider: 'gsc'}, stateSecret, now);
  const callback = createGoogleOAuthCallback({db: fakeDb(state), env: env(), fetchImpl: callbackFetch(), now: () => now});
  const response = await callback({queryStringParameters: {code: 'auth-code', state: signed}});
  assert.match(response.headers.Location, /search_error=website/);
  assert.equal(state.search_connections.length, 0);
});

/* ------------------------------ schema and wiring ------------------------------ */

test('the migration stores connections and snapshots with service-role-only access', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'database', '30-search-performance.sql'), 'utf8');
  assert.match(sql, /create table if not exists public\.search_connections/);
  assert.match(sql, /create table if not exists public\.search_performance_snapshots/);
  assert.match(sql, /refresh_token_cipher text/);
  assert.match(sql, /alter table public\.search_connections enable row level security/);
  assert.match(sql, /revoke all on public\.search_connections from public, anon, authenticated/);
  assert.match(sql, /grant all on public\.search_connections to service_role/);
  assert.match(sql, /unique \(website_id, provider\)/);
  assert.match(sql, /unique \(website_id, provider, window_end\)/);
});

test('the workspace renders the connection controls and the disclaimer from the server', () => {
  const workspace = fs.readFileSync(path.join(__dirname, '..', 'site', 'assets', 'workspace.js'), 'utf8');
  assert.match(workspace, /const SEARCH_API='\/\.netlify\/functions\/search-performance'/);
  assert.match(workspace, /data-search-connect/);
  assert.match(workspace, /Pages with fewer clicks/);
  assert.match(workspace, /perf\.disclaimer/);
  const dashboard = fs.readFileSync(path.join(__dirname, '..', 'site', 'app', 'dashboard', 'index.html'), 'utf8');
  assert.match(dashboard, /workspace\.js\?v=[0-9a-f]{10}/);
});
