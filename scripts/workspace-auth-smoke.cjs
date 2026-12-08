#!/usr/bin/env node
'use strict';

/*
 * Authenticated production smoke for the private workspace.
 *
 * Required:
 *   WORKSPACE_SMOKE_EMAIL      Account email with an imported audit and at least one Action Center item.
 *   WORKSPACE_SMOKE_PASSWORD   That account's password.
 *
 * Optional:
 *   WORKSPACE_SMOKE_BASE_URL   Defaults to https://aeogeosearch.com.
 *   WORKSPACE_SMOKE_TIMEOUT_MS Defaults to 45000.
 *   WORKSPACE_SMOKE_HEADLESS=0 Show the browser instead of running headless.
 *   WORKSPACE_SMOKE_ISSUE_ID   Open this dedicated issue instead of the first Action Center item.
 *   WORKSPACE_SMOKE_MUTATE=1   Opt in to one reversible status change on WORKSPACE_SMOKE_ISSUE_ID.
 *
 * By default this test is read-only: it signs in, opens the dashboard and an
 * Action Center item, and verifies the rendered status and verification
 * controls. It never submits a status change and never starts a verification
 * scan.
 *
 * With WORKSPACE_SMOKE_MUTATE=1 and a dedicated WORKSPACE_SMOKE_ISSUE_ID, it
 * changes the smoke issue's status once, checks that the rendered status
 * updates, then restores the original status. Only New, In progress and
 * Reopened issues are eligible because those transitions do not rewrite the
 * completion date or verification state. Two activity records remain after the
 * run, as they do for any normal status change.
 *
 * Usage:
 *   WORKSPACE_SMOKE_EMAIL=... WORKSPACE_SMOKE_PASSWORD=... npm run smoke:workspace
 *   WORKSPACE_SMOKE_EMAIL=... WORKSPACE_SMOKE_PASSWORD=... \
 *     WORKSPACE_SMOKE_ISSUE_ID=<dedicated-issue-uuid> WORKSPACE_SMOKE_MUTATE=1 \
 *     npm run smoke:workspace
 */

const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const DEFAULT_BASE_URL = 'https://aeogeosearch.com';
const DEFAULT_TIMEOUT_MS = 45000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REVERSIBLE_STATUS = {
  New: { value: 'new', target: { value: 'in_progress', label: 'In progress' } },
  'In progress': { value: 'in_progress', target: { value: 'new', label: 'New' } },
  Reopened: { value: 'reopened', target: { value: 'in_progress', label: 'In progress' } }
};

function usage() {
  console.error('Usage: WORKSPACE_SMOKE_EMAIL=... WORKSPACE_SMOKE_PASSWORD=... node scripts/workspace-auth-smoke.cjs');
  console.error('Optional: WORKSPACE_SMOKE_BASE_URL, WORKSPACE_SMOKE_TIMEOUT_MS, WORKSPACE_SMOKE_HEADLESS=0');
  console.error('Mutation opt-in: WORKSPACE_SMOKE_ISSUE_ID=<uuid> WORKSPACE_SMOKE_MUTATE=1');
  console.error('Use a dedicated account that has at least one imported audit and Action Center item.');
  console.error('Runbook: WORKSPACE-SMOKE-RUNBOOK.md');
}

function requireCredentials() {
  const email = String(process.env.WORKSPACE_SMOKE_EMAIL || '').trim();
  const password = String(process.env.WORKSPACE_SMOKE_PASSWORD || '');
  if (!email || !password) {
    throw new Error('Set WORKSPACE_SMOKE_EMAIL and WORKSPACE_SMOKE_PASSWORD before running the authenticated workspace smoke.');
  }
  return { email, password };
}

function baseOrigin() {
  const raw = String(process.env.WORKSPACE_SMOKE_BASE_URL || DEFAULT_BASE_URL).trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('WORKSPACE_SMOKE_BASE_URL must be a valid HTTPS origin.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('WORKSPACE_SMOKE_BASE_URL must be an HTTPS origin without credentials, query or hash.');
  }
  return url.origin;
}

