const test = require('node:test');
const assert = require('node:assert');
const { chunkScenes, episodeForScene, hashContent, sceneCharacterIds, groupSceneWindows } = require('../lib/retrieval/chunkers');

const kb = {
  show_id: 'house-of-the-dragon', video_id: 'v1', season: 3,
  episode_map: [{ from_scene: 's002', to_scene: 's082', episode: 'S03E01' }],
  scenes: [{
    scene_id: 's024', start_time: 812.4, end_time: 861.7, characters: ['rhaenyra'],
    tapestry_meta_reading: { dragon_motif: '龙是资本与武器' },
    visual_beats: [{
      beat_id: 'b1', start_time: 815, end_time: 820,
      meaning: '沉默是观察而非退让', aesthetic_reading: '红线如伤口', thematic_mirrors: ['预言既救国也是负担'],
    }],
  }],
};

test('episodeForScene maps via episode_map', () => {
  assert.strictEqual(episodeForScene(kb, 's024'), 'S03E01');
});

test('chunkScenes emits reading chunks with schema fields', () => {
  const chunks = chunkScenes(kb);
  const beat = chunks.find(c => c.id.includes('b1'));
  assert.strictEqual(beat.knowledge_type, 'scene_reading');
  assert.strictEqual(beat.scene_id, 's024');
  assert.strictEqual(beat.available_from_episode, 'S03E01');
  assert.strictEqual(beat.available_from_time, 815);
  assert.deepStrictEqual(beat.character_ids, ['rhaenyra']);
  assert.strictEqual(beat.schema_version, 1);
  assert.ok(beat.content.includes('沉默'));
  assert.strictEqual(beat.content_hash, hashContent(beat.retrieval_text));
  // tapestry reading uses the scene start_time
  const tap = chunks.find(c => c.id.includes('tapestry'));
  assert.strictEqual(tap.available_from_time, 812.4);
});

test('sceneCharacterIds normalizes object and string character records', () => {
  assert.deepStrictEqual(sceneCharacterIds({
    characters: [{ id: 'rhaenyra' }, 'alicent'],
    characters_on_screen: [{ character_id: 'rhaenyra' }, { id: 'daemon' }],
  }), ['rhaenyra', 'alicent', 'daemon']);
});

test('short scenes become spoiler-safe fact and reading windows', () => {
  const localKb = {
    show_id: 'show', video_id: 'video', season: 1,
    episode_map: [{ from_scene: 's01', to_scene: 's03', episode: 'S01E01' }],
    scenes: [
      { scene_id: 's01', start_time: 0, end_time: 5, plot: { fact: '甲进入大厅', reading: '局势开始变化' }, shot: { intent: '强调犹豫' }, characters: [{ id: 'a' }] },
      { scene_id: 's02', start_time: 5, end_time: 11, plot: { fact: '乙递出信件', reading: '秘密开始传递' }, characters: [{ character_id: 'b' }] },
    ],
  };
  assert.strictEqual(groupSceneWindows(localKb).length, 1);
  const chunks = chunkScenes(localKb);
  const fact = chunks.find(c => c.knowledge_type === 'scene_fact');
  const reading = chunks.find(c => c.id.endsWith(':reading'));
  assert.ok(fact.content.includes('甲进入大厅'));
  assert.ok(reading.content.includes('局势开始变化'));
  assert.strictEqual(fact.available_from_time, 11);
  assert.deepStrictEqual(fact.character_ids, ['a', 'b']);
  assert.ok(!fact.retrieval_text.includes('[object Object]'));
});
