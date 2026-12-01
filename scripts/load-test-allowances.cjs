#!/usr/bin/env node
'use strict';
// Scheduler allowance stress test.
//
// This is a local, deterministic load test of the decision that caps a cron run:
// ten thousand websites are passed through dueWebsites() for each plan, and the
// result must never exceed the run cap, the plan's scan allowance or one active
// scan per website. It does not call Netlify, Supabase or a customer website, so
// it is not a production HTTP load test.
const {performance} = require('node:perf_hooks');
const {dueWebsites, MAX_SCANS_PER_RUN} = require('../netlify/functions/lib/monitoring');

const PLANS = [
  {name: 'starter', scansPerMonth: 2, scansUsed: 0},
  {name: 'professional', scansPerMonth: 6, scansUsed: 3},
  {name: 'agency', scansPerMonth: 20, scansUsed: 19}
];

function websites(count, prefix) {
  return Array.from({length: count}, (_, index) => ({
    id: prefix + '-' + String(index + 1).padStart(5, '0'),
    url: 'https://' + prefix + index + '.example/'
  }));
}

function scansFor(list, daysAgo) {
  const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
  return list.filter((_, index) => index % 4 !== 0).map(site => ({
    website_id: site.id,
    status: 'done',
    created_at: at
  }));
}

function run({count = 10000, log = console.log} = {}) {
  const results = [];
  for (const plan of PLANS) {
    const list = websites(count, plan.name);
    const scans = scansFor(list, 40);
    const started = performance.now();
    const result = dueWebsites({
      websites: list,
      scans,
      scansPerMonth: plan.scansPerMonth,
      scansUsed: plan.scansUsed,
      limit: MAX_SCANS_PER_RUN,
      now: new Date()
    });
    const elapsedMs = performance.now() - started;
    const remaining = Math.max(0, plan.scansPerMonth - plan.scansUsed);
    const valid = result.due.length <= Math.min(MAX_SCANS_PER_RUN, remaining)
      && new Set(result.due.map(item => item.website.id)).size === result.due.length;
    results.push({
      plan: plan.name,
      websites: count,
      scans: scans.length,
      due: result.due.length,
      allowed: Math.min(MAX_SCANS_PER_RUN, remaining),
      elapsedMs: Number(elapsedMs.toFixed(1)),
      valid
    });
    if (!valid) throw new Error('Allowance cap was violated for ' + plan.name + '.');
  }
  const output = {ok: true, mode: 'local scheduler simulation', results};
  log(JSON.stringify(output, null, 2));
  return output;
}

if (require.main === module) {
  const raw = process.argv.find(value => value.startsWith('--websites='));
  const count = raw ? Number(raw.slice(11)) : 10000;
  if (!Number.isInteger(count) || count < 1 || count > 100000) {
    console.error('--websites must be a whole number between 1 and 100000.');
    process.exitCode = 2;
  } else {
    try {
      run({count});
    } catch (error) {
      console.error('allowance load test failed:', error.message);
      process.exitCode = 1;
    }
  }
}

module.exports = {PLANS, websites, scansFor, run};
