const test = require('node:test');
const assert = require('node:assert/strict');
const { matchQueryCharacters, inferKnowledgeTypes } = require('../lib/retrieval/query-entities');
const { rankStructured } = require('../lib/retrieval/index');

const db = { characters: [
  {
    character_id: 'rhaenyra_targaryen',
    display_name_zh: '雷尼拉·坦格利安',
    canonical_name: 'Rhaenyra Targaryen',
    aliases: [],
  },
  {
    character_id: 'alicent_hightower',
    display_name_zh: '阿莉森特·海塔尔',
    canonical_name: 'Alicent Hightower',
    aliases: [],
  },
  {
    character_id: 'rhaena_targaryen',
    display_name_zh: '雷妮亚·坦格利安',
    canonical_name: 'Rhaena Targaryen',
    aliases: [],
  },
] };

test('query entity linker handles exact English/Chinese aliases', () => {
  assert.deepStrictEqual(
    matchQueryCharacters('Alicent 现在是什么身份', db).map(x => x.characterId),
    ['alicent_hightower'],
  );
});

test('query entity linker tolerates one-character Chinese transliteration variants', () => {
  const matches = matchQueryCharacters('雷妮拉现在是什么身份？', db);
  assert.deepStrictEqual(matches.map(x => x.characterId), ['rhaenyra_targaryen']);
  assert.strictEqual(matches[0].match, 'transliteration');
});

test('shared family name is not mistaken for a specific character', () => {
  assert.deepStrictEqual(matchQueryCharacters('坦格利安家族的龙从哪来？', db), []);
});

test('query intent hints distinguish relationship and current state questions', () => {
  assert.strictEqual(inferKnowledgeTypes('她们还是朋友吗，关系如何？')[0], 'character_relationship');
  assert.strictEqual(inferKnowledgeTypes('她现在站在哪一边？')[0], 'character_state');
});

test('structured rank treats a confident state route as a candidate constraint', () => {
  const chunks = [
    { id: 'scene', knowledge_type: 'scene_reading', character_ids: ['alicent_hightower'], available_from_episode: 'S01E05' },
    { id: 'old-state', knowledge_type: 'character_state', character_ids: ['alicent_hightower'], available_from_episode: 'S01E02' },
    { id: 'current-state', knowledge_type: 'character_state', character_ids: ['alicent_hightower'], available_from_episode: 'S01E05' },
  ];
  assert.deepStrictEqual(
    rankStructured(chunks, ['alicent_hightower'], ['character_state'], new Map()),
    ['current-state', 'old-state'],
  );
});

// ── show vocabulary ──
const { buildTermDictionary } = require('../lib/retrieval/term-dictionary');
const { matchQueryTerms } = require('../lib/retrieval/query-entities');
const vocab = buildTermDictionary({
  characterDb: db,
  locationDb: { locations: [{ location_id: 'valyria', display_name_zh: '瓦雷利亚', canonical_name: 'Valyria' }] },
  glossary: { terms: [{ id: 'house_sigil', zh: ['家徽'], en: ['sigil'] }] },
});

test('a world term is not fuzzy-matched to a character with a similar name', () => {
  // 瓦[雷利亚] is one edit away from 雷妮亚 — without the vocabulary this resolves to Rhaena
  assert.deepStrictEqual(matchQueryCharacters('瓦雷利亚有哪些习俗', db).map(x => x.characterId), ['rhaena_targaryen']);
  assert.deepStrictEqual(matchQueryCharacters('瓦雷利亚有哪些习俗', db, { dictionary: vocab }), []);
});

test('a character is still found next to a world term', () => {
  const found = matchQueryCharacters('雷妮亚去过瓦雷利亚吗', db, { dictionary: vocab });
  assert.deepStrictEqual(found.map(x => x.characterId), ['rhaena_targaryen']);
});

test('the places, houses and world terms a question names', () => {
  assert.deepStrictEqual(matchQueryTerms('家徽和瓦雷利亚，还有家徽', vocab), ['@t:house_sigil', '@l:valyria']);
  assert.deepStrictEqual(matchQueryTerms('雷妮亚现在在哪', vocab), []);
  assert.deepStrictEqual(matchQueryTerms('任何问题', null), []);
});
