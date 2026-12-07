const test = require('node:test');
const assert = require('node:assert');
const { shouldGate, assessEvidence, EVIDENCE_SCHEMA } = require('../lib/evidence-gate');

test('evidence gate can validate all three retrieval rounds', () => {
  assert.equal(shouldGate('plot', 1), true);
  assert.equal(shouldGate('plot', 2), true);
  assert.equal(shouldGate('plot', 3), true);
  assert.equal(shouldGate('plot', 4), false);
  assert.equal(shouldGate('shot', 1), false);
});

test('evidence gate uses the dedicated structured-output task', async () => {
  let request;
  const ai = {
    async generateStructured(input) {
      request = input;
      return { data: {
        sufficient: false,
        character_identified: true,
        event_identified: true,
        causal_evidence: false,
        temporal_grounded: true,
        missing: '缺少前因',
        supplementary_query: '信任破裂前因',
      } };
    },
  };

  const result = await assessEvidence('为什么关系破裂？', [{ knowledge_type: 'scene_fact', content: '发生争执' }], 'plot', ai);
  assert.equal(request.task, 'evidence_gate');
  assert.equal(request.schema, EVIDENCE_SCHEMA);
  assert.equal(result.sufficient, false);
  assert.equal(result.supplementary_query, '信任破裂前因');
});

test('evidence gate does not mark candidates verified when every provider is unavailable', async () => {
  const ai = { async generateStructured() { throw new Error('offline'); } };
  const result = await assessEvidence('发生了什么？', [], 'plot', ai);
  assert.equal(result.sufficient, false);
  assert.equal(result.gate_unavailable, true);
});
