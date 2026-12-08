const test = require('node:test');
const assert = require('node:assert');
const { chunkCharacters } = require('../lib/retrieval/chunkers');

const charDb = {
  characters: [{
    character_id: 'alicent_hightower', display_name_zh: '阿莉森特·海塔尔',
    state_timeline: [{ from: 'S01E05', title_zh: '王后', safe_summary_zh: '以沉默表达不满' }],
    motivations_timeline: [{ from: 'S01E05', motivation_zh: '保住儿子的继承主张', evidence_zh: '御前会议' }],
  }],
  relationships: [{
    source: 'alicent_hightower', target: 'rhaenyra',
    timeline: [{ from: 'S01E05', relation_zh: '决裂的旧友', summary_zh: '继承权对立' }],
  }],
};
const meta = { show_id: 'house-of-the-dragon', video_id: 'v1', season: 1 };

test('emits state, motivation, relationship chunks with episode key', () => {
  const chunks = chunkCharacters(charDb, meta);
  const byType = t => chunks.filter(c => c.knowledge_type === t);
  assert.strictEqual(byType('character_state').length, 1);
  assert.strictEqual(byType('character_motivation').length, 1);
  assert.strictEqual(byType('character_relationship').length, 1);
  const state = byType('character_state')[0];
  assert.strictEqual(state.available_from_episode, 'S01E05');
  assert.strictEqual(state.available_from_time, null); // episode-granular
  assert.deepStrictEqual(state.character_ids, ['alicent_hightower']);
  assert.ok(state.content.includes('沉默'));
  const rel = byType('character_relationship')[0];
  assert.deepStrictEqual(rel.character_ids.sort(), ['alicent_hightower', 'rhaenyra']);
});

test('retrieval_text is name-enriched while content stays clean (spec §4)', () => {
  const state = chunkCharacters(charDb, meta).find(c => c.knowledge_type === 'character_state');
  assert.ok(state.retrieval_text.includes('阿莉森特'), 'name injected into retrieval_text');
  assert.ok(!state.content.includes('阿莉森特'), 'content stays clean, no name');
});

// ---- final review fix C2: same-episode character chunks get the trigger scene's time
const { timeCharacterChunks, overlaySceneFloors } = require('../lib/retrieval/chunkers');

const timedDb = {
  characters: [{
    character_id: 'rhea', display_name_zh: '蕾雅',
    state_timeline: [
      { from: 'S01E01', title_zh: '谷地夫人' },
      { from: 'S01E05', title_zh: '已故', triggered_by_scene_id: 's10' },
      { from: 'S01E05', title_zh: '无触发' },
      { from: 'S01E05', title_zh: '外集场景', triggered_by_scene_id: 's999' },
    ],
    motivations_timeline: [{ from: 'S01E05', motivation_zh: '动机', triggered_by_scene_id: 's20' }],
  }],
  relationships: [{
    source: 'daemon', target: 'rhea',
    timeline: [{ from: 'S01E05', relation_zh: '凶手', triggered_by_scene_id: 's10' },
      { from: 'S01E03', relation_zh: '夫妻', triggered_by_scene_id: 's10' }],
  }],
};
const ep5Kb = { episode: 'S01E05', scenes: [{ scene_id: 's10', start_time: 42, end_time: 47 }, { scene_id: 's20', start_time: 300, end_time: 310 }] };
// another episode's KB reuses scene id s10 at a different time: must never be used for S01E05 entries
const ep3Kb = { episode: 'S01E03', scenes: [{ scene_id: 's10', start_time: 900, end_time: 905 }] };

test('C2 timeCharacterChunks: trigger scene start for same-episode entries, others untouched', () => {
  const chunks = chunkCharacters(timedDb, meta);
  const before = JSON.stringify(chunks);
  const out = timeCharacterChunks(chunks, new Map([['S01E05', { sceneKb: ep5Kb }], ['S01E03', { sceneKb: ep3Kb }]]));
  assert.strictEqual(JSON.stringify(chunks), before, 'input not mutated');
  const t = (suffix) => out.find(c => c.id.endsWith(suffix)).available_from_time;
  assert.strictEqual(t('char:rhea:state:0'), null); // earlier episode: unchanged
  assert.strictEqual(t('char:rhea:state:1'), 42);
  assert.strictEqual(t('char:rhea:state:2'), null); // no trigger scene
  assert.strictEqual(t('char:rhea:state:3'), null); // trigger scene not in that episode's KB
  assert.strictEqual(t('char:rhea:motive:0'), 300);
  assert.strictEqual(t('rel:0:0'), 42);
  assert.strictEqual(t('rel:0:1'), 900); // S01E03 entry resolves against the S01E03 KB only
  // content hash untouched (no re-embed); episode key untouched
  for (const [i, c] of out.entries()) {
    assert.strictEqual(c.content_hash, chunks[i].content_hash);
    assert.strictEqual(c.available_from_episode, chunks[i].available_from_episode);
  }
});

