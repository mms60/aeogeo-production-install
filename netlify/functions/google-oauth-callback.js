'use strict';
const {db: defaultDb} = require('./lib/db');
const search = require('./lib/search-performance');
const {configuration} = require('./search-performance');

// Google redirects the browser here, so this endpoint is deliberately public but
// trusts nothing in the query string except an HMAC-signed state that names the
// signed-in account, the website and the provider. Tokens are sealed before they
// are stored and never written to a log or the redirect.
function redirect(location, statusCode = 302) {
  return {statusCode, headers: {Location: location}, body: ''};
}

function workspaceUrl(env, websiteId, provider, extra = '') {
  const base = search.siteOrigin(env) + '/app/websites/' + encodeURIComponent(websiteId) + '?search=' + encodeURIComponent(provider);
  return extra ? base + '&' + extra : base;
}

function createGoogleOAuthCallback({db = defaultDb, env = process.env, fetchImpl = fetch, now = () => new Date()} = {}) {
  const config = configuration(env);
  return async event => {
    const query = event.queryStringParameters || {};
    let state;
    try {
      state = search.verifyState(query.state, config.stateSecret, now());
    } catch (error) {
      console.error('google-oauth-callback', error.code || 'state_unavailable');
      return redirect('/app/dashboard/?search_error=configuration');
    }
    if (!state) return redirect('/app/dashboard/?search_error=state');
    if (query.error) {
      return redirect(workspaceUrl(env, state.websiteId, state.provider, 'search_error=denied'));
    }
    if (!query.code) return redirect(workspaceUrl(env, state.websiteId, state.provider, 'search_error=code'));

    // The state was signed for one owner. Confirm that website still belongs to
    // the account before a refresh token is attached to it.
    let website;
    try {
      const rows = await db('websites?id=eq.' + encodeURIComponent(state.websiteId)
        + '&owner_id=eq.' + encodeURIComponent(state.userId) + '&select=id,name,url,url_host');
      website = rows[0] || null;
    } catch (error) {
      console.error('google-oauth-callback website lookup', error.message);
      return redirect('/app/dashboard/?search_error=database');
    }
    if (!website) return redirect('/app/dashboard/?search_error=website');

    let tokens;
    try {
      tokens = await search.exchangeCode({
        fetchImpl,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        code: query.code,
        redirectUri: search.redirectUri(env)
      });
    } catch (error) {
      console.error('google-oauth-callback token exchange', error.code || error.googleStatus || 'failed');
      return redirect(workspaceUrl(env, website.id, state.provider, 'search_error=exchange'));
    }
    if (!tokens.refresh_token) {
      // Google only returns a refresh token on the first consent for a grant. A
      // repeat connect has to be re-approved with prompt=consent, which the start
      // endpoint requests; without one there is nothing durable to store.
      return redirect(workspaceUrl(env, website.id, state.provider, 'search_error=refresh_token'));
    }

    let accessToken = tokens.access_token || '';
    let expiresAt = null;
    if (accessToken) {
      const expiresIn = Number(tokens.expires_in);
      expiresAt = new Date(now().getTime() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000).toISOString();
    }

    // List the properties now so the customer only has to choose when there is
    // more than one. A failure here is not fatal: the picker asks again.
    let properties = [];
    try {
      properties = state.provider === 'gsc'
        ? await search.listGscSites({fetchImpl, accessToken})
        : await search.listGa4Properties({fetchImpl, accessToken});
    } catch (error) {
      console.error('google-oauth-callback property list', error.code || error.googleStatus || 'failed');
      properties = [];
    }
    const only = properties.length === 1 ? properties[0] : null;

    try {
      await db('search_connections?on_conflict=website_id,provider', {
        method: 'POST',
        headers: {Prefer: 'resolution=merge-duplicates,return=representation'},
        body: {
          user_id: state.userId,
          website_id: website.id,
          provider: state.provider,
          property: only ? only.property : '',
          property_name: only ? only.label : null,
          property_options: properties,
          scopes: search.PROVIDER_SCOPES[state.provider],
          refresh_token_cipher: search.encryptToken(tokens.refresh_token, config.tokenSecret),
          access_token_cipher: accessToken ? search.encryptToken(accessToken, config.tokenSecret) : null,
          access_token_expires_at: expiresAt,
          token_scope: tokens.scope || null,
          status: only ? 'connected' : 'pending_property',
          last_error: null,
          connected_at: now().toISOString(),
          updated_at: now().toISOString()
        }
      });
    } catch (error) {
      console.error('google-oauth-callback store connection', error.code || 'failed');
      return redirect(workspaceUrl(env, website.id, state.provider, 'search_error=store'));
    }

    return redirect(workspaceUrl(env, website.id, state.provider, only ? 'search_connected=1' : 'search_select=1'));
  };
}

exports.handler = createGoogleOAuthCallback();
exports.createGoogleOAuthCallback = createGoogleOAuthCallback;
