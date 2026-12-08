const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const kbPaths = require('../lib/kb-paths');
const { resolveSourcePolicy } = require('../lib/source-registry');

const CORE_DIR = path.join(__dirname, 'core');
const ONTOLOGY_CONTRACT_FILE = 'ontology-contract.md';
const SOURCE_POLICY_CONTRACT_FILE = 'source-policy-contract.md';
const TASK_FILES = Object.freeze({
  scene_annotation: 'scene-annotation.md',
  character_review: 'character-review.md',
  character_profile: 'character-profile.md',
  dialogue_companion: 'dialogue-companion.md',
  vision_companion: 'vision-companion.md',
  dynamic_character_card: 'dynamic-character-card.md',
  character_inner_starter: 'character-inner-starter.md',
  character_inner_dialogue: 'character-inner-dialogue.md',
  alternate_timeline_start: 'alternate-timeline-start.md',
  alternate_timeline_continue: 'alternate-timeline-continue.md',
  stance_summary: 'stance-summary.md',
  scene_analysis: 'scene-analysis.md',
  hotspot_analysis: 'hotspot-analysis.md',
  face_recognition: 'face-recognition.md',
  evidence_assessment: 'evidence-assessment.md',
  scene_interpretation: 'scene-interpretation.md',
  subtitle_essence_extract: 'subtitle-essence-extract.md',
  subtitle_essence_merge: 'subtitle-essence-merge.md',
  lore_extraction: 'lore-extraction.md',
  recap_episode_tagging: 'recap-episode-tagging.md',
  eval_retrieval_relevance: 'eval-retrieval-relevance.md',
  eval_answer_label: 'eval-answer-label.md',
  eval_answer_judge: 'eval-answer-judge.md',
  eval_spoiler_judge: 'eval-spoiler-judge.md',
  scene_slicing: 'scene-slicing.md',
  show_classifier: 'show-classifier.md',
  module_planner: 'module-planner.md',
  ontology_review: 'ontology-review.md',
  narrative_extraction: 'narrative-extraction.md',
  seed_video_facts: 'seed-video-facts.md',
  seed_knowledge: 'seed-knowledge.md',
  seed_visual_roles: 'seed-visual-roles.md',
});

