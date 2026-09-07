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
