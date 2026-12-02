'use strict';
const {db: defaultDb, reply} = require('./lib/db');
const {refreshConnection, configuration, missingConfiguration} = require('./search-performance');

// Daily refresh of connected Search Console and Analytics windows.
//
// The customer no longer has to press "Read latest from Google" to see the
// current window: this scheduled function refreshes every due connection with the
// same refreshConnection path the manual button uses, so the token handling, the
// neutral payload and the stored disclaimer are identical.
//
// Gates: APP_WORKSPACE_ENABLED and SEARCH_REFRESH_ENABLED must both be true.
// Without them the job is a no-op, so enabling the workspace never starts
// Google API calls by itself.
//
// Cost control: one run refreshes at most MAX_CONNECTIONS_PER_RUN connections,
// oldest first, and skips a connection read in the last REFRESH_AFTER_MS so a
// retried or duplicated invocation cannot call Google twice in a day. A failure
// for one account is recorded and never stops the rest of the batch.

const MAX_CONNECTIONS_PER_RUN = 25;
const REFRESH_AFTER_MS = 20 * 60 * 60 * 1000;

function enabled(env = process.env) {
  const on = value => String(value || '').trim().toLowerCase() === 'true';
  return on(env.APP_WORKSPACE_ENABLED) && on(env.SEARCH_REFRESH_ENABLED);
}

// A connection is due when it is connected, has a chosen property and a stored
// refresh token, and was not read within the last twenty hours. Twenty hours
// rather than twenty-four keeps a daily run from slipping a day when Netlify's
// scheduled invocation drifts.
function due(connection, now = new Date()) {
  if (!connection || !connection.id) return false;
  if (connection.status !== 'connected') return false;
  if (!connection.property) return false;
  if (!connection.refresh_token_cipher) return false;
  const last = Date.parse(connection.last_synced_at || '');
  if (!Number.isFinite(last)) return true;
  return new Date(now).getTime() - last >= REFRESH_AFTER_MS;
}

async function dueConnections(database, {now = () => new Date(), limit = MAX_CONNECTIONS_PER_RUN} = {}) {
  const cap = Math.max(1, Math.floor(Number(limit) || MAX_CONNECTIONS_PER_RUN));
  // Ordering by last_synced_at keeps a bounded batch fair: the accounts read
  // longest ago come first, so every connection is refreshed within a few days
  // even when more accounts are connected than one run can cover.
  const rows = await database('search_connections?status=eq.connected&select=id,website_id,provider,property,property_name,status,last_synced_at,refresh_token_cipher&order=last_synced_at.asc.nullsfirst&limit=' + cap * 4);
  return (rows || []).filter(connection => due(connection, now())).slice(0, cap);
}

function createSearchRefreshHandler({db = defaultDb, env = process.env, fetchImpl = fetch, now = () => new Date()} = {}) {
  return async () => {
    if (!enabled(env)) return reply(200, {ok: true, active: false});
    const config = configuration(env);
    const missing = missingConfiguration(config);
    if (missing.length) {
      // The secrets can be absent while the flag is on. Report the names instead
      // of stamping every connection with the same error every day.
      return reply(200, {ok: true, active: true, configured: false, missing});
    }
    let connections;
    try {
      connections = await dueConnections(db, {now, limit: MAX_CONNECTIONS_PER_RUN});
    } catch (error) {
      console.error('search-performance-refresh', error.code || 'lookup_failed');
      return reply(503, {ok: false, active: true, error: 'Search performance connections could not be read.'});
    }
    const result = {ok: true, active: true, configured: true, refreshed: 0, skipped: 0, reauth: 0, failed: 0};
    for (const connection of connections) {
      let website = null;
      try {
        const rows = await db('websites?id=eq.' + encodeURIComponent(connection.website_id) + '&select=id,name,url,url_host');
        website = rows[0] || null;
      } catch (error) {
        website = null;
      }
      if (!website) {
        result.skipped++;
        continue;
      }
      try {
        await refreshConnection({database: db, connection, website, config, fetchImpl, now});
        result.refreshed++;
      } catch (error) {
        if (error?.code === 'search_reauth_required') {
          // accessTokenFor already marked the connection as needing a reconnect.
          result.reauth++;
          continue;
        }
        result.failed++;
        try {
          await db('search_connections?id=eq.' + encodeURIComponent(connection.id), {
            method: 'PATCH',
            body: {
              last_error: String(error?.message || 'The scheduled refresh failed.').slice(0, 500),
              updated_at: now().toISOString()
            }
          });
        } catch (writeError) {
          console.error('search-performance-refresh', 'could not record the failure', writeError.message);
        }
      }
    }
    return reply(200, result);
  };
}

exports.handler = createSearchRefreshHandler();
exports.createSearchRefreshHandler = createSearchRefreshHandler;
exports.enabled = enabled;
exports.due = due;
exports.dueConnections = dueConnections;
exports.MAX_CONNECTIONS_PER_RUN = MAX_CONNECTIONS_PER_RUN;
exports.REFRESH_AFTER_MS = REFRESH_AFTER_MS;
