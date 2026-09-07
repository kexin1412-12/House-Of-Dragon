const test = require('node:test');
const assert = require('node:assert');
const { syncIndex, embedMissing } = require('../lib/retrieval/index-builder');

test('syncIndex adds/updates/keeps/deletes by id+hash', () => {
  const existing = [
    { id: 'keep', content_hash: 'h1', embedding: [1] },
    { id: 'change', content_hash: 'old', embedding: [2] },
    { id: 'gone', content_hash: 'h3', embedding: [3] },
  ];
  const fresh = [
    { id: 'keep', content_hash: 'h1', embedding: null },
    { id: 'change', content_hash: 'new', embedding: null },
    { id: 'add', content_hash: 'h4', embedding: null },
  ];
  const { merged, added, updated, deleted } = syncIndex(existing, fresh);
  assert.deepStrictEqual(added, ['add']);
  assert.deepStrictEqual(updated, ['change']);
  assert.deepStrictEqual(deleted, ['gone']);
  assert.deepStrictEqual(merged.find(c => c.id === 'keep').embedding, [1]); // preserved
  assert.strictEqual(merged.find(c => c.id === 'change').embedding, null); // dropped for re-embed
});

test('embedMissing only fills null embeddings', async () => {
  const chunks = [{ id: 'a', content: 'x', embedding: null }, { id: 'b', content: 'y', embedding: [9] }];
  const out = await embedMissing(chunks, { embedFn: async () => [1, 1] });
  assert.deepStrictEqual(out.find(c => c.id === 'a').embedding, [1, 1]);
  assert.strictEqual(out.find(c => c.id === 'a').embedding_model, 'text-embedding-3-small');
  assert.deepStrictEqual(out.find(c => c.id === 'b').embedding, [9]); // untouched
});

test('embedMissing batches missing chunks and preserves response order', async () => {
  const calls = [];
  const chunks = [
    { id: 'a', content: 'A', embedding: null },
    { id: 'keep', content: 'K', embedding: [9] },
    { id: 'b', retrieval_text: 'B-search', content: 'B', embedding: null },
  ];
  const out = await embedMissing(chunks, {
    batchSize: 1,
    embedBatchFn: async texts => { calls.push(texts); return [[texts[0].length]]; },
  });
  assert.deepStrictEqual(calls, [['A'], ['B-search']]);
  assert.deepStrictEqual(out.map(c => c.embedding), [[1], [9], [8]]);
});