test('C2 timeCharacterChunks: episode without a scene KB leaves chunks as today', () => {
  const chunks = chunkCharacters(timedDb, meta);
  const out = timeCharacterChunks(chunks, new Map());
  assert.deepStrictEqual(out.map(c => c.available_from_time), chunks.map(() => null));
});

test('C2 overlay floor delays every entry sharing the trigger scene (Rhea: 42s -> 290s)', () => {
  const narrative = { episode: 'S01E05', character_overlays: [
    { id: 'ov_001', ref: { character_id: 'rhea', state_index: 1 }, status: 'approved', revealed_at: { episode: 'S01E05', t: 290 } },
    { id: 'ov_002', ref: { character_id: 'rhea', state_index: 1 }, status: 'rejected', revealed_at: { episode: 'S01E05', t: 999 } },
  ] };
  const floors = overlaySceneFloors(narrative, timedDb);
  assert.deepStrictEqual([...floors], [['s10', 290]]);
  const out = timeCharacterChunks(chunkCharacters(timedDb, meta), new Map([['S01E05', { sceneKb: ep5Kb, floors }]]));
  const t = (suffix) => out.find(c => c.id.endsWith(suffix)).available_from_time;
  assert.strictEqual(t('char:rhea:state:1'), 290);
  assert.strictEqual(t('rel:0:0'), 290);
  assert.strictEqual(t('char:rhea:motive:0'), 300);
});

test('C2 real data: S01E05 Rhea death state and Joffrey death state are not visible early', () => {
  const fs = require('fs');
  const kbPaths = require('../lib/kb-paths');
  const { isEligible } = require('../lib/retrieval/temporal-filter');
  const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  const sceneKb = readJson(kbPaths.sceneKb('house_of_dragon_05'));
  const db = readJson(kbPaths.charactersDb(sceneKb.show_id));
  const narrative = readJson(kbPaths.narrativeKb('house_of_dragon_05'));
  const chunks = timeCharacterChunks(
    chunkCharacters(db, { show_id: sceneKb.show_id, video_id: null, season: 1 }),
    new Map([['S01E05', { sceneKb, floors: overlaySceneFloors(narrative, db) }]]));
  const cursor = (t) => ({ show_id: sceneKb.show_id, video_id: 'house_of_dragon_05', season: 1, episode: 'S01E05', cursorTime: t });
  const byId = (id) => chunks.find(c => c.id === id);
  const rhea = byId(`${sceneKb.show_id}:char:rhea_royce:state:1`);
  assert.ok(!isEligible(rhea, cursor(150)));
  assert.ok(!isEligible(rhea, cursor(289)), 'not while the pass scene is still running');
  assert.ok(isEligible(rhea, cursor(291)));
  const joffrey = byId(`${sceneKb.show_id}:char:joffrey_lonmouth:state:1`);
  assert.ok(!isEligible(joffrey, cursor(3230)), 'not at the start of the feast scene');
  assert.ok(!isEligible(joffrey, cursor(3330)), 'not while the beating is still going on');
  assert.ok(isEligible(joffrey, cursor(3337)));
  assert.ok(isEligible(rhea, { ...cursor(0), episode: 'S01E06' }), 'later episode sees it');
});

test('C2 build script wires episode times for processed videos', () => {
  const fs = require('fs');
  const kbPaths = require('../lib/kb-paths');
  const { gatherEpisodeTimes } = require('../scripts/build_retrieval_index');
  const sceneKb = JSON.parse(fs.readFileSync(kbPaths.sceneKb('house_of_dragon_05'), 'utf8'));
  const db = JSON.parse(fs.readFileSync(kbPaths.charactersDb(sceneKb.show_id), 'utf8'));
  const m = gatherEpisodeTimes(['house_of_dragon_05'], db);
  assert.deepStrictEqual([...m.keys()], ['S01E05']);
  assert.strictEqual(m.get('S01E05').floors.get('s004'), 290.1);
});
