const test = require('node:test');
const assert = require('node:assert');
const { retrieve } = require('../lib/retrieval/index');

const chunks = [
  { id: 'here', knowledge_type: 'scene_reading', show_id: 's', video_id: 'v1', season: 1,
    available_from_episode: 'S01E01', available_from_time: 10, scene_id: 's024',
    character_ids: ['alicent'], content: '沉默是观察', retrieval_text: '沉默 观察 alicent', embedding: [1, 0] },
  { id: 'future', knowledge_type: 'scene_reading', show_id: 's', video_id: 'v1', season: 1,
    available_from_episode: 'S01E09', available_from_time: 0, scene_id: 's900',
    character_ids: [], content: '未来剧透', retrieval_text: '未来 剧透', embedding: [1, 0] },
];
const cursor = { show_id: 's', video_id: 'v1', season: 1, episode: 'S01E01', cursorTime: 900, allowedSpoilerLevel: 0 };

test('lexical-only path (no embed client) never returns future chunk', async () => {
  const out = await retrieve({
    query: '沉默', characterNames: ['alicent'], cursor,
    _deps: { loadChunks: () => chunks, embedClient: null },
  });
  const ids = out.map(c => c.id);
  assert.ok(ids.includes('here'));
  assert.ok(!ids.includes('future'));
  // Returned objects must carry id and content but NOT embedding
  assert.ok(out.length > 0, 'expected at least one result');
  assert.ok('id' in out[0], 'returned chunk must have id');
  assert.ok('content' in out[0], 'returned chunk must have content');
  assert.ok(!('embedding' in out[0]), 'returned chunk must NOT carry embedding');
});

test('hybrid path with fake embed client also excludes future chunk', async () => {
  const embedClient = { embeddings: { create: async () => ({ data: [{ embedding: [1, 0] }] }) } };
  const out = await retrieve({
    query: '沉默', characterNames: ['alicent'], cursor,
    _deps: { loadChunks: () => chunks, embedClient, embedCache: new Map() },
  });
  assert.ok(!out.map(c => c.id).includes('future'));
});

test('source canon always stays out of production retrieval', async () => {
  const sourceChunks = [
    { id: 'screen', knowledge_type: 'scene_fact', show_id: 's', video_id: 'v1', season: 1,
      available_from_episode: 'S01E01', available_from_time: null, character_ids: [],
      content: 'screen fact', retrieval_text: 'dragon screen fact', canon_layer: 'screen_canon',
      authority_class: 'screen_content' },
    { id: 'book', knowledge_type: 'lore_card', show_id: 's', video_id: 'v1', season: 1,
      available_from_episode: 'S01E01', available_from_time: null, character_ids: [],
      content: 'book fact', retrieval_text: 'dragon book fact', canon_layer: 'source_canon',
      authority_class: 'official_publisher' },
  ];
  const profile = {
    knowledge_sources: {
      official_only: true,
      allowed_authority_classes: ['screen_content', 'official_publisher'],
    },
  };
  const out = await retrieve({
    query: 'dragon fact', cursor,
    _deps: { loadChunks: () => sourceChunks, loadShowProfile: () => profile, embedClient: null },
  });
  assert.deepEqual(out.map(item => item.id), ['screen']);
});