function timeoutMs() {
  const value = Number(process.env.WORKSPACE_SMOKE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(value) || value < 5000 || value > 180000) {
    throw new Error('WORKSPACE_SMOKE_TIMEOUT_MS must be between 5000 and 180000.');
  }
  return value;
}

function dedicatedIssueId() {
  const id = String(process.env.WORKSPACE_SMOKE_ISSUE_ID || '').trim();
  if (!id) return null;
  if (!UUID.test(id)) throw new Error('WORKSPACE_SMOKE_ISSUE_ID must be a valid issue UUID.');
  return id;
}

function mutateOptIn() {
  return process.env.WORKSPACE_SMOKE_MUTATE === '1';
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

async function dismissCookieBanner(page) {
  const reject = page.locator('[data-cookie-action="reject"]');
  if (await reject.count()) {
    await reject.first().click({ timeout: 1500 }).catch(() => {});
  }
}

async function waitForWorkspace(page, timeout) {
  try {
    await page.locator('#workspace-app:not([hidden])').waitFor({ state: 'visible', timeout });
  } catch {
    const gate = page.locator('#workspace-gate:not([hidden])');
    if (await gate.count()) {
      throw new Error(`The workspace showed a gate instead of the app: ${clean(await gate.innerText())}`);
    }
    throw new Error('The workspace app did not become visible after sign-in.');
  }
  await page.locator('#workspace-view').waitFor({ state: 'visible', timeout });
}

async function signIn(page, { email, password, timeout }) {
  await page.goto('/app/dashboard/', { waitUntil: 'domcontentloaded', timeout });
  await page.waitForURL(url => url.pathname === '/login/', { timeout });
  await dismissCookieBanner(page);

  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('#sign-in').click();

  try {
    await page.waitForURL(url => url.pathname === '/app/dashboard/', { timeout });
  } catch {
    const message = await page.locator('#auth-message').innerText().catch(() => '');
    throw new Error('Sign-in did not reach the workspace.' + (message ? ` The login page said: ${clean(message)}` : ''));
  }
}

async function checkDashboard(page, timeout) {
  await waitForWorkspace(page, timeout);
  await page.locator('#workspace-view h1').waitFor({ state: 'visible', timeout });
  const heading = clean(await page.locator('#workspace-view h1').innerText());
  assert.match(heading, /Your AEO GEO workspace/i, 'dashboard heading is missing');

  const statLabels = (await page.locator('.workspace-stat span').allTextContents()).map(clean);
  for (const label of ['Websites', 'Open action items', 'High priority', 'Completed improvements']) {
    assert.ok(statLabels.includes(label), `dashboard stat "${label}" is missing`);
  }

  await page.locator('#workspace-signout').waitFor({ state: 'visible', timeout });
  const websiteCards = page.locator('.workspace-website-card');
  const websiteCount = await websiteCards.count();
  assert.ok(websiteCount > 0, 'The smoke account has no website workspace. Use an account with an imported audit, or run an audit first.');
  return websiteCount;
}

async function openFirstWebsite(page, timeout) {
  await page.locator('.workspace-website-card').first().click();
  await page.waitForURL(url => url.hash.startsWith('#/website/'), { timeout });
  await waitForWorkspace(page, timeout);
  await page.waitForFunction(() => document.querySelector('#workspace-view')?.textContent?.includes('Action Center'), null, { timeout });
  const issueLinks = page.locator('.workspace-issue');
  const issueCount = await issueLinks.count();
  assert.ok(issueCount > 0, 'The first website has no Action Center items, so the issue flow cannot be checked.');
  return issueCount;
}

async function waitForIssueDetail(page, timeout) {
  await waitForWorkspace(page, timeout);
  await page.locator('#issue-verification').waitFor({ state: 'visible', timeout });
  await page.locator('#workspace-view h1').waitFor({ state: 'visible', timeout });
}

async function openFirstIssue(page, timeout) {
  await page.locator('.workspace-issue').first().click();
  await page.waitForURL(url => url.hash.startsWith('#/issue/'), { timeout });
  await inspectIssue(page, timeout);
}

async function inspectIssue(page, timeout) {
  await waitForIssueDetail(page, timeout);

  const title = clean(await page.locator('#workspace-view h1').innerText());
  assert.ok(title, 'issue detail title is empty');

  const verificationCopy = clean(await page.locator('#issue-verification').innerText());
  assert.ok(verificationCopy, 'issue verification status is empty');

  const status = clean(await page.locator('.workspace-status').first().innerText());
  const details = clean(await page.locator('.workspace-kv').innerText());
  const verified = /Verification\s+Verified/i.test(details);
  const statusOptions = await readStatusOptions(page);
  const statusValues = statusOptions.map(option => option.value);
  const canResolve = ['Completed', 'Needs rechecking'].includes(status) && verified;
  assert.equal(
    statusValues.includes('resolved'),
    canResolve,
    `Resolved was ${statusValues.includes('resolved') ? 'offered' : 'not offered'} for status "${status}" and verification "${verified ? 'Verified' : 'not Verified'}".`
  );

  if (statusOptions.length > 1) {
    const statusSelect = page.locator('#issue-status');
    await statusSelect.selectOption(statusOptions[1].value);
    assert.equal(await statusSelect.inputValue(), statusOptions[1].value, 'The issue status selector did not accept a choice.');
    await statusSelect.selectOption('');
  }

  const verifyButton = page.locator('#issue-verify');
  if (await verifyButton.count()) {
    assert.equal(await verifyButton.first().isEnabled(), true, 'Verify fix is visible but disabled.');
  }

  const message = page.locator('#issue-message');
  if (await message.count()) {
    assert.equal(await message.isVisible(), false, 'The issue detail is showing an error message.');
  }

  assert.equal(await page.locator('#workspace-gate:not([hidden])').count(), 0, 'The workspace gate is visible on the issue detail.');
}

async function openIssueById(page, id, timeout) {
  await page.goto('/app/dashboard/#/issue/' + encodeURIComponent(id), { waitUntil: 'domcontentloaded', timeout });
  await inspectIssue(page, timeout);
}

async function readIssueStatus(page) {
  return clean(await page.locator('.workspace-status').first().innerText());
}

async function readStatusOptions(page) {
  return page.locator('#issue-status option').evaluateAll(options => options.map(option => ({
    value: option.value,
    label: String(option.textContent || '').replace(/\s+/g, ' ').trim()
  })));
}

async function setIssueStatus(page, { value, label }, timeout) {
  const select = page.locator('#issue-status');
  await select.waitFor({ state: 'visible', timeout });
  const options = await readStatusOptions(page);
  assert.ok(options.some(option => option.value === value), `Status "${label}" is not offered on this issue.`);
  await select.selectOption(value);
  await page.locator('#issue-status-form button[type="submit"]').click();
  try {
    await page.waitForFunction(
      expected => (document.querySelector('.workspace-status')?.textContent || '').replace(/\s+/g, ' ').trim() === expected,
      label,
      { timeout }
    );
  } catch {
    const current = await readIssueStatus(page).catch(() => 'unknown');
    const message = await page.locator('#issue-message').innerText().catch(() => '');
    throw new Error(`Expected the UI to show status "${label}" but it showed "${current}".${message ? ` ${clean(message)}` : ''}`);
  }
}

async function reopenIssue(page, issueId, timeout) {
  const expectedHash = '#/issue/' + issueId;
  if (new URL(page.url()).hash === expectedHash) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout });
  } else {
    await page.goto('/app/dashboard/#/issue/' + encodeURIComponent(issueId), { waitUntil: 'domcontentloaded', timeout });
  }
  await inspectIssue(page, timeout);
}

