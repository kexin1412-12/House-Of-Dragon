const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeSourcePolicy,
  resolveSourcePolicy,
  filterBySourcePolicy,
  loadSourceRegistry,
} = require('../lib/source-registry');

test('source canon can never become an onboarding requirement', () => {
  const policy = normalizeSourcePolicy({
    canon_layers: { source_canon: { enabled: true, required: true } },
  });
  assert.equal(policy.canon_layers.source_canon.required, false);
});

test('official-only policy rejects community and original-work content', () => {
  const policy = resolveSourcePolicy({});
  const filtered = filterBySourcePolicy([
    { id: 'episode', canon_layer: 'screen_canon', authority_class: 'screen_content' },
    { id: 'wiki', canon_layer: 'community', authority_class: 'community' },
    { id: 'book', canon_layer: 'source_canon', authority_class: 'official_publisher' },
  ], policy);
  assert.deepEqual(filtered.map(item => item.id), ['episode']);
});

test('show registry does not require an original-work source', () => {
  const registry = loadSourceRegistry('house-of-the-dragon');
  assert.ok(registry.sources.some(source => source.canon_layer === 'screen_canon'));
  assert.equal(registry.sources.some(source => source.canon_layer === 'source_canon' && source.required), false);
});
