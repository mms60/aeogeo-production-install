'use strict';
const {db: defaultDb, user: defaultUser, reply, UUID} = require('./lib/db');
const {workspaceEnabled} = require('./lib/workspace');
const search = require('./lib/search-performance');

// Google Search Console and GA4 for the website workspace.
//
// Security shape follows workspace-api: the browser never touches these tables,
// every request is scoped by the authenticated owner, and the service role is the
// only writer. Refresh tokens are sealed before insert and are never returned.
//
// The connector is dormant until GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
// SEARCH_TOKEN_SECRET and GOOGLE_OAUTH_STATE_SECRET are set; until then the
// workspace shows a "not configured" state instead of a broken button.

function configuration(env = process.env) {
  return {
    clientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    tokenSecret: env.SEARCH_TOKEN_SECRET || '',
    stateSecret: env.GOOGLE_OAUTH_STATE_SECRET || ''
  };
}

function missingConfiguration(config) {
  const missing = [];
  if (!config.clientId) missing.push('GOOGLE_OAUTH_CLIENT_ID');
  if (!config.clientSecret) missing.push('GOOGLE_OAUTH_CLIENT_SECRET');
  if (!config.tokenSecret) missing.push('SEARCH_TOKEN_SECRET');
  if (!config.stateSecret) missing.push('GOOGLE_OAUTH_STATE_SECRET');
  return missing;
}

function requestBody(event) {
  try {
    return JSON.parse(event.body || '{}');
  } catch {
    throw Object.assign(new Error('Invalid request body.'), {status: 400, code: 'invalid_body'});
  }
}

function providerFrom(value) {
  const provider = String(value || '');
  if (!search.PROVIDERS.includes(provider)) {
    throw Object.assign(new Error('Choose Google Search Console or Google Analytics 4.'), {status: 400, code: 'invalid_provider'});
  }
  return provider;
}

async function ownedWebsite(database, userId, id) {
  if (!UUID.test(String(id || ''))) {
    throw Object.assign(new Error('Invalid website ID.'), {status: 400, code: 'invalid_website'});
  }
  const [website] = await database('websites?id=eq.' + encodeURIComponent(id) + '&owner_id=eq.' + encodeURIComponent(userId) + '&select=id,name,url,url_host');
  if (!website) throw Object.assign(new Error('Website not found.'), {status: 404, code: 'website_not_found'});
  return website;
}

async function connectionRow(database, websiteId, provider) {
  const rows = await database('search_connections?website_id=eq.' + encodeURIComponent(websiteId)
    + '&provider=eq.' + encodeURIComponent(provider) + '&select=*&limit=1');
  return rows[0] || null;
}

async function connectionRows(database, websiteId) {
  return database('search_connections?website_id=eq.' + encodeURIComponent(websiteId)
    + '&select=id,provider,property,property_name,status,last_error,last_synced_at,connected_at&order=provider.asc');
}

async function latestSnapshot(database, websiteId, provider) {
  const rows = await database('search_performance_snapshots?website_id=eq.' + encodeURIComponent(websiteId)
    + '&provider=eq.' + encodeURIComponent(provider)
    + '&select=id,provider,property,window_start,window_end,compared_start,compared_end,rows,totals,fetched_at&order=fetched_at.desc&limit=1');
  return rows[0] || null;
}

function snapshotFor(snapshot) {
  if (!snapshot) return null;
  return {
    provider: snapshot.provider,
    property: snapshot.property,
    window: {
      currentStart: snapshot.window_start,
      currentEnd: snapshot.window_end,
      previousStart: snapshot.compared_start,
      previousEnd: snapshot.compared_end
    },
    fetchedAt: snapshot.fetched_at,
    disclaimer: search.DISCLAIMER,
    ...(snapshot.rows && typeof snapshot.rows === 'object' ? snapshot.rows : {})
  };
}

async function connectionState(database, userId, query, config) {
  const website = await ownedWebsite(database, userId, query.website_id);
  const missing = missingConfiguration(config);
  let rows = [];
  let snapshots = {gsc: null, ga4: null};
  let latestError = null;
  try {
    rows = await connectionRows(database, website.id);
    const [gsc, ga4] = await Promise.all([
      latestSnapshot(database, website.id, 'gsc').catch(() => null),
      latestSnapshot(database, website.id, 'ga4').catch(() => null)
    ]);
    snapshots = {gsc: snapshotFor(gsc), ga4: snapshotFor(ga4)};
  } catch (error) {
    // Migration 30 not applied yet: degrade to "not connected" rather than fail.
    if (!/does not exist|schema cache/i.test(String(error?.upstreamMessage || error?.message || ''))) throw error;
    latestError = 'The search performance tables are not in the database yet. Apply database/30-search-performance.sql.';
  }
  return {
    website: {id: website.id, name: website.name, url: website.url, url_host: website.url_host},
    configured: missing.length === 0,
    missing,
    ...(latestError ? {schema_notice: latestError} : {}),
    connections: rows.map(search.publicConnection),
    latest: snapshots
  };
}

