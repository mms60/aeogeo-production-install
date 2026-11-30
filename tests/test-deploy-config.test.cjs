'use strict';

// Guards the build-time Supabase repoint used by the separate test deployment.
// The rewrite only ever runs when TEST_DEPLOY=1, so these tests pin both sides:
// the live build must stay byte-identical, and the rewrite must work on a copy
// of the assets while refusing the production project outright.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/apply-test-supabase-config.cjs');

// Kept in sync with the constants in scripts/apply-test-supabase-config.cjs.
const PRODUCTION_URL = 'https://ftwohoenimegsmtliqgz.supabase.co';
const PRODUCTION_PUBLISHABLE = 'sb_publishable_0T08Pe4A0ZvoHD5CXrd1iA_BvUyVxAO';
const PRODUCTION_ANON =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ0d29ob2VuaW1lZ3NtdGxpcWd6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMxNTE1NzAsImV4cCI6MjEwODcyNzU3MH0.Bnlrqk16aMvjccnGolNtdO23JJX_JbeMP68WC2miHVc';

const TEST_URL = 'https://testprojectref.supabase.co';
const TEST_PUBLISHABLE = 'sb_publishable_test_00000000000000000000000000';
const TEST_ANON = 'eyJhbGciOiJIUzI1NiJ9.fake-anon-for-test-deploy.signature';

const DEPLOY_KEYS = [
  'TEST_DEPLOY',
  'TEST_SUPABASE_URL',
  'TEST_SUPABASE_PUBLISHABLE_KEY',
  'TEST_SUPABASE_ANON_KEY'
];

function baseEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of DEPLOY_KEYS) delete env[key];
  return Object.assign(env, overrides);
}

function runScript(script, overrides) {
  return spawnSync(process.execPath, [script], {
    cwd: ROOT,
    env: baseEnv(overrides),
    encoding: 'utf8'
  });
}

// Byte-level fingerprint of a directory: relative path + sha256 of every file.
function manifest(directory) {
  const rows = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        rows.push(path.relative(directory, full).split(path.sep).join('/') + '\0' + hash);
      }
    }
  };
  walk(directory);
  return rows.join('\n');
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

// A throwaway repository holding only the script and a fixture site/ whose
// production references mirror the real assets. The script resolves site/ from
// its own location, so running the copy never touches this repository.
function fixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeogeo-test-deploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(dir, 'scripts/apply-test-supabase-config.cjs'));

  const site = path.join(dir, 'site');
  write(
    path.join(site, 'index.html'),
    "<script>window.SUPABASE_URL='" + PRODUCTION_URL + "';" +
      "window.SUPABASE_KEY='" + PRODUCTION_PUBLISHABLE + "';</script>\n"
  );
  write(
    path.join(site, 'assets/app.js'),
    'const url = "' + PRODUCTION_URL + '";\n' +
      'const legacy = "' + PRODUCTION_ANON + '";\n'
  );
  write(path.join(site, 'data/config.txt'), PRODUCTION_PUBLISHABLE + '\n' + PRODUCTION_ANON + '\n');
  // Not a scanned text extension and not a .js/.html asset: must stay as-is.
  write(path.join(site, 'notes.md'), PRODUCTION_URL + '\n');
  fs.writeFileSync(path.join(site, 'image.png'), Buffer.from('\x89PNG' + PRODUCTION_URL, 'utf8'));

  return { dir, site, script: path.join(dir, 'scripts/apply-test-supabase-config.cjs') };
}

function readableText(directory) {
  const text = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:js|mjs|html|json|txt|xml)$/i.test(entry.name)) text.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(directory);
  return text.join('\n');
}

test('without TEST_DEPLOY the build leaves site/ byte-identical, even with test variables set', () => {
  const before = manifest(path.join(ROOT, 'site'));
  assert.ok(before.length > 0, 'site/ must contain files');

  const plain = runScript(SCRIPT, {});
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /TEST_DEPLOY is not 1; production assets left unchanged\./);

  // A stray test variable alone must not repoint the live build.
  const stray = runScript(SCRIPT, {
    TEST_SUPABASE_URL: TEST_URL,
    TEST_SUPABASE_PUBLISHABLE_KEY: TEST_PUBLISHABLE,
    TEST_SUPABASE_ANON_KEY: TEST_ANON
  });
  assert.equal(stray.status, 0, stray.stderr);
  assert.match(stray.stdout, /production assets left unchanged\./);

  assert.equal(manifest(path.join(ROOT, 'site')), before, 'site/ changed without TEST_DEPLOY=1');
});

