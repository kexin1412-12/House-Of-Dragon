const test = require('node:test');
const assert = require('node:assert');
const memory = require('../lib/working-memory');

test('working memory returns reusable evidence without exposing mutable state', () => {
  const sessionId = 'memory-evidence-test';
  memory.getOrCreate(sessionId, 'video-1');
  memory.memorize(sessionId, {
    evidence: [{ id: 'chunk-1', content: '完整证据', knowledge_type: 'scene_fact' }],
  });

  const first = memory.getVerifiedEvidence(sessionId);
  assert.deepEqual(first, [{ id: 'chunk-1', content: '完整证据', knowledge_type: 'scene_fact' }]);
  first[0].content = '被外部修改';
  assert.equal(memory.getVerifiedEvidence(sessionId)[0].content, '完整证据');
  memory.clear(sessionId);
});

test('switching videos clears evidence from the previous video', () => {
  const sessionId = 'memory-video-switch-test';
  memory.getOrCreate(sessionId, 'video-1');
  memory.memorize(sessionId, { evidence: [{ id: 'old', content: '旧视频' }] });
  memory.getOrCreate(sessionId, 'video-2');
  assert.deepEqual(memory.getVerifiedEvidence(sessionId), []);
  memory.clear(sessionId);
});
