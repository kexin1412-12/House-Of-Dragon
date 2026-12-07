const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TASK_FILES,
  compilePrompt,
  loadShowProfile,
  loadSeasonState,
  genericShowProfile,
  resolveEffectiveOntology,
  seasonNumberFromEpisode,
} = require('../prompts/prompt-compiler');

test('loads show profile and season state from the new show-scoped tree', () => {
  const profile = loadShowProfile('house-of-the-dragon');
  const season = loadSeasonState('house-of-the-dragon', 1);

  assert.equal(profile.titles.localized['zh-CN'], '龙之家族');
  assert.equal(profile.ontology.relation_types.includes('succession_claim'), true);
  assert.equal(season.show_id, 'house-of-the-dragon');
  assert.equal(season.season, 1);
  assert.equal(season.change_review_policy.manual_review_required_for.includes('faction_change'), true);
});

test('each show and season resolve an independent effective ontology', () => {
  const profile = genericShowProfile('mystery-show');
  profile.ontology = {
    version: 'mystery-v1',
    entity_types: ['character', 'clue', 'case'],
    relation_types: ['suspects', 'supports', 'contradicts'],
    state_dimensions: ['suspicion', 'alibi_status'],
    event_types: ['clue_discovered', 'alibi_broken'],
    modules: { investigation: { enabled: true }, group_dynamics: { enabled: false } },
  };
  const effective = resolveEffectiveOntology(profile, {
    ontology_delta: {
      status: 'approved',
      version: 'mystery-s02-v1',
      add: { entity_types: ['cold_case'], event_types: ['case_reopened'] },
      remove: { relation_types: ['supports'] },
      modules: { investigation: { tracks_red_herrings: true } },
    },
  });

  assert.equal(effective.version, 'mystery-s02-v1');
  assert.deepEqual(effective.entity_types, ['character', 'clue', 'case', 'cold_case']);
  assert.deepEqual(effective.relation_types, ['suspects', 'contradicts']);
  assert.deepEqual(effective.modules.investigation, { enabled: true, tracks_red_herrings: true });
  assert.equal(effective.modules.group_dynamics.enabled, false);
});

test('unapproved ontology changes do not enter production prompts', () => {
  const profile = genericShowProfile('reviewed-show');
  const effective = resolveEffectiveOntology(profile, {
    ontology_delta: {
      status: 'proposed',
      add: { entity_types: ['unreviewed_secret_type'] },
    },
  });
  assert.equal(effective.entity_types.includes('unreviewed_secret_type'), false);
});

test('compiler keeps stable core before dynamic show and episode context', () => {
  const result = compilePrompt({
    task: 'scene_annotation',
    showId: 'house-of-the-dragon',
    season: 1,
    episode: 'S01E05',
  });

  const coreIndex = result.system.indexOf('镜头标注 Agent');
  const overlayIndex = result.system.indexOf('<show_prompt_overlay>');
  const contextIndex = result.system.indexOf('<show_runtime_context>');
  const titleIndex = result.system.indexOf('龙之家族');
  assert.ok(coreIndex >= 0);
  assert.ok(overlayIndex > coreIndex);
  assert.ok(contextIndex > coreIndex);
  assert.ok(titleIndex > overlayIndex);
  assert.ok(titleIndex < contextIndex);
  assert.equal(result.metadata.episode, 'S01E05');
  assert.equal(result.ontology.version, 'hotd-s01-ontology-v1');
  assert.equal(result.ontology.modules.group_dynamics.enabled, true);
  assert.match(result.metadata.fingerprint, /^[a-f0-9]{16}$/);
});

test('unknown shows get a generic profile instead of a Dragon-family fallback', () => {
  const profile = genericShowProfile('the-office');
  const result = compilePrompt({
    task: 'character_review',
    showId: 'the-office',
    season: 2,
    episode: 'S02E03',
    showProfile: profile,
    seasonState: null,
  });

  assert.equal(profile.titles.primary, 'The Office');
  assert.match(result.system, /人物目标/);
  assert.doesNotMatch(result.system, /龙之家族|坦格利安|第一季第五集/);
  assert.equal(result.metadata.show_id, 'the-office');
});

test('season parser accepts normalized episode cursors', () => {
  assert.equal(seasonNumberFromEpisode('S03E01'), 3);
  assert.equal(seasonNumberFromEpisode('bad'), null);
});

test('missing show metadata fails soft to an unknown generic profile', () => {
  const result = compilePrompt({ task: 'character_profile', seasonState: null });
  assert.equal(result.metadata.show_id, 'unknown-show');
  assert.match(result.system, /Unknown Show/);
});

test('source canon is forbidden and never becomes a prompt source', () => {
  const normal = compilePrompt({
    task: 'scene_analysis',
    showId: 'house-of-the-dragon',
    seasonState: null,
  });
  assert.equal(normal.sourcePolicy.active_canon_layers.includes('source_canon'), false);
  assert.equal(normal.sourcePolicy.canon_layers.source_canon.required, false);
  assert.equal(normal.sourcePolicy.canon_layers.source_canon.forbidden, true);
  assert.match(normal.system, /effective_source_policy/);
});

test('every registered agent task compiles for an unknown show', () => {
  for (const task of Object.keys(TASK_FILES)) {
    const result = compilePrompt({ task, showId: 'new-show', seasonState: null });
    assert.equal(result.metadata.task, task);
    assert.ok(result.system.length > 80, `${task} should have a non-empty core prompt`);
    assert.doesNotMatch(result.system, /龙之家族|House of the Dragon|S01E05/);
  }
});
