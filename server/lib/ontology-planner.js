const fs = require('fs');
const path = require('path');
const defaultAi = require('./ai');
const {
  compilePrompt,
  loadShowProfile,
  loadSeasonState,
  resolveEffectiveOntology,
} = require('../prompts/prompt-compiler');

const CATALOG_PATH = path.join(__dirname, '..', 'kb', 'ontology', 'module-catalog.json');

const TAG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'confidence', 'evidence'],
  properties: {
    id: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    evidence: { type: 'array', items: { type: 'string' } },
  },
};

const CLASSIFICATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['show_id', 'genres', 'narrative_patterns', 'excluded_patterns', 'overall_confidence', 'summary'],
  properties: {
    show_id: { type: 'string' },
    genres: { type: 'array', items: TAG_SCHEMA },
    narrative_patterns: { type: 'array', items: TAG_SCHEMA },
    excluded_patterns: { type: 'array', items: TAG_SCHEMA },
    overall_confidence: { type: 'number', minimum: 0, maximum: 1 },
    summary: { type: 'string' },
  },
};

const MODULE_DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['module_id', 'enabled', 'confidence', 'reason', 'evidence'],
  properties: {
    module_id: { type: 'string' },
    enabled: { type: 'boolean' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
  },
};

const MODULE_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['show_id', 'status', 'modules', 'notes'],
  properties: {
    show_id: { type: 'string' },
    status: { type: 'string', enum: ['proposed'] },
    modules: { type: 'array', items: MODULE_DECISION_SCHEMA },
    notes: { type: 'array', items: { type: 'string' } },
  },
};

const ONTOLOGY_CHANGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action', 'target_kind', 'value', 'confidence', 'reason', 'evidence', 'impact'],
  properties: {
    action: { type: 'string', enum: ['add', 'remove', 'enable_module', 'disable_module'] },
    target_kind: {
      type: 'string',
      enum: ['entity_types', 'relation_types', 'state_dimensions', 'event_types', 'module'],
    },
    value: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    impact: { type: 'string' },
  },
};

const ONTOLOGY_REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['show_id', 'status', 'changes', 'insufficient_evidence', 'summary'],
  properties: {
    show_id: { type: 'string' },
    status: { type: 'string', enum: ['proposed'] },
    changes: { type: 'array', items: ONTOLOGY_CHANGE_SCHEMA },
    insufficient_evidence: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
};

function loadModuleCatalog() {
  return JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
}

function compactSourceInput(input = {}) {
  const truncate = (value, max) => String(value || '').slice(0, max);
  return {
    show_id: input.showId,
    season: input.season || null,
    description: truncate(input.description, 12000),
    subtitle_sample: truncate(input.subtitleSample, 30000),
    character_summary: truncate(input.characterSummary, 12000),
    visual_observations: truncate(input.visualObservations, 12000),
  };
}

function promptContext(input) {
  return {
    showId: input.showId,
    season: input.season,
    episode: input.episode,
    cursor: input.episode,
  };
}

async function classifyShow(input, aiClient = defaultAi) {
  const system = compilePrompt({ task: 'show_classifier', ...promptContext(input) }).system;
  const { data, provider, model } = await aiClient.generateStructured({
    task: 'reasoning',
    system,
    messages: [{ role: 'user', content: JSON.stringify(compactSourceInput(input), null, 2) }],
    schema: CLASSIFICATION_SCHEMA,
    schemaName: 'show_classification',
    temperature: 0.1,
    maxTokens: 2200,
  });
  return { ...data, _meta: { provider, model } };
}

function normalizeModulePlan(plan, catalog) {
  const allowed = new Set(catalog.modules.map(module => module.id));
  const byId = new Map();
  for (const decision of plan.modules || []) {
    if (allowed.has(decision.module_id)) byId.set(decision.module_id, decision);
  }
  return {
    ...plan,
    status: 'proposed',
    modules: catalog.modules.map(module => byId.get(module.id) || {
      module_id: module.id,
      enabled: false,
      confidence: 0,
      reason: '模型未提供足够证据，默认不启用',
      evidence: [],
    }),
  };
}

