#!/usr/bin/env node
'use strict';
// Tracked-file secret audit.
//
// It reads only files already tracked by Git, prints file and line numbers, and
// never prints the matched value. Environment files are not tracked or searched.
// This is a guard against committed credentials, not a replacement for rotating
// a key that was ever exposed.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 2 * 1024 * 1024;
const CHECKS = [
  {name: 'Stripe live secret key', re: /\bsk_live_[A-Za-z0-9]{16,}/},
  {name: 'Stripe restricted live key', re: /\brk_live_[A-Za-z0-9]{16,}/},
  {name: 'Stripe webhook secret', re: /\bwhsec_[A-Za-z0-9]{16,}/},
  {name: 'Supabase secret key', re: /\bsb_secret_[A-Za-z0-9_-]{16,}/},
  {name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/},
  {name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}/},
  {name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/},
  {name: 'Credential in URL', re: /https?:\/\/[^\s/'\":@]+:[^\s/'\",@]{8,}@/}
];
// Test fixtures deliberately use readable sentinels. A real key should not need
// one, so a line that names itself a fixture is not reported.
const FIXTURE = /(?:fixture|not[_-]?real|not-a-key|unit-only|sentinel|placeholder|dummy|example\.com|redacted)/i;

function trackedFiles(root = process.cwd()) {
  const output = execFileSync('git', ['ls-files', '-z'], {cwd: root, encoding: 'buffer'});
  return output.toString('utf8').split('\0').filter(Boolean);
}

function isProbablyText(buffer) {
  return !buffer.includes(0);
}

function audit({root = process.cwd(), files = trackedFiles(root), log = console.log} = {}) {
  const findings = [];
  for (const relative of files) {
    // Environment files are deliberately never read or searched.
    if (/(^|\/)\.env($|\.)/.test(relative)) continue;
    const absolute = path.join(root, relative);
    let buffer;
    try {
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || stat.size > MAX_BYTES) continue;
      buffer = fs.readFileSync(absolute);
    } catch {
      continue;
    }
    if (!isProbablyText(buffer)) continue;
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.length > 4000 || FIXTURE.test(line)) continue;
      for (const check of CHECKS) {
        if (!check.re.test(line)) continue;
        findings.push({file: relative, line: index + 1, kind: check.name});
        break;
      }
    }
  }
  if (findings.length) {
    for (const finding of findings) log(finding.file + ':' + finding.line + '  ' + finding.kind);
    log('');
    log('Found ' + findings.length + ' possible secret(s). Values are not printed. Rotate any real key before removing it from Git history.');
    return {ok: false, findings};
  }
  log('No committed secret patterns found in ' + files.length + ' tracked files.');
  return {ok: true, findings: []};
}

if (require.main === module) {
  try {
    const result = audit();
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error('secret audit could not run:', error.message);
    process.exitCode = 2;
  }
}

module.exports = {CHECKS, FIXTURE, trackedFiles, audit};
