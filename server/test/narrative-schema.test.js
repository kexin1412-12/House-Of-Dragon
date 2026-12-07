const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EVENT_SCHEMA,
  RELATION_SCHEMA,
  STATE_SCHEMA,
  KNOWLEDGE_CHANGESET_SCHEMA,
  buildNarrativeSchemas,
  assertOntologyValue,
  assertEvent,
  assertRelation,
  assertState,
} = require('../lib/narrative-schema');

const evidence = [{
  kind: 'subtitle',
  source_id: 'video-1',
  scene_id: 's001',
  start_time: 10,
  end_time: 12,
  quote: 'I accept.',
}];
const point = { episode: 'S01E01', scene_id: 's001', time: 10 };

test('generic schemas are strict and compose into one changeset', () => {
  assert.equal(EVENT_SCHEMA.additionalProperties, false);
  assert.equal(RELATION_SCHEMA.additionalProperties, false);
  assert.equal(STATE_SCHEMA.additionalProperties, false);
  assert.equal(KNOWLEDGE_CHANGESET_SCHEMA.properties.events.items, EVENT_SCHEMA);
  assert.equal(KNOWLEDGE_CHANGESET_SCHEMA.properties.relations.items, RELATION_SCHEMA);
  assert.equal(KNOWLEDGE_CHANGESET_SCHEMA.properties.states.items, STATE_SCHEMA);
});

test('show ontology constrains generated entity, relation, event and state vocabulary', () => {
  const ontology = {
    version: 'mystery-v1',
    entity_types: ['character', 'clue'],
    relation_types: ['suspects'],
    event_types: ['clue_discovered'],
    state_dimensions: ['suspicion'],
  };
  const schemas = buildNarrativeSchemas(ontology);
  assert.deepEqual(schemas.entity.properties.type.enum, ['character', 'clue']);
  assert.deepEqual(schemas.relation.properties.type.enum, ['suspects']);
  assert.deepEqual(schemas.event.properties.type.enum, ['clue_discovered']);
  assert.deepEqual(schemas.state.properties.dimension.enum, ['suspicion']);
  assert.deepEqual(schemas.event.properties.ontology_version.enum, ['mystery-v1']);
  assert.throws(
    () => assertOntologyValue({ type: 'faction', ontology_version: 'mystery-v1' }, 'entity', ontology),
    /entity\.type/,
  );
  assert.equal(
    assertOntologyValue({ type: 'clue', ontology_version: 'mystery-v1' }, 'entity', ontology).type,
    'clue',
  );
});

test('event contract separates occurrence, evidence and review status', () => {
  const event = {
    event_id: 'evt-1', show_id: 'show', video_id: 'video-1', type: 'decision',
    label: '接受提议', summary: '角色公开接受提议', subject_ids: ['char-a'],
    object_ids: ['proposal-1'], happened_at: point, evidence_refs: evidence,
    confidence: 0.94, status: 'proposed', ontology_version: 'show-v1', attributes: [],
  };
  assert.equal(assertEvent(event), event);
});

test('relation and state contracts represent temporal changes caused by events', () => {
  const relation = {
    relation_id: 'rel-1', show_id: 'show', source_entity_id: 'char-a',
    target_entity_id: 'group-a', type: 'affiliation', label: '加入', directed: true,
    valid_from: point, valid_to: null, caused_by_event_ids: ['evt-1'],
    evidence_refs: evidence, confidence: 0.91, status: 'approved',
    ontology_version: 'show-v1', attributes: [],
  };
  const state = {
    state_id: 'state-1', show_id: 'show', entity_id: 'char-a', dimension: 'affiliation',
    value: 'group-a', valid_from: point, valid_to: null, caused_by_event_ids: ['evt-1'],
    evidence_refs: evidence, confidence: 0.91, status: 'approved',
    ontology_version: 'show-v1', attributes: [],
  };
  assert.equal(assertRelation(relation), relation);
  assert.equal(assertState(state), state);
});

test('validators reject confidence and status outside the review contract', () => {
  assert.throws(() => assertEvent({ show_id: 'show', confidence: 1.2, status: 'approved', evidence_refs: [] }), /confidence/);
  assert.throws(() => assertState({ show_id: 'show', confidence: 0.5, status: 'auto', evidence_refs: [] }), /status/);
});

const narrative = require('../lib/narrative-schema');

test('revealLte compares episode then second, null t counts as 0', () => {
  const { revealLte } = narrative;
  assert.equal(revealLte({ episode: 'S01E05', t: 10 }, { episode: 'S01E05', t: 10 }), true);
  assert.equal(revealLte({ episode: 'S01E05', t: 11 }, { episode: 'S01E05', t: 10 }), false);
  assert.equal(revealLte({ episode: 'S01E04', t: 3000 }, { episode: 'S01E05', t: 0 }), true);
  assert.equal(revealLte({ episode: 'S01E08', t: null }, { episode: 'S01E05', t: 3500 }), false);
});

test('narrative contract constants and extraction schema', () => {
  assert.deepEqual(narrative.LINK_SIGNATURES.contradicts, ['claim', 'claim']);
  assert.deepEqual(narrative.LINK_SIGNATURES.causes, ['event', 'event']);
  assert.deepEqual(narrative.NARRATIVE_ENUMS.CLAIM_TYPE, ['observed', 'stated', 'inferred', 'world_rule']);
  assert.deepEqual(narrative.NARRATIVE_ENUMS.PARTICIPANT_ROLE, ['actor', 'target', 'witness']);
  assert.deepEqual(narrative.NARRATIVE_ENUMS.EVIDENCE_PRECISION, ['exact', 'approx']);
  assert.deepEqual(narrative.EXTRACTION_SCHEMA.required, ['claims', 'beliefs', 'questions']);
  assert.equal(narrative.EXTRACTION_SCHEMA.additionalProperties, false);
});
