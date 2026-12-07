const test = require('node:test');
const assert = require('node:assert/strict');
const { chunkNarrative } = require('../lib/retrieval/chunkers');

const sceneKb = { show_id: 'house-of-the-dragon', video_id: 'house_of_dragon_05', season: 1 };
const charDb = { characters: [{ character_id: 'otto_hightower', display_name_zh: '奥托' }] };
const rev = (t) => ({ episode: 'S01E05', t });

const doc = {
  video_id: 'house_of_dragon_05', show_id: 'house-of-the-dragon', episode: 'S01E05',
  events: [
    { id: 'ev_001', status: 'approved', source: 'legacy', start: 100, end: 200, summary: '事件摘要',
      participants: [{ character_id: 'otto_hightower' }], scene_ids: ['s10'], revealed_at: rev(200) },
    { id: 'ev_002', status: 'rejected', source: 'model', start: 1, end: 2, summary: '被拒', participants: [], revealed_at: rev(2) },
  ],
  claims: [
    { id: 'cl_001', status: 'proposed', source: 'model', type: 'observed', statement: '他拿起了剑', speaker_id: null,
      about_event_ids: ['ev_001'], truth: 'unknown', truth_revealed_at: null, revealed_at: rev(120) },
    { id: 'cl_002', status: 'approved', source: 'legacy', type: 'stated', statement: '国王病愈了', speaker_id: 'otto_hightower',
      about_event_ids: [], truth: 'false', truth_revealed_at: { episode: 'S01E08', t: null }, revealed_at: rev(150) },
    { id: 'cl_003', status: 'approved', source: 'legacy', type: 'inferred', statement: '推断内容', speaker_id: null,
      about_event_ids: [], truth: 'unknown', truth_revealed_at: null, revealed_at: rev(160) },
    { id: 'cl_004', status: 'approved', source: 'legacy', type: 'world_rule', statement: '规则内容', speaker_id: null,
      about_event_ids: [], truth: 'unknown', truth_revealed_at: null, revealed_at: rev(10) },
    { id: 'cl_005', status: 'rejected', source: 'model', type: 'observed', statement: '被拒断言', truth: 'unknown', revealed_at: rev(5) },
  ],
};

test('event chunk is available at event end', () => {
  const ch = chunkNarrative(doc, sceneKb, charDb).find(c => c.id === 'house_of_dragon_05:narr:ev_001');
  assert.equal(ch.available_from_time, 200);
  assert.equal(ch.available_from_episode, 'S01E05');
  assert.equal(ch.knowledge_type, 'narrative_event');
  assert.equal(ch.content, '事件摘要');
  assert.deepEqual(ch.character_ids, ['otto_hightower']);
  assert.equal(ch.confidence, 0.9);
});

test('model records get the unverified suffix and 0.6 confidence', () => {
  const ch = chunkNarrative(doc, sceneKb, charDb).find(c => c.id.endsWith(':cl_001'));
  assert.ok(ch.content.endsWith('（AI 提议、未核验）'));
  assert.equal(ch.confidence, 0.6);
  assert.ok(ch.content.startsWith('画面观察：'));
});

test('claim prefixes by type; stated uses display name', () => {
  const chunks = chunkNarrative(doc, sceneKb, charDb);
  assert.ok(chunks.find(c => c.id.endsWith(':cl_002')).content.startsWith('奥托说：'));
  assert.ok(chunks.find(c => c.id.endsWith(':cl_003')).content.startsWith('推断：'));
  assert.ok(chunks.find(c => c.id.endsWith(':cl_004')).content.startsWith('世界规则：'));
  const noDb = chunkNarrative(doc, sceneKb).find(c => c.id.endsWith(':cl_002'));
  assert.ok(noDb.content.startsWith('otto_hightower说：'));
});

test('claim chunk does not reveal truth', () => {
  const ch = chunkNarrative(doc, sceneKb, charDb).find(c => c.id.endsWith(':cl_002'));
  assert.ok(!/真|假/.test(ch.content));
});

test('false claim with later truth yields a gated :truth chunk', () => {
  const chunks = chunkNarrative(doc, sceneKb, charDb);
  const base = chunks.find(c => c.id === 'house_of_dragon_05:narr:cl_002');
  const truth = chunks.find(c => c.id === 'house_of_dragon_05:narr:cl_002:truth');
  assert.equal(base.available_from_time, 150);
  assert.equal(truth.available_from_episode, 'S01E08');
  assert.equal(truth.available_from_time, null);
  assert.ok(truth.content.includes('不属实'));
  assert.equal(chunks.filter(c => c.id.includes('cl_002')).length, 2);
});

test('rejected records produce no chunks', () => {
  const chunks = chunkNarrative(doc, sceneKb, charDb);
  assert.ok(!chunks.some(c => c.id.endsWith(':ev_002') || c.id.includes('cl_005')));
});

test('every non-truth chunk has a numeric available_from_time', () => {
  for (const c of chunkNarrative(doc, sceneKb, charDb)) {
    if (c.id.endsWith(':truth')) continue;
    assert.equal(typeof c.available_from_time, 'number', c.id);
  }
});

test('build script gathers narrative chunks via a testable helper', () => {
  const { gatherNarrativeChunks } = require('../scripts/build_retrieval_index');
  assert.equal(typeof gatherNarrativeChunks, 'function');
  assert.deepEqual(gatherNarrativeChunks('nonexistent_video', null), []);
});

test('same-episode null-t truth yields no :truth chunk; numeric t does', () => {
  const mk = (tr) => ({ ...doc, events: [], claims: [{ ...doc.claims[1], truth_revealed_at: tr }] });
  assert.ok(!chunkNarrative(mk({ episode: 'S01E05', t: null }), sceneKb, charDb).some(c => c.id.endsWith(':truth')));
  const withT = chunkNarrative(mk({ episode: 'S01E05', t: 300 }), sceneKb, charDb).find(c => c.id.endsWith(':truth'));
  assert.equal(withT.available_from_time, 300);
});

test('records without numeric time produce no chunks', () => {
  const d = {
    ...doc,
    events: [{ ...doc.events[0], end: undefined }],
    claims: [{ ...doc.claims[1], revealed_at: { episode: 'S01E05' } }],
  };
  assert.deepEqual(chunkNarrative(d, sceneKb, charDb), []);
});

test('model chunks are marked unverified in canonicality/authority but still pass the source policy', () => {
  const { isChunkAllowed, resolveSourcePolicy } = require('../lib/source-registry');
  const chunks = chunkNarrative(doc, sceneKb, charDb);
  const model = chunks.find(c => c.id.endsWith(':cl_001'));
  assert.equal(model.canonicality, 'model_proposed');
  assert.equal(model.authority_class, 'model_inference');
  assert.equal(model.canon_layer, 'screen_canon');
  const legacy = chunks.find(c => c.id.endsWith(':ev_001'));
  assert.equal(legacy.canonicality, 'episode_verified');
  assert.equal(legacy.authority_class, 'screen_content');
  const policy = resolveSourcePolicy({});
  assert.ok(isChunkAllowed(model, policy));
  assert.ok(isChunkAllowed(legacy, policy));
});