test('TEST_DEPLOY=1 refuses the production Supabase URL without writing', t => {
  const { site, script } = fixtureRepo(t);
  const before = manifest(site);

  const result = runScript(script, {
    TEST_DEPLOY: '1',
    TEST_SUPABASE_URL: PRODUCTION_URL,
    TEST_SUPABASE_PUBLISHABLE_KEY: TEST_PUBLISHABLE
  });

  assert.equal(result.status, 1, 'the production project must be rejected');
  assert.match(result.stderr, /TEST_SUPABASE_URL points at the production Supabase project/);
  assert.equal(manifest(site), before, 'assets were written before the URL check');

  // The trailing-slash spelling of the same origin is the same project.
  const slashed = runScript(script, {
    TEST_DEPLOY: '1',
    TEST_SUPABASE_URL: PRODUCTION_URL + '/',
    TEST_SUPABASE_PUBLISHABLE_KEY: TEST_PUBLISHABLE
  });
  assert.equal(slashed.status, 1);
  assert.equal(manifest(site), before);
});

test('TEST_DEPLOY=1 repoints a fake project in a throwaway copy only', t => {
  const realSite = path.join(ROOT, 'site');
  const realBefore = manifest(realSite);
  const { site, script } = fixtureRepo(t);
  const skipped = {
    notes: fs.readFileSync(path.join(site, 'notes.md'), 'utf8'),
    image: fs.readFileSync(path.join(site, 'image.png'))
  };

  const result = runScript(script, {
    TEST_DEPLOY: '1',
    TEST_SUPABASE_URL: TEST_URL,
    TEST_SUPABASE_PUBLISHABLE_KEY: TEST_PUBLISHABLE,
    TEST_SUPABASE_ANON_KEY: TEST_ANON
  });

  assert.equal(result.status, 0, result.stderr);
  const repointed = result.stdout.match(/repointed (\d+) reference\(s\) in (\d+) file\(s\) to (.+?)\.\n$/);
  assert.ok(repointed, 'unexpected output: ' + result.stdout);
  assert.equal(repointed[1], '6', 'url + publishable + anon references in 3 files');
  assert.equal(repointed[2], '3');
  assert.equal(repointed[3], TEST_URL);

  const rewritten = readableText(site);
  for (const production of [PRODUCTION_URL, PRODUCTION_PUBLISHABLE, PRODUCTION_ANON]) {
    assert.ok(!rewritten.includes(production), 'production value left in the test copy: ' + production);
  }
  assert.match(rewritten, new RegExp("window\\.SUPABASE_URL='" + TEST_URL.replace(/[.]/g, '\\.') + "'"));
  assert.ok(rewritten.includes(TEST_PUBLISHABLE));
  assert.ok(rewritten.includes(TEST_ANON));

  // Non-asset extensions are deliberately skipped and keep their bytes.
  assert.equal(fs.readFileSync(path.join(site, 'notes.md'), 'utf8'), skipped.notes);
  assert.deepEqual(fs.readFileSync(path.join(site, 'image.png')), skipped.image);

  // The real repository's assets are untouched by the throwaway run.
  assert.equal(manifest(realSite), realBefore, 'the repository site/ was modified');

  // Re-running on the already-configured copy is a reported no-op, not an error.
  const again = runScript(script, {
    TEST_DEPLOY: '1',
    TEST_SUPABASE_URL: TEST_URL,
    TEST_SUPABASE_PUBLISHABLE_KEY: TEST_PUBLISHABLE,
    TEST_SUPABASE_ANON_KEY: TEST_ANON
  });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /site\/ is already pointed at https:\/\/testprojectref\.supabase\.co; nothing to change\./);
});
