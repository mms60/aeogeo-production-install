import fs from 'node:fs';

// Load .env files without printing values.
for (const f of ['/workspace/chats/6305de4b1577cd1c4e77ab42/.env.local', '/workspace/chats/6305de4b1577cd1c4e77ab42/.env.test.local']) {
  if (!fs.existsSync(f)) continue;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const SITE = '55a3b7d0-59de-4dc8-9ec2-724310e94d6e';
const NKEY = ['MONITORING_ENABLED', 'APP_WORKSPACE_ENABLED', 'TEST_DEPLOY', 'BILLING_TEST_ENABLED', 'PUBLIC_SITE_URL'];
const token = process.env.NETLIFY_AUTH_TOKEN;
const sbUrl = process.env.SUPABASE_URL;
const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const h = { Authorization: `Bearer ${token}` };
const site = await (await fetch(`https://api.netlify.com/api/v1/sites/${SITE}`, { headers: h })).json();

const account = site.account_slug;
const envs = await (await fetch(`https://api.netlify.com/api/v1/accounts/${account}/env?site_id=${SITE}`, { headers: h })).json();
const flags = {};
for (const e of envs) {
  if (!NKEY.includes(e.key)) continue;
  flags[e.key] = { is_secret: e.is_secret, values: e.values.map(v => ({ context: v.context, value: e.is_secret ? '(secret)' : v.value })) };
}

// Page changes are activity rows (`event_type=scan_page_changes`), not a
// `scan_page_changes` table; asking PostgREST for that relation returns 404.
async function count(table, extra = '') {
  const r = await fetch(`${sbUrl}/rest/v1/${table}?select=*${extra}`, {
    headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, Prefer: 'count=exact', Range: '0-0' }
  });
  return { status: r.status, range: r.headers.get('content-range'), row: (await r.json())[0] || null };
}

const scans = await count('scans', '&order=created_at.desc&limit=1');
const changes = await count('activity', '&event_type=eq.scan_page_changes');

console.log(JSON.stringify({
  site: { name: site.name, url: site.url, build_settings_branch: site.build_settings?.repo_branch || null, repo_url: site.repo_url || null },
  published: site.published_deploy && {
    id: site.published_deploy.id, commit: site.published_deploy.commit_ref,
    branch: site.published_deploy.branch, state: site.published_deploy.state,
    published_at: site.published_deploy.published_at || site.published_deploy.created_at
  },
  flags,
  scans: { total: scans.range, latest: scans.row && { id: scans.row.id, status: scans.row.status, created_at: scans.row.created_at } },
  scan_page_changes: { total: changes.range },
  supabase_ref: (sbUrl.match(/https:\/\/([a-z0-9]+)\.supabase\.co/) || [])[1] || null
}, null, 2));
