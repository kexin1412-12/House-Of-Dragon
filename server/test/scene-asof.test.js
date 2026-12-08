const test = require('node:test');
const assert = require('node:assert/strict');
const { sceneAsOf, onScreenAt, seenNear, symbolWindowAt } = require('../lib/scene-asof');

const scene = () => ({
  scene_id: 's004', start_time: 133, end_time: 290, analysis_source: 'seed_video_v1',
  title: '岩石隘口夫妻对峙', location: '谷地岩石隘口', dramatic_goal: 'g', conflict: '雷娅坠地', tags: ['坠马'],
  plot: { fact: '二人言语交锋；马受惊，雷娅坠地躺卧不动。', reading: '可疑的致命意外', deep_reading: null },
  narrative: { phase: 'turning', importance: 0.75, tension: 0.85, role: '主要冲突', should_hint: true },
  shot: { framing: '远景', camera: 'c', light: 'l', intent: '突出坠马的突发性', emotion: '震惊', editing_pattern: 'e', evidence_basis: 'video' },
  shots: [{ t: 164, framing: '大远景', note: 'n' }, { t: 240, framing: '近景', note: '坠马' }],
  characters: [
    { id: 'rhea_royce', on_screen: [[133, 250]], voice_only: [], emotion: '震惊', action: '坠马' },
    { id: 'daemon_targaryen', on_screen: [[163, 250]], voice_only: [], emotion: null, action: null },
  ],
  foreshadow: { is_setup_for: [{ target_scene: 's030', what: 'w' }], is_payoff_of: ['s003'], setup_hint: 'hint' },
  subtitles: [{ start: 180, end: 181, text: '夫君' }, { start: 223, end: 225, text: '让那个孩子垮台?' }],
  key_dialogue: [{ start: 180, line: '夫君' }, { start: 223, line: '让那个孩子垮台?' }],
  visual_evidence: [
    { t: 163, kind: 'setting', description: '狭窄岩石隘口', role: { role: 'r', meaning_revealed_at: 163 } },
    { t: 181, kind: 'costume', description: '戴蒙穿兜帽斗篷', role: { role: '埋伏', meaning_revealed_at: 219 } },
    { t: 241, kind: 'gesture', description: '雷娅摔落在草地' },
  ],
  knowledge_cues: [{ t: 180, about: 'a' }, { t: 241, about: '坠地' }],
  symbols: [{ symbol_id: 'early', evidence_t: 150 }, { symbol_id: 'late', evidence_t: 260 }, { symbol_id: 'untimed' }],
});

test('mid-scene view holds only what has aired; the full scene returns at its end', () => {
  const v = sceneAsOf(scene(), 200);
  assert.equal(v._as_of, 200);
  assert.equal(v.title, null);
  assert.equal(v.conflict, null);
  assert.deepEqual(v.tags, []);
  assert.equal(v.plot.reading, null);
  assert.ok(!v.plot.fact.includes('坠地'));
  assert.ok(v.plot.fact.includes('狭窄岩石隘口') && v.plot.fact.includes('戴蒙穿兜帽斗篷'));
  assert.equal(v.shot.intent, undefined);
  assert.deepEqual(v.shots.map(s => s.t), [164]);
  assert.deepEqual(v.characters.map(c => c.id), ['rhea_royce', 'daemon_targaryen']);
  assert.equal(v.characters[0].action, null);
  assert.deepEqual(v.foreshadow, { is_setup_for: [], is_payoff_of: ['s003'], setup_hint: null });
  assert.deepEqual(v.subtitles.map(s => s.text), ['夫君']);
  assert.deepEqual(v.visual_evidence.map(e => [e.t, !!e.role]), [[163, true], [181, false]]);
  assert.deepEqual(v.knowledge_cues.map(k => k.t), [180]);
  assert.deepEqual(v.symbols.map(s => s.symbol_id), ['early', 'untimed']);
  assert.deepEqual(sceneAsOf(scene(), 150).characters.map(c => c.id), ['rhea_royce']);
  const full = scene();
  assert.equal(sceneAsOf(full, 290), full);
});

test('shot-level scenes without timed evidence pass through untouched', () => {
  const old = { scene_id: 's04', start_time: 17, end_time: 23, plot: { fact: 'f' }, characters: [{ id: 'x' }] };
  assert.equal(sceneAsOf(old, 18), old);
  assert.equal(onScreenAt(old, 18), null);
  assert.equal(seenNear(old, 18), null);
  assert.equal(symbolWindowAt(old, 18), null);
});

test('presence follows the on-screen intervals', () => {
  assert.deepEqual(onScreenAt(scene(), 140), ['rhea_royce']);
  assert.deepEqual(onScreenAt(scene(), 200), ['rhea_royce', 'daemon_targaryen']);
  assert.deepEqual(seenNear(scene(), 265), ['rhea_royce', 'daemon_targaryen']);
  assert.deepEqual(seenNear(scene(), 280), []);
});

test('symbol windows open at the evidence second and change key per window', () => {
  const s = scene();
  assert.deepEqual(symbolWindowAt(s, 140), { key: 's004@idle', start: 140, end: 150, symbols: [] });
  const w = symbolWindowAt(s, 155);
  assert.equal(w.key, 's004@150');
  assert.deepEqual(w.symbols.map(x => x.symbol_id), ['early']);
  assert.equal(symbolWindowAt(s, 170).key, 's004@idle');
  assert.equal(symbolWindowAt(s, 262).key, 's004@260');
});

test('with beats, the mid-scene fact is the finished beats plus what has been seen since', () => {
  const s = scene();
  s.beats = [
    { beat_id: 's004.b1', start_time: 133, end_time: 180, title: '独行入隘口', summary: '瑞亚独自骑马进入隘口。' },
    { beat_id: 's004.b2', start_time: 180, end_time: 232, title: '言语交锋', summary: '瑞亚嘲讽戴蒙。' },
    { beat_id: 's004.b3', start_time: 232, end_time: 290, title: '惊马坠地', summary: '瑞亚坠地。' },
  ];
  const v = sceneAsOf(s, 200);
  assert.deepEqual(v.beats.map(b => b.beat_id), ['s004.b1']);
  assert.ok(v.plot.fact.includes('瑞亚独自骑马进入隘口。'));
  assert.ok(v.plot.fact.includes('戴蒙穿兜帽斗篷'), 'seen since the current beat began');
  assert.ok(!v.plot.fact.includes('狭窄岩石隘口'), 'evidence of finished beats is replaced by their summary');
  assert.ok(!v.plot.fact.includes('嘲讽') && !v.plot.fact.includes('坠地'));
});