// Reads the stored refresh token, refreshes the short-lived access token when it
// is close to expiry, and saves the new one. A revoked grant marks the connection
// as needing a reconnect instead of retrying on every page load.
async function accessTokenFor(database, connection, config, {fetchImpl = fetch, now = () => new Date()} = {}) {
  const current = now();
  if (connection.access_token_cipher && connection.access_token_expires_at) {
    const expires = Date.parse(connection.access_token_expires_at);
    if (Number.isFinite(expires) && expires - current.getTime() > 60 * 1000) {
      const cached = search.decryptToken(connection.access_token_cipher, config.tokenSecret);
      if (cached) return cached;
    }
  }
  const refreshToken = search.decryptToken(connection.refresh_token_cipher, config.tokenSecret);
  if (!refreshToken) {
    await markNeedsReauth(database, connection, 'The Google connection needs to be renewed. Reconnect the account.');
    throw Object.assign(new Error('The Google connection needs to be renewed. Reconnect the account.'), {status: 409, code: 'search_reauth_required'});
  }
  let tokens;
  try {
    tokens = await search.refreshAccessToken({
      fetchImpl,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      refreshToken
    });
  } catch (error) {
    // Google answers a revoked or expired grant with 400 invalid_grant, and a
    // missing scope with 401/403. Both mean the customer has to reconnect; a
    // retry without new consent cannot succeed.
    if (error?.code === 'search_reauth_required' || error?.googleStatus === 400) {
      await markNeedsReauth(database, connection, 'Google refused the stored connection. Reconnect the account.');
      throw Object.assign(new Error('The Google connection needs to be renewed. Reconnect the account.'), {status: 409, code: 'search_reauth_required'});
    }
    throw error;
  }
  const expiresIn = Number(tokens.expires_in);
  const expiresAt = new Date(current.getTime() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000).toISOString();
  await database('search_connections?id=eq.' + encodeURIComponent(connection.id), {
    method: 'PATCH',
    body: {
      access_token_cipher: search.encryptToken(tokens.access_token, config.tokenSecret),
      access_token_expires_at: expiresAt,
      updated_at: current.toISOString()
    }
  });
  return tokens.access_token;
}

async function markNeedsReauth(database, connection, message) {
  try {
    await database('search_connections?id=eq.' + encodeURIComponent(connection.id), {
      method: 'PATCH',
      body: {status: 'needs_reauth', last_error: String(message).slice(0, 500), access_token_cipher: null, access_token_expires_at: null, updated_at: new Date().toISOString()}
    });
  } catch (error) {
    console.warn('Could not record the search connection state', connection.id, error.message);
  }
}

function saveConnection(database, websiteId, provider, patch) {
  return database('search_connections?on_conflict=website_id,provider', {
    method: 'POST',
    headers: {Prefer: 'resolution=merge-duplicates,return=representation'},
    body: {website_id: websiteId, provider, ...patch}
  });
}

// Step 1 of the OAuth flow: the browser asks for a consent URL. The account and
// website travel inside a signed, ten-minute state, because Google's redirect
// back to the callback cannot carry an Authorization header.
async function startConnection(database, userId, event, config, {now = () => new Date(), env = process.env} = {}) {
  const missing = missingConfiguration(config);
  if (missing.length) {
    throw Object.assign(new Error('Google connections are not configured yet. Missing: ' + missing.join(', ') + '.'), {status: 503, code: 'google_oauth_configuration'});
  }
  const body = requestBody(event);
  const website = await ownedWebsite(database, userId, body.website_id);
  const provider = providerFrom(body.provider);
  const state = search.signState({userId, websiteId: website.id, provider}, config.stateSecret, now());
  return {
    provider,
    url: search.googleAuthUrl({
      clientId: config.clientId,
      redirectUri: search.redirectUri(env),
      state,
      provider
    })
  };
}

