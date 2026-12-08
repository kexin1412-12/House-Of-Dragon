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
  assert.equal(inp.storyline.nodes.length, 11);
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

// ---- final review fixes (C1, C2 overlay, I6)
test('C1 links point forward in time and open only after the payoff scene has aired', () => {
  const inp = load();
  const doc = buildLegacyNarrative(inp);
  const sceneById = new Map(inp.sceneKb.scenes.map(s => [s.scene_id, s]));
  const evById = new Map(doc.events.map(e => [e.id, e]));
  assert.ok(doc.links.length > 0);
  for (const l of doc.links) {
    assert.equal(l.evidence.length, 2, l.id);
    const [setup, payoff] = l.evidence;
    for (const e of l.evidence) {
      assert.equal(e.kind, 'knowledge_base');
      assert.equal(e.precision, 'exact');
      const sc = sceneById.get(e.scene_id);
      assert.deepEqual([e.start, e.end], [sc.start_time, sc.end_time], `${l.id} ${e.scene_id}`);
    }
    assert.ok(evById.get(l.from).scene_ids.includes(setup.scene_id), `${l.id} setup not in from event`);
    assert.ok(evById.get(l.to).scene_ids.includes(payoff.scene_id), `${l.id} payoff not in to event`);
    assert.ok(setup.start <= payoff.start, `${l.id} points backward in time`);
    // the foreshadow annotation listing payoff as a target of setup must exist
    const fs_ = (sceneById.get(setup.scene_id).foreshadow || {}).is_setup_for || [];
    assert.ok(fs_.some(f => f.target_scene === payoff.scene_id), `${l.id} no foreshadow pair`);
    assert.equal(l.revealed_at.t, Math.max(setup.end, payoff.end), l.id);
    assert.ok(l.revealed_at.t >= payoff.end, `${l.id} opens before payoff scene end`);
  }
  // Criston's rejection on the ship (s015) pays off at the feast (s034): the link opens only
  // once the feast scene has fully aired, not when the ship scene starts
  const l610 = doc.links.find(l => l.from === 'ev_006' && l.to === 'ev_010');
  assert.equal(l610.revealed_at.t, 3397.413);
});

test('C2 overlays open at the exact second their change airs, inside the trigger scene', () => {
  const inp = load();
  const doc = buildLegacyNarrative(inp);
  const rhea = doc.character_overlays.find(o => o.ref.character_id === 'rhea_royce');
  assert.equal(rhea.triggered_by_event_id, 'ev_001');
  assert.deepEqual(rhea.revealed_at, { episode: 'S01E05', t: 290.1 }); // end of the pass scene, not its start (133)
  const sceneById = new Map(inp.sceneKb.scenes.map(s => [s.scene_id, s]));
  const evById = new Map(doc.events.map(e => [e.id, e]));
  for (const o of doc.character_overlays) {
    const ch = inp.charDb.characters.find(c => c.character_id === o.ref.character_id);
    const state = ch.state_timeline[o.ref.state_index];
    const trig = sceneById.get(state.triggered_by_scene_id);
    const ev = evById.get(o.triggered_by_event_id);
    assert.ok(o.revealed_at.t >= trig.start_time, `${o.id} before its trigger scene`);
    assert.ok(o.revealed_at.t >= ev.start && o.revealed_at.t <= ev.end, `${o.id} outside its event`);
    assert.ok(ev.scene_ids.includes(trig.scene_id), `${o.id} event does not contain trigger scene`);
    // plot-level scenes run for minutes, so every S01E05 entry names its exact second
    assert.ok(Number.isFinite(state.triggered_at_time), `${o.id} has no exact time`);
    assert.equal(o.revealed_at.t, Math.max(trig.start_time, state.triggered_at_time), o.id);
    assert.ok(o.revealed_at.t <= trig.end_time, `${o.id} after its trigger scene`);
  }
});

test('I6 storyline-node events use the node title as summary', () => {
  const inp = load();
  const doc = buildLegacyNarrative(inp);
  for (const n of inp.storyline.nodes) {
    const e = doc.events.find(x => x.legacy_refs.storyline_node_id === n.node_id);
    assert.equal(e.summary, n.title, n.node_id);
  }
});

test('committed narrative.json legacy records equal a fresh migration', () => {
  const inp = load();
  const fresh = buildLegacyNarrative(inp);
  const committed = readJson(kbPaths.narrativeKb(VIDEO));
  for (const k of ['events', 'links', 'character_overlays']) {
    assert.deepEqual(committed[k].filter(r => r.source === 'legacy'), fresh[k], k);
  }
});
