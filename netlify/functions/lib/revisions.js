'use strict';
// Saved revision comparisons for the workspace.
//
// The baseline is the page that produced the issue (or a page the customer
// names on the same website). The submitted side is the updated page, either
// fetched from the site or pasted by the customer. Only visible text is
// compared: scripts, styles and noscript content are not page copy.
const cheerio = require('cheerio');

const MAX_REVISION_TEXT = 120000;
const MAX_WORDS = 4000;

function normalizeText(value) {
  return String(value || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_REVISION_TEXT);
}

function textFromHtml(html) {
  if (!html) return '';
  const $ = cheerio.load(String(html));
  $('script,style,noscript,template,svg').remove();
  return normalizeText($('body').text() || $.root().text());
}

function words(text) {
  const list = normalizeText(text).toLowerCase().match(/[a-z0-9][a-z0-9'’_-]*/g) || [];
  return list.slice(0, MAX_WORDS);
}

function wordCounts(list) {
  const counts = new Map();
  for (const word of list) counts.set(word, (counts.get(word) || 0) + 1);
  return counts;
}

// A multiset difference: repeated words matter, and a moved sentence is not a
// change when the same words remain. Similarity is intersection over union.
function compareTexts(baseline, submitted) {
  const before = words(baseline);
  const after = words(submitted);
  const beforeCounts = wordCounts(before);
  const afterCounts = wordCounts(after);
  const added = [];
  const removed = [];
  let intersection = 0;
  for (const [word, count] of afterCounts) {
    const common = Math.min(count, beforeCounts.get(word) || 0);
    intersection += common;
    if (count > common) added.push({ word, count: count - common });
  }
  for (const [word, count] of beforeCounts) {
    const common = Math.min(count, afterCounts.get(word) || 0);
    if (count > common) removed.push({ word, count: count - common });
  }
  const union = before.length + after.length - intersection;
  const similarity = union > 0 ? intersection / union : 1;
  const changedWords = added.reduce((sum, item) => sum + item.count, 0)
    + removed.reduce((sum, item) => sum + item.count, 0);
  return {
    similarity: Math.max(0, Math.min(1, Number(similarity.toFixed(4)))),
    changedWords,
    baselineWords: before.length,
    submittedWords: after.length,
    added: added.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word)).slice(0, 40),
    removed: removed.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word)).slice(0, 40)
  };
}

function revisionSummary(baseline, submitted) {
  const comparison = compareTexts(baseline, submitted);
  return {
    ...comparison,
    baselineCharacters: normalizeText(baseline).length,
    submittedCharacters: normalizeText(submitted).length
  };
}

module.exports = {
  MAX_REVISION_TEXT,
  normalizeText,
  textFromHtml,
  compareTexts,
  revisionSummary
};