// Step 2: after the callback stored the tokens, the workspace lists the
// properties this grant can actually read and the customer picks one.
async function listProperties(database, userId, query, config, {fetchImpl = fetch} = {}) {
  const provider = providerFrom(query.provider);
  const website = await ownedWebsite(database, userId, query.website_id);
  const connection = await connectionRow(database, website.id, provider);
  if (!connection) throw Object.assign(new Error('Connect ' + search.providerLabel(provider) + ' first.'), {status: 404, code: 'search_not_connected'});
  if (connection.status === 'needs_reauth') {
    throw Object.assign(new Error('The Google connection needs to be renewed. Reconnect the account.'), {status: 409, code: 'search_reauth_required'});
  }
  const accessToken = await accessTokenFor(database, connection, config, {fetchImpl});
  const properties = provider === 'gsc'
    ? await search.listGscSites({fetchImpl, accessToken})
    : await search.listGa4Properties({fetchImpl, accessToken});
  // The property picker's options are remembered so selecting one can be checked
  // without calling Google again.
  await rememberProperties(database, connection.id, properties);
  return {provider, current: connection.property || null, properties};
}

async function selectProperty(database, userId, event, config) {
  const body = requestBody(event);
  const provider = providerFrom(body.provider);
  const website = await ownedWebsite(database, userId, body.website_id);
  const connection = await connectionRow(database, website.id, provider);
  if (!connection) throw Object.assign(new Error('Connect ' + search.providerLabel(provider) + ' first.'), {status: 404, code: 'search_not_connected'});
  const property = String(body.property || '').trim();
  if (!property) throw Object.assign(new Error('Choose a property.'), {status: 400, code: 'property_required'});
  // An empty list means the callback could not read the properties; that is not
  // a reason to reject every choice, so only a known non-empty list is enforced.
  const stored = Array.isArray(connection.property_options) && connection.property_options.length
    ? connection.property_options
    : null;
  // The property must be one Google returned for this grant, so a forged value
  // cannot point the stored token at another customer's data.
  if (stored && !stored.some(option => option.property === property)) {
    throw Object.assign(new Error('That property is not available for this connection. Reload and choose again.'), {status: 400, code: 'invalid_property'});
  }
  const label = stored?.find(option => option.property === property)?.label || property;
  const [saved] = await saveConnection(database, website.id, provider, {
    property,
    property_name: label,
    status: 'connected',
    last_error: null,
    updated_at: new Date().toISOString()
  });
  return {connection: search.publicConnection(saved)};
}

// Read one connected window and save it. Shared by the customer's manual
// refresh and the daily scheduler, so both use the same token handling, the
// same neutral payload and the same stored disclaimer.
async function refreshConnection({database, connection, website, config, fetchImpl = fetch, now = () => new Date()} = {}) {
  const provider = connection.provider;
  if (!connection.property) {
    throw Object.assign(new Error('Choose the ' + search.providerLabel(provider) + ' property to read first.'), {status: 409, code: 'property_required'});
  }
  if (connection.status === 'needs_reauth') {
    throw Object.assign(new Error('The Google connection needs to be renewed. Reconnect the account.'), {status: 409, code: 'search_reauth_required'});
  }
  const accessToken = await accessTokenFor(database, connection, config, {fetchImpl, now});
  const window = search.windowRange(now());
  const args = {
    fetchImpl,
    accessToken,
    property: connection.property,
    startDate: window.currentStart,
    endDate: window.currentEnd
  };
  const previousArgs = {...args, startDate: window.previousStart, endDate: window.previousEnd};
  const current = provider === 'gsc' ? await search.queryGsc(args) : await search.queryGa4(args);
  const previous = provider === 'gsc' ? await search.queryGsc(previousArgs) : await search.queryGa4(previousArgs);
  const payload = search.performancePayload({
    provider,
    property: connection.property,
    window,
    gsc: provider === 'gsc' ? {current, previous} : null,
    ga4: provider === 'ga4' ? {current, previous} : null,
    fetchedAt: now()
  });
  const fetchedAt = now().toISOString();
  const [saved] = await database('search_performance_snapshots?on_conflict=website_id,provider,window_end', {
    method: 'POST',
    headers: {Prefer: 'resolution=merge-duplicates,return=representation'},
    body: {
      website_id: website.id,
      connection_id: connection.id,
      provider,
      property: connection.property,
      window_start: window.currentStart,
      window_end: window.currentEnd,
      compared_start: window.previousStart,
      compared_end: window.previousEnd,
      rows: {
        disclaimer: payload.disclaimer,
        metrics: payload.metrics,
        gsc: payload.gsc,
        ga4: payload.ga4
      },
      totals: payload.metrics ? {clicks: payload.metrics.clicks.total, impressions: payload.metrics.impressions.total} : {},
      fetched_at: fetchedAt
    }
  });
  await database('search_connections?id=eq.' + encodeURIComponent(connection.id), {
    method: 'PATCH',
    body: {status: 'connected', last_error: null, last_synced_at: fetchedAt, updated_at: fetchedAt}
  });
  return {connection: search.publicConnection({...connection, status: 'connected', last_synced_at: fetchedAt}), performance: snapshotFor(saved)};
}

