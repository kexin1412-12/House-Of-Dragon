const test = require('node:test');
const assert = require('node:assert/strict');
const { retrieve } = require('../lib/retrieval');
const { buildTermDictionary } = require('../lib/retrieval/term-dictionary');

const characterDb = { characters: [
  { character_id: 'daemon_targaryen', display_name_zh: '戴蒙·坦格利安', canonical_name: 'Daemon Targaryen', house: 'Targaryen', aliases: [] },
  { character_id: 'rhaena_targaryen', display_name_zh: '雷妮亚·坦格利安', canonical_name: 'Rhaena Targaryen', house: 'Targaryen', aliases: [] },
] };
const dictionary = buildTermDictionary({
  characterDb,
  locationDb: { locations: [{ location_id: 'valyria', display_name_zh: '瓦雷利亚', canonical_name: 'Valyria' }] },
});
const base = { show_id: 'show', video_id: 'v', season: 1, episode: 'S01E01', available_from_episode: 'S01E01', available_from_time: null, spoiler_level: 0, embedding: [1, 0], source_type: 'scene_kb', canon_layer: 'screen_canon' };
const sceneAbout = (id, who, n) => ({ ...base, id: `fact:${who}:${n}`, knowledge_type: 'scene_fact', content: `${id}在厅中与人交谈${n}`, retrieval_text: `${id}在厅中与人交谈${n}`, character_ids: [who] });
const chunks = [
  ...Array.from({ length: 12 }, (_, n) => sceneAbout('戴蒙', 'daemon_targaryen', n)),
  ...Array.from({ length: 12 }, (_, n) => sceneAbout('雷妮亚', 'rhaena_targaryen', n)),
  { ...base, id: 'lore:valyria', knowledge_type: 'lore_card', content: 'Valyria 是驯龙的古老文明', retrieval_text: 'Valyria 是驯龙的古老文明', character_ids: [] },
];
const cursor = { show_id: 'show', video_id: 'v', season: 1, episode: 'S01E01', cursorTime: 100, allowedSpoilerLevel: 0 };
const deps = {
  loadChunks: () => chunks,
  loadCharacterDb: () => characterDb,
  loadTermDictionary: () => dictionary,
  embedClient: { embeddings: { create: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) } },
  embedCache: new Map(),
};

test('a question about a world term gets the card that defines it, in any spelling', async () => {
  const out = await retrieve({ query: '瓦雷利亚是什么', cursor, k: 3, _deps: deps });
  assert.equal(out[0].id, 'lore:valyria');
});
