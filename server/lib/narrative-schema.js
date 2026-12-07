/**
 * Show-agnostic narrative knowledge contracts.
 *
 * Event says "what happened", Relation says "how two entities are connected",
 * and State says "what is true for one entity during a time range". Show-specific
 * vocabulary belongs in Show Profile ontology; it does not change these shapes.
 */

const RECORD_STATUS = Object.freeze(['proposed', 'approved', 'rejected']);
const EVIDENCE_KIND = Object.freeze(['subtitle', 'visual', 'audio', 'knowledge_base', 'human']);

const EVIDENCE_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'source_id', 'scene_id', 'start_time', 'end_time', 'quote'],
  properties: {
    kind: { type: 'string', enum: EVIDENCE_KIND },
    source_id: { type: 'string' },
    scene_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    start_time: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    end_time: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    quote: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const TEMPORAL_POINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['episode', 'scene_id', 'time'],
  properties: {
    episode: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    scene_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    time: { anyOf: [{ type: 'number' }, { type: 'null' }] },
  },
};

const ATTRIBUTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'value'],
  properties: {
    key: { type: 'string' },
    value: { type: 'string' },
  },
};

const ENTITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'entity_id', 'show_id', 'type', 'label', 'aliases', 'evidence_refs',
    'confidence', 'status', 'ontology_version', 'attributes',
  ],
  properties: {
    entity_id: { type: 'string' },
    show_id: { type: 'string' },
    type: { type: 'string' },
    label: { type: 'string' },
    aliases: { type: 'array', items: { type: 'string' } },
    evidence_refs: { type: 'array', items: EVIDENCE_REF_SCHEMA },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    status: { type: 'string', enum: RECORD_STATUS },
    ontology_version: { type: 'string' },
    attributes: { type: 'array', items: ATTRIBUTE_SCHEMA },
  },
};

const EVENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'event_id', 'show_id', 'video_id', 'type', 'label', 'summary',
    'subject_ids', 'object_ids', 'happened_at', 'evidence_refs',
    'confidence', 'status', 'ontology_version', 'attributes',
  ],
  properties: {
    event_id: { type: 'string' },
    show_id: { type: 'string' },
    video_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    type: { type: 'string' },
    label: { type: 'string' },
    summary: { type: 'string' },
    subject_ids: { type: 'array', items: { type: 'string' } },
    object_ids: { type: 'array', items: { type: 'string' } },
    happened_at: TEMPORAL_POINT_SCHEMA,
    evidence_refs: { type: 'array', items: EVIDENCE_REF_SCHEMA },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    status: { type: 'string', enum: RECORD_STATUS },
    ontology_version: { type: 'string' },
    attributes: { type: 'array', items: ATTRIBUTE_SCHEMA },
  },
};

const RELATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'relation_id', 'show_id', 'source_entity_id', 'target_entity_id',
    'type', 'label', 'directed', 'valid_from', 'valid_to', 'caused_by_event_ids',
    'evidence_refs', 'confidence', 'status', 'ontology_version', 'attributes',
  ],
  properties: {
    relation_id: { type: 'string' },
    show_id: { type: 'string' },
    source_entity_id: { type: 'string' },
    target_entity_id: { type: 'string' },
    type: { type: 'string' },
    label: { type: 'string' },
    directed: { type: 'boolean' },
    valid_from: TEMPORAL_POINT_SCHEMA,
    valid_to: { anyOf: [TEMPORAL_POINT_SCHEMA, { type: 'null' }] },
    caused_by_event_ids: { type: 'array', items: { type: 'string' } },
    evidence_refs: { type: 'array', items: EVIDENCE_REF_SCHEMA },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    status: { type: 'string', enum: RECORD_STATUS },
    ontology_version: { type: 'string' },
    attributes: { type: 'array', items: ATTRIBUTE_SCHEMA },
  },
};

const STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'state_id', 'show_id', 'entity_id', 'dimension', 'value', 'valid_from',
    'valid_to', 'caused_by_event_ids', 'evidence_refs', 'confidence', 'status',
    'ontology_version', 'attributes',
  ],
  properties: {
    state_id: { type: 'string' },
    show_id: { type: 'string' },
    entity_id: { type: 'string' },
    dimension: { type: 'string' },
    value: { type: 'string' },
    valid_from: TEMPORAL_POINT_SCHEMA,
    valid_to: { anyOf: [TEMPORAL_POINT_SCHEMA, { type: 'null' }] },
    caused_by_event_ids: { type: 'array', items: { type: 'string' } },
    evidence_refs: { type: 'array', items: EVIDENCE_REF_SCHEMA },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    status: { type: 'string', enum: RECORD_STATUS },
    ontology_version: { type: 'string' },
    attributes: { type: 'array', items: ATTRIBUTE_SCHEMA },
  },
};