async function planModules(input, classification, aiClient = defaultAi) {
  const catalog = loadModuleCatalog();
  const system = compilePrompt({ task: 'module_planner', ...promptContext(input) }).system;
  const { data, provider, model } = await aiClient.generateStructured({
    task: 'reasoning',
    system,
    messages: [{
      role: 'user',
      content: JSON.stringify({ classification, module_catalog: catalog.modules }, null, 2),
    }],
    schema: MODULE_PLAN_SCHEMA,
    schemaName: 'ontology_module_plan',
    temperature: 0.1,
    maxTokens: 3000,
  });
  return { ...normalizeModulePlan(data, catalog), _meta: { provider, model } };
}

function mergeUnique(target, values) {
  for (const value of values || []) if (!target.includes(value)) target.push(value);
}

function buildOntologyProposal(input, classification, modulePlan, options = {}) {
  const catalog = loadModuleCatalog();
  const threshold = Number.isFinite(options.enableThreshold) ? options.enableThreshold : 0.85;
  const add = { entity_types: [], relation_types: [], state_dimensions: [], event_types: [] };
  const modules = {};
  const evidence = [];
  for (const decision of modulePlan.modules || []) {
    const definition = catalog.modules.find(module => module.id === decision.module_id);
    if (!definition) continue;
    const enabled = decision.enabled === true && decision.confidence >= threshold;
    modules[decision.module_id] = {
      enabled,
      proposed_confidence: decision.confidence,
      proposed_reason: decision.reason,
    };
    if (!enabled) continue;
    for (const key of Object.keys(add)) mergeUnique(add[key], definition.ontology[key]);
    evidence.push(...(decision.evidence || []).map(item => `${decision.module_id}: ${item}`));
  }
  return {
    schema_version: 1,
    proposal_type: 'initial_show_ontology',
    show_id: input.showId,
    season: input.season || null,
    status: 'proposed',
    generated_at: new Date().toISOString(),
    approval_required: true,
    classification,
    module_plan: modulePlan,
    ontology_delta: {
      status: 'proposed',
      version: `${input.showId}-s${String(input.season || 1).padStart(2, '0')}-ontology-proposed-v1`,
      add,
      remove: { entity_types: [], relation_types: [], state_dimensions: [], event_types: [] },
      modules,
      evidence: [...new Set(evidence)],
    },
  };
}

async function reviewOntology(input, observations, aiClient = defaultAi) {
  const profile = loadShowProfile(input.showId);
  const seasonState = loadSeasonState(input.showId, input.season);
  const effectiveOntology = resolveEffectiveOntology(profile, seasonState);
  const system = compilePrompt({ task: 'ontology_review', ...promptContext(input) }).system;
  const { data, provider, model } = await aiClient.generateStructured({
    task: 'reasoning',
    system,
    messages: [{
      role: 'user',
      content: JSON.stringify({ effective_ontology: effectiveOntology, observations }, null, 2),
    }],
    schema: ONTOLOGY_REVIEW_SCHEMA,
    schemaName: 'ontology_review',
    temperature: 0.1,
    maxTokens: 3000,
  });
  return { ...data, status: 'proposed', _meta: { provider, model } };
}

async function createInitialOntologyProposal(input, aiClient = defaultAi, options = {}) {
  const classification = await classifyShow(input, aiClient);
  const modulePlan = await planModules(input, classification, aiClient);
  return buildOntologyProposal(input, classification, modulePlan, options);
}

module.exports = {
  CLASSIFICATION_SCHEMA,
  MODULE_PLAN_SCHEMA,
  ONTOLOGY_REVIEW_SCHEMA,
  loadModuleCatalog,
  classifyShow,
  planModules,
  buildOntologyProposal,
  reviewOntology,
  createInitialOntologyProposal,
};