async function restoreIssueStatus(page, issueId, original, timeout) {
  await reopenIssue(page, issueId, timeout);
  const current = await readIssueStatus(page);
  if (current === original.label) return;
  const options = await readStatusOptions(page);
  if (!options.some(option => option.value === original.value)) {
    throw new Error(`Cannot restore status "${original.label}" from "${current}"; that transition is not offered.`);
  }
  await setIssueStatus(page, original, timeout);
}

async function runReversibleStatusCheck(page, issueId, timeout) {
  const originalLabel = await readIssueStatus(page);
  const reversible = REVERSIBLE_STATUS[originalLabel];
  if (!reversible) {
    throw new Error(`The dedicated smoke issue is "${originalLabel}". Use a New, In progress or Reopened issue so the original status can be restored exactly.`);
  }

  let failure = null;
  try {
    await setIssueStatus(page, reversible.target, timeout);
  } catch (error) {
    failure = error;
  }

  try {
    await restoreIssueStatus(page, issueId, { value: reversible.value, label: originalLabel }, timeout);
  } catch (restoreError) {
    throw new Error(`The status restoration failed. Restore the smoke issue manually.${failure ? ` Original failure: ${failure.message}` : ''} Restore failure: ${restoreError.message}`);
  }

  if (failure) throw failure;
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
    return;
  }

  const credentials = requireCredentials();
  const origin = baseOrigin();
  const timeout = timeoutMs();
  const issueId = dedicatedIssueId();
  const mutate = mutateOptIn();
  if (mutate && !issueId) {
    throw new Error('WORKSPACE_SMOKE_MUTATE=1 requires WORKSPACE_SMOKE_ISSUE_ID so the test changes and restores one dedicated issue, not an arbitrary action item.');
  }
  const headless = process.env.WORKSPACE_SMOKE_HEADLESS !== '0';
  const pageErrors = [];
  const apiErrors = [];

  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 1000 },
    ignoreHTTPSErrors: false
  });
  const page = await context.newPage();
  context.setDefaultTimeout(timeout);
  page.on('pageerror', error => pageErrors.push(String(error.message || error)));
  page.on('response', response => {
    if (response.url().includes('/.netlify/functions/workspace-api') && response.status() >= 500) {
      apiErrors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  page.on('requestfailed', request => {
    if (request.url().includes('/.netlify/functions/workspace-api')) {
      apiErrors.push(`request failed ${new URL(request.url()).pathname}: ${request.failure()?.errorText || 'unknown'}`);
    }
  });

  try {
    await signIn(page, { ...credentials, timeout });
    const websiteCount = await checkDashboard(page, timeout);
    let issueCount = null;
    if (issueId) {
      await openIssueById(page, issueId, timeout);
    } else {
      issueCount = await openFirstWebsite(page, timeout);
      await openFirstIssue(page, timeout);
    }
    if (mutate) await runReversibleStatusCheck(page, issueId, timeout);

    assert.deepEqual(pageErrors, [], 'The signed-in pages raised uncaught JavaScript errors.');
    assert.deepEqual(apiErrors, [], 'The workspace API returned server errors during the signed-in flow.');

    console.log(`Authenticated workspace smoke OK: ${origin}`);
    console.log(issueId
      ? `Dashboard loaded; dedicated smoke issue opened (${websiteCount} website${websiteCount === 1 ? '' : 's'} total).`
      : `Dashboard loaded; first website exposed ${issueCount} Action Center item${issueCount === 1 ? '' : 's'} (${websiteCount} website${websiteCount === 1 ? '' : 's'} total).`);
    console.log(mutate
      ? 'Reversible status check passed; the original status was restored. Two activity records remain.'
      : 'Read-only: no status change or verification scan was submitted.');
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  const message = String(error?.message || error);
  if (/Executable doesn't exist|browserType\.launch/i.test(message)) {
    console.error('Workspace authenticated smoke failed: Playwright Chromium is not installed. Run "npx playwright install chromium" and retry.');
  } else {
    console.error(`Workspace authenticated smoke failed: ${message}`);
  }
  process.exitCode = 1;
});
