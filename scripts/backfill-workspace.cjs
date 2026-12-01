#!/usr/bin/env node
'use strict';
// Standalone workspace backfill.
//
// The dashboard import RPC already runs idempotently on load. This script runs
// the same RPC for every existing account, then tags the imported audit rows
// with the build document's explicit `source='import'` value so a historical
// import is distinguishable from an audit run created while the workspace was
// live. It writes only workspace rows derived from completed geo_jobs.
//
// Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Run:
//   node scripts/backfill-workspace.cjs --dry-run
//   node scripts/backfill-workspace.cjs
//
// Nothing is deployed and no customer website is modified.

const {db} = require('../netlify/functions/lib/db');

const PAGE_SIZE = 500;
const TAG_BATCH_SIZE = 100;

function usage(log = console.log) {
  log('Usage: node scripts/backfill-workspace.cjs [--dry-run] [--limit N]');
  log('');
  log('  --dry-run   List the accounts that would be imported, write nothing');
  log('  --limit N   Stop after N accounts (default: all)');
  log('');
  log('Required: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.');
}

function parseArgs(argv) {
  const args = {dryRun: false, limit: Infinity};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--dry-run') args.dryRun = true;
    else if (value === '--help' || value === '-h') args.help = true;
    else if (value === '--limit' || value.startsWith('--limit=')) {
      const raw = value.startsWith('--limit=') ? value.slice(8) : argv[++index];
      const limit = Number(raw);
      if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit must be a positive whole number.');
      args.limit = limit;
    } else {
      throw new Error('Unknown argument: ' + value);
    }
  }
  return args;
}

async function accounts(limit = Infinity, database = db) {
  const rows = [];
  for (let offset = 0; rows.length < limit; offset += PAGE_SIZE) {
    const page = await database('aeogeo_audit_accounts?select=user_id&order=user_id.asc&limit='
      + PAGE_SIZE + '&offset=' + offset);
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows.slice(0, limit).map(row => row.user_id).filter(Boolean);
}

async function tagHistoricalImports(users, database) {
  const websiteIds = [];
  for (let index = 0; index < users.length; index += TAG_BATCH_SIZE) {
    const batch = users.slice(index, index + TAG_BATCH_SIZE);
    const sites = await database('websites?select=id&owner_id=in.(' + batch.join(',') + ')');
    if (Array.isArray(sites)) websiteIds.push(...sites.map(site => site.id).filter(Boolean));
  }
  const uniqueIds = [...new Set(websiteIds)];
  for (let index = 0; index < uniqueIds.length; index += TAG_BATCH_SIZE) {
    const batch = uniqueIds.slice(index, index + TAG_BATCH_SIZE);
    await database('audit_runs?source=in.(geo_audit_free,geo_audit_paid)&website_id=in.(' + batch.join(',') + ')', {
      method: 'PATCH',
      headers: {Prefer: 'return=minimal'},
      body: {source: 'import'}
    });
  }
}

async function backfill({dryRun = false, limit = Infinity, database = db, log = console.log} = {}) {
  const users = await accounts(limit, database);
  const result = {accounts: users.length, imported: 0, skipped: 0, failed: 0, dryRun};
  const processed = [];
  for (const userId of users) {
    if (dryRun) {
      log('would import ' + userId);
      continue;
    }
    try {
      const imported = await database('rpc/workspace_import_completed_jobs', {
        method: 'POST',
        body: {p_user: userId}
      });
      const audits = Number(imported?.auditsImported) || 0;
      result.imported += audits;
      if (!audits) result.skipped += 1;
      processed.push(userId);
    } catch (error) {
      result.failed += 1;
      log('import failed for ' + userId + ': ' + error.message);
    }
  }
  if (!dryRun && processed.length) {
    // Tag only the accounts this run actually processed, so --limit leaves the
    // historical rows for every other account untouched.
    await tagHistoricalImports(processed, database);
  }
  log(JSON.stringify(result));
  return result;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      usage();
    } else {
      backfill(args).catch(error => {
        console.error('workspace backfill failed:', error.message);
        process.exitCode = 2;
      });
    }
  } catch (error) {
    console.error(error.message);
    usage(console.error);
    process.exitCode = 2;
  }
}

module.exports = {accounts, backfill};
