const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const kbPaths = require('../lib/kb-paths');
const { validateNarrative } = require('../lib/narrative-validate');
const { buildLegacyNarrative } = require('../lib/narrative-legacy');

const VIDEO = 'house_of_dragon_05';
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
function load() {
  const sceneKb = readJson(kbPaths.sceneKb(VIDEO));
  return {
    sceneKb,
    storyline: readJson(kbPaths.storylineKb(VIDEO)),
    stance: readJson(kbPaths.stanceKb(VIDEO)),
    charDb: readJson(kbPaths.charactersDb(sceneKb.show_id)),
  };
}

test('legacy migration validates with no errors', () => {
  const inp = load();
  const doc = buildLegacyNarrative(inp);
  const { errors } = validateNarrative(doc, { sceneKb: inp.sceneKb, charDb: inp.charDb });
  assert.deepEqual(errors, []);
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.video_id, VIDEO);
  assert.deepEqual([doc.claims, doc.beliefs, doc.questions], [[], [], []]);
});

test('every storyline node and stance trigger is referenced by an event', () => {
  const inp = load();
  const doc = buildLegacyNarrative(inp);
  const nodeIds = new Set(doc.events.map(e => e.legacy_refs.storyline_node_id).filter(Boolean));
  const trigIds = new Set(doc.events.flatMap(e => e.legacy_refs.stance_trigger_ids || []));
  assert.equal(inp.storyline.nodes.length, 10);
  for (const n of inp.storyline.nodes) assert.ok(nodeIds.has(n.node_id), n.node_id);
  assert.equal(inp.stance.triggers.length, 10);
  for (const t of inp.stance.triggers) assert.ok(trigIds.has(t.trigger_id), t.trigger_id);
});

test('7 character overlays, legacy approved, with evidence array', () => {
  const doc = buildLegacyNarrative(load());
  assert.equal(doc.character_overlays.length, 7);
  for (const o of doc.character_overlays) {
    assert.equal(o.source, 'legacy');
    assert.equal(o.status, 'approved');
    assert.deepEqual(o.evidence, []);
  }
});

test('links are setup_payoff and unique per (from,to)', () => {
  const doc = buildLegacyNarrative(load());
  const seen = new Set();
  for (const l of doc.links) {
    assert.equal(l.type, 'setup_payoff');
    const k = `${l.from}>${l.to}`;
    assert.ok(!seen.has(k), k);
    seen.add(k);
  }
});

test('ids are time ordered and migration is deterministic', () => {
  const inp = load();
  const a = buildLegacyNarrative(inp);
  const b = buildLegacyNarrative(inp);
  assert.deepEqual(a, b);
  a.events.forEach((e, i) => assert.equal(e.id, `ev_${String(i + 1).padStart(3, '0')}`));
  for (let i = 1; i < a.events.length; i++) assert.ok(a.events[i].start >= a.events[i - 1].start);
});