const KNOWLEDGE_CHANGESET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['events', 'relations', 'states'],
  properties: {
    events: { type: 'array', items: EVENT_SCHEMA },
    relations: { type: 'array', items: RELATION_SCHEMA },
    states: { type: 'array', items: STATE_SCHEMA },
  },
};

function cloneSchema(value) {
  return JSON.parse(JSON.stringify(value));
}

function constrainString(schema, property, allowedValues) {
  const values = [...new Set((allowedValues || []).map(String).filter(Boolean))];
  if (values.length > 0) schema.properties[property].enum = values;
}

function buildNarrativeSchemas(ontology = {}) {
  const entity = cloneSchema(ENTITY_SCHEMA);
  const event = cloneSchema(EVENT_SCHEMA);
  const relation = cloneSchema(RELATION_SCHEMA);
  const state = cloneSchema(STATE_SCHEMA);
  constrainString(entity, 'type', ontology.entity_types);
  constrainString(event, 'type', ontology.event_types);
  constrainString(relation, 'type', ontology.relation_types);
  constrainString(state, 'dimension', ontology.state_dimensions);
  if (ontology.version) {
    for (const schema of [entity, event, relation, state]) {
      schema.properties.ontology_version.enum = [ontology.version];
    }
  }
  return {
    entity,
    event,
    relation,
    state,
    changeset: {
      type: 'object',
      additionalProperties: false,
      required: ['entities', 'events', 'relations', 'states'],
      properties: {
        entities: { type: 'array', items: entity },
        events: { type: 'array', items: event },
        relations: { type: 'array', items: relation },
        states: { type: 'array', items: state },
      },
    },
  };
}

function assertOntologyValue(record, kind, ontology = {}) {
  const rules = {
    entity: ['type', 'entity_types'],
    event: ['type', 'event_types'],
    relation: ['type', 'relation_types'],
    state: ['dimension', 'state_dimensions'],
  };
  const [property, ontologyKey] = rules[kind] || [];
  if (!property) throw new TypeError(`Unknown ontology record kind: ${kind}`);
  const allowed = ontology[ontologyKey] || [];
  if (allowed.length > 0 && !allowed.includes(record[property])) {
    throw new TypeError(`${kind}.${property} must be one of: ${allowed.join(', ')}`);
  }
  if (ontology.version && record.ontology_version !== ontology.version) {
    throw new TypeError(`${kind}.ontology_version must equal ${ontology.version}`);
  }
  return record;
}

function assertBaseRecord(record, kind) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError(`${kind} must be an object`);
  }
  if (!record.show_id) throw new TypeError(`${kind}.show_id is required`);
  if (!Number.isFinite(record.confidence) || record.confidence < 0 || record.confidence > 1) {
    throw new TypeError(`${kind}.confidence must be between 0 and 1`);
  }
  if (!RECORD_STATUS.includes(record.status)) {
    throw new TypeError(`${kind}.status must be one of: ${RECORD_STATUS.join(', ')}`);
  }
  if (!Array.isArray(record.evidence_refs)) {
    throw new TypeError(`${kind}.evidence_refs must be an array`);
  }
  return record;
}

function assertEvent(record) {
  assertBaseRecord(record, 'event');
  if (!record.event_id || !record.type || !record.label) throw new TypeError('event id, type and label are required');
  return record;
}

function assertEntity(record) {
  assertBaseRecord(record, 'entity');
  if (!record.entity_id || !record.type || !record.label) throw new TypeError('entity id, type and label are required');
  return record;
}

function assertRelation(record) {
  assertBaseRecord(record, 'relation');
  if (!record.relation_id || !record.source_entity_id || !record.target_entity_id || !record.type) {
    throw new TypeError('relation id, endpoints and type are required');
  }
  return record;
}

function assertState(record) {
  assertBaseRecord(record, 'state');
  if (!record.state_id || !record.entity_id || !record.dimension || typeof record.value !== 'string') {
    throw new TypeError('state id, entity, dimension and string value are required');
  }
  return record;
}

