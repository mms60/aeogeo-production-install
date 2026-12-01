import fs from 'node:fs';

for (const f of ['/workspace/chats/6305de4b1577cd1c4e77ab42/.env.local', '/workspace/chats/6305de4b1577cd1c4e77ab42/.env.test.local']) {
  if (!fs.existsSync(f)) continue;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const SITE = '55a3b7d0-59de-4dc8-9ec2-724310e94d6e';
const ORIGIN = 'https://aeogeosearch-test.netlify.app';
const h = { Authorization: `Bearer ${process.env.NETLIFY_AUTH_TOKEN}` };
const sb = { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` };
const label = process.argv[2] || 'check';

const site = await (await fetch(`https://api.netlify.com/api/v1/sites/${SITE}`, { headers: h })).json();
const pub = site.published_deploy || {};
const deploy = await (await fetch(`https://api.netlify.com/api/v1/deploys/${pub.id}`, { headers: h })).json();

const home = await fetch(`${ORIGIN}/`);
const html = await home.text();
const assetPath = (html.match(/src="?(\/assets\/[^"> ]+\.js[^"> ]*)/) || [])[1];
const asset = assetPath ? await (await fetch(`${ORIGIN}${assetPath}`)).text() : '';

const api = await fetch(`${ORIGIN}/.netlify/functions/workspace-api?action=dashboard`);
const apiBody = (await api.text()).slice(0, 200);

// Page changes are activity rows (`event_type=scan_page_changes`), not a
// `scan_page_changes` table; asking PostgREST for that relation returns 404.
async function head(table, extra = '') {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${table}?select=id${extra}`, {
    method: 'HEAD', headers: { ...sb, Prefer: 'count=exact' }
  });
  return { status: r.status, contentRange: r.headers.get('content-range') };
}
const latestScan = await (await fetch(`${process.env.SUPABASE_URL}/rest/v1/scans?select=id,status,created_at&order=created_at.desc&limit=1`, { headers: sb })).json();

const fns = deploy.available_functions || deploy.functions || [];
console.log(JSON.stringify({
  checkedAt: new Date().toISOString(),
  label,
  published: { id: pub.id, commit: pub.commit_ref || null, branch: pub.branch || null, state: pub.state, published_at: pub.published_at || pub.created_at },
  deployError: pub.error_message || deploy.error_message || null,
  deployFiles: deploy.deploy_files || deploy.summary?.status || null,
  assets: {
    homepageStatus: home.status,
    assetPath,
    testRefInHtml: (html.match(/wmdlsetqrxygleletygl/g) || []).length,
    productionRefInHtml: (html.match(/ftwohoenimegsmtliqgz/g) || []).length,
    testRefInAsset: (asset.match(/wmdlsetqrxygleletygl/g) || []).length,
    productionRefInAsset: (asset.match(/ftwohoenimegsmtliqgz/g) || []).length
  },
  functions: { count: Array.isArray(fns) ? fns.length : (fns && Object.keys(fns).length) || 0, names: Array.isArray(fns) ? fns.map(f => f.n || f.name).slice(0, 6) : Object.keys(fns || {}).slice(0, 6) },
  signedOut: { status: api.status, body: apiBody },
  baseline: { scans: (await head('scans')).contentRange, pageChanges: (await head('activity', '&event_type=eq.scan_page_changes')).contentRange, latestScan: latestScan[0] || null }
}, null, 2));
