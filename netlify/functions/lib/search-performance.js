'use strict';
const crypto = require('node:crypto');

// Google Search Console and GA4 connections.
//
// Everything in this module is pure or takes its HTTP client as an argument, so
// the workspace tests can exercise the windows, the page deltas, the wording and
// the crypto without Google credentials.
//
// Wording rule: the numbers below describe what Google recorded. Nothing here is
// allowed to say that an edit, a fix or an Action Center item caused a change.
// The disclaimer travels with every payload so the browser never invents its own.

const PROVIDERS = ['gsc', 'ga4'];
const PROVIDER_LABELS = {gsc: 'Google Search Console', ga4: 'Google Analytics 4'};
const PROVIDER_SCOPES = {
  gsc: ['https://www.googleapis.com/auth/webmasters.readonly'],
  ga4: ['https://www.googleapis.com/auth/analytics.readonly']
};
const DISCLAIMER =
  'Search performance is what Google recorded for these two windows. Page changes and declines are ' +
  'observations from the same period; they do not show that an edit, a fix or an Action Center item ' +
  'caused the change.';
const DEFAULT_WINDOW_DAYS = 28;
const MAX_PAGES = 8;
const STATE_MAX_AGE_MS = 10 * 60 * 1000;

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || String(provider || '');
}

function searchConfigurationError(message, code) {
  return Object.assign(new Error(message), {status: 503, code});
}

// Date windows are inclusive Google dates (YYYY-MM-DD). Search Console data for
// today is incomplete, so the current window ends yesterday.
function dateOnly(value) {
  const date = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
    .toISOString()
    .slice(0, 10);
}

function shiftDate(dateString, days) {
  const [year, month, day] = String(dateString).split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}

function windowRange(now = new Date(), days = DEFAULT_WINDOW_DAYS) {
  const length = Math.max(1, Math.floor(Number(days) || DEFAULT_WINDOW_DAYS));
  const currentEnd = shiftDate(dateOnly(now), -1);
  const currentStart = shiftDate(currentEnd, -(length - 1));
  const previousEnd = shiftDate(currentStart, -1);
  const previousStart = shiftDate(previousEnd, -(length - 1));
  return {days: length, currentStart, currentEnd, previousStart, previousEnd};
}

// One page key for both providers: Search Console returns absolute page URLs,
// GA4 returns a page path. Queries and the origin are dropped so the same page
// lines up across both.
function pagePath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://page.invalid');
    return url.pathname || '/';
  } catch {
    return raw;
  }
}