module.exports = {
  RECORD_STATUS,
  EVIDENCE_KIND,
  EVIDENCE_REF_SCHEMA,
  TEMPORAL_POINT_SCHEMA,
  ENTITY_SCHEMA,
  EVENT_SCHEMA,
  RELATION_SCHEMA,
  STATE_SCHEMA,
  KNOWLEDGE_CHANGESET_SCHEMA,
  buildNarrativeSchemas,
  assertOntologyValue,
  assertEntity,
  assertEvent,
  assertRelation,
  assertState,
};

// ---------------------------------------------------------------------------
// Narrative layer contract (per-episode narrative.json)
// Reveal time shape: { episode: 'S01E05', t: <seconds> }; t may be null only
// for a truth reveal in a later episode (treated as second 0 of that episode).
// ---------------------------------------------------------------------------
const { epToNum } = require('./retrieval/temporal-filter');

const NARRATIVE_ENUMS = Object.freeze({
  CLAIM_TYPE: Object.freeze(['observed', 'stated', 'inferred', 'world_rule']),
  LINK_TYPE: Object.freeze(['causes', 'possibly_causes', 'follows', 'setup_payoff', 'contradicts']),
  BELIEF_ATTITUDE: Object.freeze(['knows', 'believes', 'suspects', 'denies', 'unknown']),
  BELIEF_VIA: Object.freeze(['saw', 'told', 'overheard', 'inferred']),
  QUESTION_STATUS: Object.freeze(['open', 'conflicting', 'answered']),
  RECORD_SOURCE: Object.freeze(['legacy', 'model', 'human']),
  PARTICIPANT_ROLE: Object.freeze(['actor', 'target', 'witness']),
  VALENCE: Object.freeze(['positive', 'negative', 'complex']),
  EVIDENCE_PRECISION: Object.freeze(['exact', 'approx']),
});

const LINK_SIGNATURES = Object.freeze({
  causes: Object.freeze(['event', 'event']),
  possibly_causes: Object.freeze(['event', 'event']),
  follows: Object.freeze(['event', 'event']),
  setup_payoff: Object.freeze(['event', 'event']),
  contradicts: Object.freeze(['claim', 'claim']),
});

// a <= b on (episode, t). Unparseable episodes never compare as <= (fail closed).
function revealLte(a, b) {
  const ea = epToNum(a && a.episode);
  const eb = epToNum(b && b.episode);
  if (ea == null || eb == null) return false;
  if (ea !== eb) return ea < eb;
  return (a.t == null ? 0 : a.t) <= (b.t == null ? 0 : b.t);
}

const EXTRACTION_EVIDENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['scene_id', 'start', 'end', 'quote', 'precision'],
  properties: {
    scene_id: { type: 'string' },
    start: { type: 'number' },
    end: { type: 'number' },
    quote: { type: 'string' },
    precision: { type: 'string', enum: [...NARRATIVE_ENUMS.EVIDENCE_PRECISION] },
  },
};

const EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['claims', 'beliefs', 'questions'],
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'statement', 'speaker_id', 'evidence', 'unconfirmed'],
        properties: {
          type: { type: 'string', enum: [...NARRATIVE_ENUMS.CLAIM_TYPE] },
          statement: { type: 'string' },
          speaker_id: { type: ['string', 'null'] },
          evidence: { type: 'array', items: EXTRACTION_EVIDENCE_SCHEMA },
          unconfirmed: { type: ['boolean', 'null'] },
        },
      },
    },
    beliefs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['character_id', 'claim_index', 'attitude', 'via', 'evidence'],
        properties: {
          character_id: { type: 'string' },
          claim_index: { type: 'integer', minimum: 0 },
          attitude: { type: 'string', enum: [...NARRATIVE_ENUMS.BELIEF_ATTITUDE] },
          via: { type: 'string', enum: [...NARRATIVE_ENUMS.BELIEF_VIA] },
          evidence: { type: 'array', items: EXTRACTION_EVIDENCE_SCHEMA },
        },
      },
    },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'status', 'evidence_claim_indexes'],
        properties: {
          question: { type: 'string' },
          status: { type: 'string', enum: [...NARRATIVE_ENUMS.QUESTION_STATUS] },
          evidence_claim_indexes: { type: 'array', items: { type: 'integer', minimum: 0 } },
        },
      },
    },
  },
};

Object.assign(module.exports, {
  NARRATIVE_ENUMS,
  LINK_SIGNATURES,
  revealLte,
  EXTRACTION_SCHEMA,
});
