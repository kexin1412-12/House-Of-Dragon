const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadModuleCatalog,
  createInitialOntologyProposal,
} = require('../lib/ontology-planner');

test('module catalog keeps group dynamics optional', () => {
  const catalog = loadModuleCatalog();
  const group = catalog.modules.find(module => module.id === 'group_dynamics');
  const investigation = catalog.modules.find(module => module.id === 'investigation');
  assert.ok(group);
  assert.ok(investigation);
  assert.notEqual(group.id, investigation.id);
});

test('classifier and planner create a proposed ontology without auto-applying weak modules', async () => {
  const calls = [];
  const fakeAi = {
    async generateStructured(request) {
      calls.push(request);
      if (request.schemaName === 'show_classification') {
        return {
          provider: 'fake', model: 'fake-model', data: {
            show_id: 'mystery-show',
            genres: [{ id: 'mystery', confidence: 0.95, evidence: ['持续围绕失踪案'] }],
            narrative_patterns: [{ id: 'investigation', confidence: 0.93, evidence: ['多次核对证词'] }],
            excluded_patterns: [{ id: 'faction_competition', confidence: 0.9, evidence: ['没有稳定对立组织'] }],
            overall_confidence: 0.94,
            summary: '以案件调查和证词矛盾为核心。',
          },
        };
      }
      return {
        provider: 'fake', model: 'fake-model', data: {
          show_id: 'mystery-show', status: 'proposed', notes: [], modules: [
            { module_id: 'investigation', enabled: true, confidence: 0.93, reason: '持续调查', evidence: ['证词反复核对'] },
            { module_id: 'romance_progression', enabled: true, confidence: 0.7, reason: '存在支线', evidence: ['一次约会'] },
            { module_id: 'group_dynamics', enabled: false, confidence: 0.9, reason: '没有稳定群体', evidence: [] },
          ],
        },
      };
    },
  };

  const proposal = await createInitialOntologyProposal({
    showId: 'mystery-show', season: 1, description: '一名调查员追查失踪案。', subtitleSample: '你的证词前后矛盾。',
  }, fakeAi);

  assert.equal(calls.length, 2);
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.approval_required, true);
  assert.equal(proposal.ontology_delta.status, 'proposed');
  assert.equal(proposal.ontology_delta.modules.investigation.enabled, true);
  assert.equal(proposal.ontology_delta.modules.romance_progression.enabled, false);
  assert.equal(proposal.ontology_delta.modules.group_dynamics.enabled, false);
  assert.equal(proposal.ontology_delta.add.entity_types.includes('case'), true);
  assert.equal(proposal.ontology_delta.add.entity_types.includes('group'), false);
  assert.equal(proposal.ontology_delta.add.relation_types.includes('romantic_interest'), false);
});