function numberAtLeastZero(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function toPageMap(rows, metric) {
  const map = new Map();
  for (const row of rows || []) {
    const page = pagePath(row?.page ?? row?.path);
    if (!page) continue;
    const value = numberAtLeastZero(row?.[metric]);
    map.set(page, (map.get(page) || 0) + value);
  }
  return map;
}

// Compare two windows page by page. `losing` is every page whose metric went
// down, `gaining` every page whose metric went up; unchanged pages are counted
// but not listed. Numbers are rounded only for display.
function compareMetric({current = [], previous = [], metric = 'clicks', limit = MAX_PAGES} = {}) {
  const before = toPageMap(previous, metric);
  const after = toPageMap(current, metric);
  const pages = new Set([...before.keys(), ...after.keys()]);
  const rows = [...pages].map(page => {
    const now = after.get(page) || 0;
    const then = before.get(page) || 0;
    return {page, current: now, previous: then, delta: now - then};
  });
  const cap = Math.max(1, Math.floor(Number(limit) || MAX_PAGES));
  const losing = rows.filter(row => row.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, cap);
  const gaining = rows.filter(row => row.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, cap);
  const totalCurrent = rows.reduce((sum, row) => sum + row.current, 0);
  const totalPrevious = rows.reduce((sum, row) => sum + row.previous, 0);
  return {
    metric,
    pages: rows.length,
    losing,
    gaining,
    unchanged: rows.filter(row => row.delta === 0).length,
    total: {current: totalCurrent, previous: totalPrevious, delta: totalCurrent - totalPrevious}
  };
}

function metricSet({current = [], previous = [], limit = MAX_PAGES} = {}) {
  return {
    clicks: compareMetric({current, previous, metric: 'clicks', limit}),
    impressions: compareMetric({current, previous, metric: 'impressions', limit}),
    sessions: compareMetric({current, previous, metric: 'sessions', limit})
  };
}

// The payload the workspace renders. The disclaimer is attached here so every
// surface shows the same sentence and none of them can imply a fix caused it.
function performancePayload({provider, property, window, gsc, ga4, fetchedAt = new Date()} = {}) {
  const metrics = metricSet({
    current: [...(gsc?.current || []), ...(ga4?.current || [])],
    previous: [...(gsc?.previous || []), ...(ga4?.previous || [])]
  });
  return {
    provider: provider || null,
    property: property || null,
    window: window || null,
    comparedOn: dateOnly(fetchedAt),
    disclaimer: DISCLAIMER,
    gsc: gsc ? {current: gsc.current || [], previous: gsc.previous || [], metrics: metricSet(gsc)} : null,
    ga4: ga4 ? {current: ga4.current || [], previous: ga4.previous || [], metrics: metricSet(ga4)} : null,
    metrics
  };
}

/* ------------------------------------------------------------------ *
 * Token storage
 *
 * Refresh tokens are long-lived credentials. They are sealed with
 * AES-256-GCM before they reach Postgres, keyed by SEARCH_TOKEN_SECRET, and
 * never leave the server: publicConnection() strips them from every payload.
 * ------------------------------------------------------------------ */

function tokenKey(secret) {
  const value = String(secret || '');
  if (value.length < 32) {
    throw searchConfigurationError(
      'Search performance token storage is not configured. Contact the website owner. Reference: SEARCH_TOKEN_SECRET.',
      'search_token_configuration'
    );
  }
  return crypto.createHash('sha256').update(value).digest();
}

function encryptToken(plaintext, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join(':');
}

function decryptToken(payload, secret) {
  const parts = String(payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(secret), Buffer.from(parts[1], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * OAuth state
 *
 * The callback is a plain browser redirect with no Authorization header, so the
 * account and website travel in an HMAC-signed state that expires in ten
 * minutes. A tampered or replayed state is rejected.
 * ------------------------------------------------------------------ */

function stateKey(secret) {
  const value = String(secret || '');
  if (value.length < 32) {
    throw searchConfigurationError(
      'The Google connection could not be started because its state secret is missing. Contact the website owner. Reference: GOOGLE_OAUTH_STATE_SECRET.',
      'search_state_configuration'
    );
  }
  return value;
}

function signState({userId, websiteId, provider}, secret, now = new Date()) {
  if (!provider || !PROVIDERS.includes(provider)) {
    throw Object.assign(new Error('Unknown search performance provider.'), {status: 400, code: 'invalid_provider'});
  }
  const payload = Buffer.from(JSON.stringify({
    u: userId, w: websiteId, p: provider, t: new Date(now).getTime()
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', stateKey(secret)).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifyState(state, secret, now = new Date(), maxAgeMs = STATE_MAX_AGE_MS) {
  const [payload, signature] = String(state || '').split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', stateKey(secret)).update(payload).digest('base64url');
  const left = Buffer.from(expected), right = Buffer.from(signature);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || !data.u || !data.w || !PROVIDERS.includes(data.p)) return null;
  const issued = Number(data.t);
  if (!Number.isFinite(issued)) return null;
  const age = new Date(now).getTime() - issued;
  if (age > maxAgeMs || age < -60 * 1000) return null;
  return {userId: data.u, websiteId: data.w, provider: data.p};
}

/* ------------------------------------------------------------------ *
 * Google endpoints
 * ------------------------------------------------------------------ */

function siteOrigin(env = {}) {
  const raw = env.PUBLIC_SITE_URL || env.URL || 'https://aeogeosearch.com';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid');
    return url.origin;
  } catch {
    throw searchConfigurationError('The public site address is not configured correctly.', 'site_configuration');
  }
}

function redirectUri(env = {}) {
  return siteOrigin(env) + '/.netlify/functions/google-oauth-callback';
}

function googleAuthUrl({clientId, redirectUri: redirect, state, provider} = {}) {
  const scope = PROVIDER_SCOPES[provider];
  if (!scope) throw Object.assign(new Error('Unknown search performance provider.'), {status: 400, code: 'invalid_provider'});
  if (!clientId || !redirect) {
    throw searchConfigurationError(
      'Google sign-in for search performance is not configured yet. Contact the website owner. Reference: GOOGLE_OAUTH_CLIENT_ID.',
      'google_oauth_configuration'
    );
  }
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirect);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('scope', scope.join(' '));
  url.searchParams.set('state', state);
  return url.href;
}

async function googleJson(response, label) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const status = response.status;
    const error = Object.assign(
      new Error(status === 401 || status === 403
        ? 'Google refused the ' + label + ' request. Reconnect the account to continue.'
        : 'Google could not complete the ' + label + ' request. Please retry.'),
      {status: status === 401 || status === 403 ? 409 : 502,
        code: status === 401 || status === 403 ? 'search_reauth_required' : 'google_api_failed'}
    );
    error.googleStatus = status;
    throw error;
  }
  if (!body || typeof body !== 'object') {
    throw Object.assign(new Error('Google returned an unreadable ' + label + ' response.'), {status: 502, code: 'google_api_failed'});
  }
  return body;
}

async function exchangeCode({fetchImpl = fetch, clientId, clientSecret, code, redirectUri: redirect} = {}) {
  if (!clientId || !clientSecret) {
    throw searchConfigurationError(
      'Google sign-in for search performance is not configured yet. Contact the website owner. Reference: GOOGLE_OAUTH_CLIENT_ID.',
      'google_oauth_configuration'
    );
  }
  const body = new URLSearchParams({
    code: String(code || ''),
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirect
  });
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  return googleJson(response, 'token exchange');
}

async function refreshAccessToken({fetchImpl = fetch, clientId, clientSecret, refreshToken} = {}) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken || ''),
    client_id: clientId,
    client_secret: clientSecret
  });
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: body.toString(),
    signal: AbortSignal.timeout(15000)
  });
  return googleJson(response, 'token refresh');
}