async function syncPerformance(database, userId, event, config, {fetchImpl = fetch, now = () => new Date()} = {}) {
  const body = requestBody(event);
  const provider = providerFrom(body.provider);
  const website = await ownedWebsite(database, userId, body.website_id);
  const connection = await connectionRow(database, website.id, provider);
  if (!connection) throw Object.assign(new Error('Connect ' + search.providerLabel(provider) + ' first.'), {status: 404, code: 'search_not_connected'});
  return refreshConnection({database, connection, website, config, fetchImpl, now});
}

async function disconnect(database, userId, event) {
  const body = requestBody(event);
  const provider = providerFrom(body.provider);
  const website = await ownedWebsite(database, userId, body.website_id);
  const connection = await connectionRow(database, website.id, provider);
  if (!connection) return {disconnected: false, provider};
  await database('search_connections?id=eq.' + encodeURIComponent(connection.id), {
    method: 'PATCH',
    body: {
      status: 'revoked',
      refresh_token_cipher: null,
      access_token_cipher: null,
      access_token_expires_at: null,
      property_options: null,
      last_error: null,
      updated_at: new Date().toISOString()
    }
  });
  return {disconnected: true, provider};
}

// The stored property list is short-lived metadata for the property picker. It
// lets selectProperty reject a forged value without calling Google again.
async function rememberProperties(database, connectionId, properties) {
  await database('search_connections?id=eq.' + encodeURIComponent(connectionId), {
    method: 'PATCH',
    body: {property_options: properties, updated_at: new Date().toISOString()}
  });
}

function createSearchPerformanceHandler({db = defaultDb, user = defaultUser, env = process.env, fetchImpl = fetch, now = () => new Date()} = {}) {
  const config = configuration(env);
  return async event => {
    try {
      if (!workspaceEnabled(env)) {
        return reply(503, {code: 'workspace_disabled', error: 'The website workspace is not enabled yet. Your existing audit reports remain available.'});
      }
      const u = await user(event);
      const method = String(event.httpMethod || 'GET').toUpperCase();
      const action = event.queryStringParameters?.action || 'connections';
      if (method === 'GET' && action === 'connections') {
        return reply(200, await connectionState(db, u.id, event.queryStringParameters || {}, config));
      }
      if (method === 'POST' && action === 'start') {
        return reply(200, await startConnection(db, u.id, event, config, {now, env}));
      }
      if (method === 'GET' && action === 'properties') {
        return reply(200, await listProperties(db, u.id, event.queryStringParameters || {}, config, {fetchImpl}));
      }
      if (method === 'POST' && action === 'select-property') {
        return reply(200, await selectProperty(db, u.id, event, config));
      }
      if (method === 'POST' && action === 'sync') {
        return reply(200, await syncPerformance(db, u.id, event, config, {fetchImpl, now}));
      }
      if (method === 'POST' && action === 'disconnect') {
        return reply(200, await disconnect(db, u.id, event));
      }
      return reply(404, {error: 'Unknown request.'});
    } catch (error) {
      console.error('search-performance', error.status || 'internal', error.code || 'request_failed');
      return reply(error.status || 500, {
        error: error.status ? error.message : 'Search performance could not load. Please retry.',
        code: error.code || undefined
      });
    }
  };
}

exports.handler = createSearchPerformanceHandler();
exports.createSearchPerformanceHandler = createSearchPerformanceHandler;
exports.configuration = configuration;
exports.missingConfiguration = missingConfiguration;
exports.connectionState = connectionState;
exports.startConnection = startConnection;
exports.listProperties = listProperties;
exports.selectProperty = selectProperty;
exports.syncPerformance = syncPerformance;
exports.refreshConnection = refreshConnection;
exports.disconnect = disconnect;
exports.accessTokenFor = accessTokenFor;
exports.rememberProperties = rememberProperties;
