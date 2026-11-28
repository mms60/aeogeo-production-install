'use strict';

const ISSUE_STATUSES = ['new','in_progress','completed','needs_rechecking','resolved','reopened'];
const ISSUE_TRANSITIONS = {
  new: ['in_progress','completed','reopened'],
  in_progress: ['new','completed','reopened'],
  completed: ['needs_rechecking','resolved','reopened'],
  needs_rechecking: ['completed','resolved','reopened'],
  resolved: ['reopened'],
  reopened: ['in_progress','completed']
};

// The workspace does not reimplement any audit or content tool. Each recommendation
// points at the existing product surface that owns the correction workflow.
const TOOL_LINKS = {
  schema_studio: {label:'AI Visibility & Schema Studio',href:'/ai-visibility-schema-studio'},
  robots_generator: {label:'Robots Text Generator',href:'/tools#robots-txt-generator'},
  content_decay: {label:'Content Decay Predictor',href:'/content-decay/'},
  geo_audit: {label:'GEO Audit',href:'/geo-audit/'},
  content_checker: {label:'GEO Content Checker',href:'/tools/geo-content-checker/'},
  // Older imports stored the audit metric id instead of the tool slug.
  schema_validator: {label:'AI Visibility & Schema Studio',href:'/ai-visibility-schema-studio'},
  knowledge_graph: {label:'AI Visibility & Schema Studio',href:'/ai-visibility-schema-studio'},
  eeat_signals: {label:'AI Visibility & Schema Studio',href:'/ai-visibility-schema-studio'},
  ai_bot_access: {label:'Robots Text Generator',href:'/tools#robots-txt-generator'},
  freshness: {label:'Content Decay Predictor',href:'/content-decay/'},
  sitemap_depth: {label:'GEO Audit',href:'/geo-audit/'},
  lsi_keywords: {label:'GEO Audit',href:'/geo-audit/'},
  platform_specificity: {label:'GEO Audit',href:'/geo-audit/'}
};
const FALLBACK_TOOL = {label:'GEO Content Checker',href:'/tools/geo-content-checker/'};

function workspaceEnabled(env = process.env) {
  return String(env.APP_WORKSPACE_ENABLED || '').trim().toLowerCase() === 'true';
}

function toolFor(recommendedTool) {
  return TOOL_LINKS[recommendedTool] || FALLBACK_TOOL;
}

function canTransition(from, to) {
  return Boolean(ISSUE_TRANSITIONS[from]?.includes(to));
}

module.exports = {
  ISSUE_STATUSES,
  ISSUE_TRANSITIONS,
  TOOL_LINKS,
  workspaceEnabled,
  toolFor,
  canTransition
};