async function listGscSites({fetchImpl = fetch, accessToken} = {}) {
  const response = await fetchImpl('https://www.googleapis.com/webmasters/v3/sites', {
    headers: {Authorization: 'Bearer ' + accessToken},
    signal: AbortSignal.timeout(15000)
  });
  const body = await googleJson(response, 'Search Console site list');
  return (body.siteEntry || [])
    .filter(entry => entry && entry.siteUrl)
    .map(entry => ({property: entry.siteUrl, label: entry.siteUrl, permission: entry.permissionLevel || null}));
}

async function listGa4Properties({fetchImpl = fetch, accessToken} = {}) {
  const response = await fetchImpl('https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200', {
    headers: {Authorization: 'Bearer ' + accessToken},
    signal: AbortSignal.timeout(15000)
  });
  const body = await googleJson(response, 'Analytics property list');
  const properties = [];
  for (const account of body.accountSummaries || []) {
    for (const property of account?.propertySummaries || []) {
      if (!property?.property) continue;
      properties.push({
        property: property.property,
        label: [account.displayName, property.displayName].filter(Boolean).join(' · ') || property.property,
        permission: null
      });
    }
  }
  return properties;
}

async function queryGsc({fetchImpl = fetch, accessToken, property, startDate, endDate, rowLimit = 250} = {}) {
  const endpoint = 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(property) + '/searchAnalytics/query';
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json'},
    body: JSON.stringify({startDate, endDate, dimensions: ['page'], rowLimit, dataState: 'final', type: 'web'}),
    signal: AbortSignal.timeout(20000)
  });
  const body = await googleJson(response, 'Search Console query');
  return parseGscRows(body);
}

async function queryGa4({fetchImpl = fetch, accessToken, property, startDate, endDate, limit = 250} = {}) {
  const endpoint = 'https://analyticsdata.googleapis.com/v1beta/' + String(property).replace(/^\/+/, '') + ':runReport';
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      dateRanges: [{startDate, endDate, name: 'window'}],
      dimensions: [{name: 'pagePath'}],
      metrics: [{name: 'sessions'}, {name: 'engagementRate'}],
      limit
    }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await googleJson(response, 'Analytics report');
  return parseGa4Rows(body);
}

function parseGscRows(payload) {
  return ((payload && payload.rows) || []).map(row => ({
    page: pagePath(row?.keys?.[0]),
    clicks: numberAtLeastZero(row?.clicks),
    impressions: numberAtLeastZero(row?.impressions),
    ctr: numberAtLeastZero(row?.ctr),
    position: numberAtLeastZero(row?.position)
  })).filter(row => row.page);
}

function parseGa4Rows(payload) {
  const headers = ((payload && payload.metricHeaders) || []).map(header => String(header?.name || ''));
  const sessionsAt = headers.indexOf('sessions');
  const engagementAt = headers.indexOf('engagementRate');
  return ((payload && payload.rows) || []).map(row => ({
    page: pagePath(row?.dimensionValues?.[0]?.value),
    sessions: numberAtLeastZero(sessionsAt >= 0 ? row?.metricValues?.[sessionsAt]?.value : 0),
    engagementRate: numberAtLeastZero(engagementAt >= 0 ? row?.metricValues?.[engagementAt]?.value : 0)
  })).filter(row => row.page);
}

// Never returns token material. This is the only shape the browser sees.
function publicConnection(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    provider_label: providerLabel(row.provider),
    property: row.property || null,
    property_name: row.property_name || row.property || null,
    status: row.status || 'connected',
    last_error: row.last_error || null,
    last_synced_at: row.last_synced_at || null,
    connected_at: row.connected_at || null
  };
}

module.exports = {
  PROVIDERS,
  PROVIDER_LABELS,
  PROVIDER_SCOPES,
  DISCLAIMER,
  DEFAULT_WINDOW_DAYS,
  MAX_PAGES,
  STATE_MAX_AGE_MS,
  providerLabel,
  dateOnly,
  shiftDate,
  windowRange,
  pagePath,
  compareMetric,
  metricSet,
  performancePayload,
  encryptToken,
  decryptToken,
  signState,
  verifyState,
  siteOrigin,
  redirectUri,
  googleAuthUrl,
  exchangeCode,
  refreshAccessToken,
  listGscSites,
  listGa4Properties,
  queryGsc,
  queryGa4,
  parseGscRows,
  parseGa4Rows,
  publicConnection
};
