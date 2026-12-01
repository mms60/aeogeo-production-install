'use strict';
// Verification for Action Center issues that were opened by monitoring rather
// than imported from an audit finding.
//
// verifyFinding() compares a fresh crawl with the finding that opened an issue.
// A monitoring issue has no finding, but it does have the evidence that opened
// it: a technical-health code, a content-decay rule, or a page-change snapshot.
// The customer pastes the page they updated, the worker re-crawls that one page,
// and this module asks the same question the opening check asked: does the
// recorded problem still fire?
//
// It returns the same {result, detail} shape as verifyFinding(), so the
// background worker sets verification through the same code path. A check that
// cannot be evaluated is always inconclusive, never "verified": absence of
// evidence is not a fix.

const { technicalSnapshot, findingsFor, CHECKS } = require('./technical-health');
const { analysePage } = require('./content-decay-crawler');
const { analyseScan } = require('./content-decay-analysis');
const { normalizePageUrl } = require('./verification');

const INCONCLUSIVE = 'inconclusive';

// Technical-health evidence names a code (and, for a removed schema type, the
// type). findingsFor() recomputes every current check from the fetched HTML, so
// a code that no longer appears is a passing recheck.
function verifyTechnicalHealth({ evidence, html, pageUrl }) {
  const row = technicalSnapshot({ html, url: pageUrl });
  if (!row) return { result: INCONCLUSIVE, detail: { reason: 'page_not_scanned' } };
  const code = String(evidence.code || '');
  if (!code) return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };

  // A removed schema type is derived from two scans, so it is not in
  // findingsFor(). The stored evidence names the type, which one fresh page can
  // check directly.
  if (code === 'schema_type_removed') {
    const schemaType = String(evidence.schemaType || '');
    if (!schemaType) return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };
    const present = (row.schema_types || []).includes(schemaType);
    return present
      ? { result: 'verified', detail: { reason: 'check_passed', code, schemaType, checked: 1 } }
      : { result: 'still_present', detail: { reason: 'check_still_failing', code, schemaType, checked: 0 } };
  }

  const still = findingsFor(row).find(item => item.code === code
    && (!evidence.schemaType || !item.type || item.type === evidence.schemaType));
  return still
    ? { result: 'still_present', detail: { reason: 'check_still_failing', code, checked: 0 } }
    : { result: 'verified', detail: { reason: 'check_passed', code, checked: 1 } };
}

// Content-decay evidence names the rule code. analysePage() and analyseScan()
// are the same engine the monitoring scan uses, so a rule that no longer fires
// on the pasted page confirms the fix.
function verifyContentDecay({ evidence, html, pageUrl, today }) {
  const code = String(evidence.code || '');
  if (!code) return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };
  let findings = [];
  try {
    const page = analysePage(html, pageUrl);
    findings = analyseScan({ pages: [page], today }).findings || [];
  } catch {
    return { result: INCONCLUSIVE, detail: { reason: 'check_unavailable', code } };
  }
  const still = findings.some(item => item.code === code
    && normalizePageUrl(item.pageUrl) === normalizePageUrl(pageUrl));
  return still
    ? { result: 'still_present', detail: { reason: 'check_still_failing', code, checked: 0 } }
    : { result: 'verified', detail: { reason: 'check_passed', code, checked: 1 } };
}

// Page-change evidence is a review item, not a defect. A successful re-crawl
// proves only that the URL now serves a page, which closes a "removed" item.
// For an added or updated page, neither the page's existence nor a changed
// title shows whether the customer reviewed the change, so those stay
// inconclusive instead of claiming a fix the crawl cannot see.
function verifyPageChange({ evidence, html, pageUrl, affectedUrl }) {
  if (!String(html || '').trim()) {
    return { result: INCONCLUSIVE, detail: { reason: 'page_not_scanned' } };
  }
  const change = String(evidence.change || '');
  if (change === 'removed') {
    const expected = normalizePageUrl(affectedUrl || evidence.url || '');
    const scanned = normalizePageUrl(pageUrl || '');
    if (!expected || !scanned) {
      return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };
    }
    if (expected !== scanned) {
      return {
        result: INCONCLUSIVE,
        detail: { reason: 'wrong_page', expected, scanned, checked: 0 }
      };
    }
    return { result: 'verified', detail: { reason: 'page_restored', checked: 1 } };
  }
  if (change === 'added' || change === 'updated') {
    return {
      result: INCONCLUSIVE,
      detail: { reason: 'change_review_not_verifiable', change, checked: 0 }
    };
  }
  return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };
}

function verifyManualIssue({ issue = {}, html = '', pageUrl = '', today = new Date() } = {}) {
  const evidence = issue?.evidence && typeof issue.evidence === 'object' ? issue.evidence : {};
  const target = pageUrl || evidence.url || issue.page_url || '';
  if (!html || !target) return { result: INCONCLUSIVE, detail: { reason: 'page_not_scanned' } };

  if (evidence.kind === 'page_change') {
    return verifyPageChange({
      evidence,
      html,
      pageUrl: target,
      affectedUrl: evidence.url || issue.page_url || ''
    });
  }

  const tool = String(issue.recommended_tool || '');
  const code = String(evidence.code || '');
  if (tool === 'technical_health' || CHECKS[code]) {
    return verifyTechnicalHealth({ evidence, html, pageUrl: target });
  }
  if (tool === 'content_decay') return verifyContentDecay({ evidence, html, pageUrl: target, today });

  return { result: INCONCLUSIVE, detail: { reason: 'no_stored_evidence' } };
}

module.exports = { verifyManualIssue, verifyTechnicalHealth, verifyContentDecay, verifyPageChange };