const coreCache = new Map();

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid prompt configuration JSON: ${filePath}: ${err.message}`);
  }
}

function titleFromShowId(showId) {
  return String(showId || 'unknown-show')
    .split(/[-_]+/)
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function genericShowProfile(showId) {
  return {
    schema_version: 1,
    profile_version: 'generic-v1',
    show_id: showId || 'unknown-show',
    titles: { primary: titleFromShowId(showId), localized: {} },
    genres: [],
    narrative_focus: ['人物目标', '人物关系', '冲突变化', '叙事因果'],
    style: {
      language: '现代中文',
      tone: ['清楚', '克制', '有证据意识'],
      avoid: ['空泛套话', '无证据推断', '把未来剧情写成当前事实'],
    },
    ontology: {
      version: 'generic-ontology-v1',
      entity_types: ['character', 'location', 'object', 'concept'],
      relation_types: [],
      state_dimensions: ['identity', 'goal', 'belief', 'emotion', 'affiliation', 'status'],
      event_types: [],
      modules: {},
    },
    ontology_policy: {
      dynamic_by_season: true,
      require_human_approval: true,
    },
    spoiler_policy: { mode: 'cursor', fail_closed: true },
    knowledge_sources: {},
    character_card: {
      default_labels: ['当前身份', '当前目标', '关键关系', '最近事件'],
      protagonist_labels: ['当前身份', '当前目标', '当前立场', '最近事件'],
    },
  };
}

function loadShowProfile(showId) {
  const normalizedShowId = showId || 'unknown-show';
  const loaded = readJsonSafe(kbPaths.showProfile(normalizedShowId));
  return loaded || genericShowProfile(normalizedShowId);
}

function seasonNumberFromEpisode(episode) {
  const match = /^S(\d{1,3})E\d{1,3}$/i.exec(String(episode || ''));
  return match ? Number(match[1]) : null;
}

function compactLegacySeason(legacy, showId, season) {
  if (!legacy) return null;
  return {
    schema_version: 1,
    state_version: `legacy-${legacy._schema_version || 1}`,
    show_id: showId,
    season,
    label: legacy.season_label_zh || `Season ${season}`,
    narrative_arcs: (legacy.arcs || []).map(arc => ({
      id: arc.id,
      label: arc.label_zh || arc.label || arc.id,
      episode_range: arc.ep_range || null,
    })),
    groups: (legacy.groups || legacy.factions || []).map(group => ({
      id: group.id,
      label: group.label_zh || group.label || group.id,
    })),
    relation_focus: [],
    state_focus: [],
    source: 'legacy_episode_metadata',
  };
}

const ONTOLOGY_LIST_KEYS = Object.freeze([
  'entity_types', 'relation_types', 'state_dimensions', 'event_types',
]);

function uniqueStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(String).filter(Boolean))];
}

function resolveEffectiveOntology(profile, seasonState) {
  const base = profile?.ontology || {};
  const candidateDelta = seasonState?.ontology_delta || {};
  const requireApproval = profile?.ontology_policy?.require_human_approval !== false;
  const delta = requireApproval && candidateDelta.status !== 'approved' ? {} : candidateDelta;
  const modules = {};
  for (const moduleId of new Set([
    ...Object.keys(base.modules || {}),
    ...Object.keys(delta.modules || {}),
  ])) {
    modules[moduleId] = {
      ...(base.modules?.[moduleId] || {}),
      ...(delta.modules?.[moduleId] || {}),
    };
  }
  const effective = {
    version: delta.version || base.version || profile?.profile_version || 'ontology-v1',
    modules,
  };
  for (const key of ONTOLOGY_LIST_KEYS) {
    const removed = new Set(uniqueStrings(delta.remove?.[key]));
    effective[key] = uniqueStrings([
      ...uniqueStrings(base[key]),
      ...uniqueStrings(delta.add?.[key]),
    ]).filter(value => !removed.has(value));
  }
  return effective;
}

function loadSeasonState(showId, season) {
  if (!Number.isInteger(Number(season)) || Number(season) < 1) return null;
  const normalizedShowId = showId || 'unknown-show';
  const normalizedSeason = Number(season);
  const current = readJsonSafe(kbPaths.seasonState(normalizedShowId, normalizedSeason));
  if (current) return current;

  const legacyPath = path.join(kbPaths.seasonsDir(), `${normalizedShowId}.season-${normalizedSeason}.json`);
  return compactLegacySeason(readJsonSafe(legacyPath), normalizedShowId, normalizedSeason);
}

function loadCorePrompt(task) {
  const normalizedTask = String(task || '').replace(/-/g, '_');
  const filename = TASK_FILES[normalizedTask];
  if (!filename) {
    throw new Error(`Unknown prompt task: ${task}. Supported: ${Object.keys(TASK_FILES).join(', ')}`);
  }
  if (!coreCache.has(filename)) {
    coreCache.set(filename, fs.readFileSync(path.join(CORE_DIR, filename), 'utf8').trim());
  }
  return { task: normalizedTask, text: coreCache.get(filename) };
}

function loadOntologyContract() {
  if (!coreCache.has(ONTOLOGY_CONTRACT_FILE)) {
    coreCache.set(
      ONTOLOGY_CONTRACT_FILE,
      fs.readFileSync(path.join(CORE_DIR, ONTOLOGY_CONTRACT_FILE), 'utf8').trim(),
    );
  }
  return coreCache.get(ONTOLOGY_CONTRACT_FILE);
}

function loadSourcePolicyContract() {
  if (!coreCache.has(SOURCE_POLICY_CONTRACT_FILE)) {
    coreCache.set(
      SOURCE_POLICY_CONTRACT_FILE,
      fs.readFileSync(path.join(CORE_DIR, SOURCE_POLICY_CONTRACT_FILE), 'utf8').trim(),
    );
  }
  return coreCache.get(SOURCE_POLICY_CONTRACT_FILE);
}

function compactProfile(profile) {
  return {
    show_id: profile.show_id,
    protagonist_id: profile.protagonist_id || null,
    titles: profile.titles,
    genres: profile.genres || [],
    narrative_focus: profile.narrative_focus || [],
    style: profile.style || {},
    ontology: profile.ontology || {},
    ontology_policy: profile.ontology_policy || {},
    spoiler_policy: profile.spoiler_policy || {},
    character_card: profile.character_card || {},
    trusted_sources: profile.trusted_sources || [],
    knowledge_sources: profile.knowledge_sources || {},
  };
}

function loadShowOverlay(profile) {
  const filename = profile?.prompt_overlay;
  if (!filename) return '';
  if (path.basename(filename) !== filename) {
    throw new Error(`Invalid prompt overlay filename: ${filename}`);
  }
  const overlayPath = path.join(kbPaths.showDir(profile.show_id), filename);
  return fs.existsSync(overlayPath) ? fs.readFileSync(overlayPath, 'utf8').trim() : '';
}

function compactSeasonState(state) {
  if (!state) return null;
  return {
    show_id: state.show_id,
    season: state.season,
    label: state.label,
    narrative_arcs: state.narrative_arcs || [],
    groups: state.groups || [],
    relation_focus: state.relation_focus || [],
    state_focus: state.state_focus || [],
    ontology_delta: state.ontology_delta || {},
    change_review_policy: state.change_review_policy || {},
  };
}

function compilePrompt({
  task, showId, season, episode, cursor, showProfile, seasonState, coreAddendum = '',
} = {}) {
  const core = loadCorePrompt(task);
  const ontologyContract = loadOntologyContract();
  const sourcePolicyContract = loadSourcePolicyContract();
  const profile = showProfile || loadShowProfile(showId);
  const resolvedShowId = profile.show_id || showId || 'unknown-show';
  const resolvedSeason = Number(season) || seasonNumberFromEpisode(episode || cursor);
  const state = seasonState === undefined
    ? loadSeasonState(resolvedShowId, resolvedSeason)
    : seasonState;
  const showOverlay = loadShowOverlay(profile);
  const effectiveOntology = resolveEffectiveOntology(profile, state);
  const effectiveSourcePolicy = resolveSourcePolicy(profile);

  const context = {
    show_profile: compactProfile(profile),
    season_state: compactSeasonState(state),
    effective_ontology: effectiveOntology,
    effective_source_policy: effectiveSourcePolicy,
    runtime_boundary: {
      season: resolvedSeason || null,
      episode: episode || null,
      cursor: cursor || episode || null,
    },
  };
  const contextText = JSON.stringify(context, null, 2);
  const addendumLayer = coreAddendum ? `\n\n${String(coreAddendum).trim()}` : '';
  const overlayLayer = showOverlay ? `\n\n<show_prompt_overlay>\n${showOverlay}\n</show_prompt_overlay>` : '';
  const system = `${core.text}\n\n${ontologyContract}\n\n${sourcePolicyContract}${addendumLayer}${overlayLayer}\n\n<show_runtime_context>\n${contextText}\n</show_runtime_context>`;
  const fingerprint = crypto
    .createHash('sha256')
    .update(`${core.text}\n${ontologyContract}\n${sourcePolicyContract}\n${coreAddendum}\n${showOverlay}\n${profile.profile_version || profile.schema_version || 1}\n${state?.state_version || ''}\n${JSON.stringify(effectiveOntology)}\n${JSON.stringify(effectiveSourcePolicy)}`)
    .digest('hex')
    .slice(0, 16);

  return {
    system,
    ontology: effectiveOntology,
    sourcePolicy: effectiveSourcePolicy,
    metadata: {
      task: core.task,
      show_id: resolvedShowId,
      season: resolvedSeason || null,
      episode: episode || null,
      cursor: cursor || episode || null,
      core_file: TASK_FILES[core.task],
      profile_version: profile.profile_version || null,
      season_state_version: state?.state_version || null,
      ontology_version: effectiveOntology.version,
      fingerprint,
    },
  };
}

module.exports = {
  TASK_FILES,
  compilePrompt,
  loadShowProfile,
  loadSeasonState,
  genericShowProfile,
  resolveEffectiveOntology,
  seasonNumberFromEpisode,
};
