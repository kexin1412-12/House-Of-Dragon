const test = require('node:test');
const assert = require('node:assert');
const { bigrams, lexicalTokens, normalizeName, rankLexical } = require('../lib/retrieval/lexical');

test('bigrams strips whitespace and yields 2-grams', () => {
  assert.deepStrictEqual(bigrams('沉默'), ['沉默']);
  assert.ok(bigrams('御前 会议').includes('会议'));
});

test('normalizeName lowercases and strips separators', () => {
  assert.strictEqual(normalizeName('阿莉森特·海塔尔'), '阿莉森特海塔尔');
});

test('lexicalTokens preserves full latin identifiers alongside bigrams', () => {
  const tokens = lexicalTokens('Alicent_Hightower 在御前会议');
  assert.ok(tokens.includes('alicent_hightower'));
  assert.ok(tokens.includes('会议'));
});

test('BM25 query relevance outranks a context-only character match', () => {
  const chunks = [
    { id: 'txt', retrieval_text: '关于沉默的解读', character_ids: [] },
    { id: 'char', retrieval_text: '会议', character_ids: ['alicent_hightower'] },
  ];
  const ranked = rankLexical(chunks, { query: '沉默', nameKeys: ['alicent_hightower'] });
  assert.strictEqual(ranked[0], 'txt');
});

test('BM25 gives a rare exact term more weight than a common term', () => {
  const chunks = [
    { id: 'rare', retrieval_text: '月亮茶是送入公主房间的药剂', character_ids: [] },
    { id: 'common-a', retrieval_text: '人物为什么保持沉默', character_ids: [] },
    { id: 'common-b', retrieval_text: '为什么众人离开房间', character_ids: [] },
  ];
  const ranked = rankLexical(chunks, { query: '月亮茶为什么出现' });
  assert.strictEqual(ranked[0], 'rare');
});

test('zero-score chunks dropped', () => {
  const chunks = [{ id: 'x', retrieval_text: '无关内容', character_ids: [] }];
  assert.deepStrictEqual(rankLexical(chunks, { query: 'zzz', nameKeys: [] }), []);
});

// ── show vocabulary (lib/retrieval/term-dictionary.js) ──
const { buildTermDictionary } = require('../lib/retrieval/term-dictionary');
const vocab = buildTermDictionary({
  characterDb: { characters: [
    { character_id: 'rhaenyra_targaryen', display_name_zh: '雷妮拉·坦格利安', canonical_name: 'Rhaenyra Targaryen', house: 'Targaryen' },
    { character_id: 'rhaenys_targaryen', display_name_zh: '雷妮丝·坦格利安', canonical_name: 'Rhaenys Targaryen', house: 'Targaryen' },
  ] },
  glossary: { terms: [{ id: 'house_sigil', zh: ['家徽', '纹章'], en: ['sigil'] }] },
});

test('a known term is one token and its inner bigrams are not emitted', () => {
  const tokens = lexicalTokens('雷妮拉沉默', vocab);
  assert.ok(tokens.includes('@c:rhaenyra_targaryen'));
  assert.ok(!tokens.includes('雷妮'), 'the half-name bigram is what made 雷妮拉 match 雷妮丝');
  assert.ok(tokens.includes('沉默'));
});

test('without a dictionary the tokens are unchanged', () => {
  assert.deepStrictEqual(lexicalTokens('雷妮拉沉默'), ['雷妮', '妮拉', '拉沉', '沉默']);
});

test('a question about one person does not score a similarly named person', () => {
  const chunks = [
    { id: 'rhaenys', retrieval_text: '雷妮丝在比武场上', character_ids: [] },
    { id: 'other', retrieval_text: '国王在比武场上', character_ids: [] },
  ];
  assert.deepStrictEqual(rankLexical(chunks, { query: '雷妮拉', dictionary: vocab }), []);
});

test('Chinese and English spellings of the same term meet', () => {
  const chunks = [
    { id: 'en', retrieval_text: 'House Targaryen 的 sigil 是三头红龙', character_ids: [] },
    { id: 'noise-a', retrieval_text: '家族之间的联姻谈判', character_ids: [] },
    { id: 'noise-b', retrieval_text: '家族成员的座次安排', character_ids: [] },
  ];
  const ranked = rankLexical(chunks, { query: '坦格利安家族的家徽是什么', dictionary: vocab });
  assert.strictEqual(ranked[0], 'en');
});
