const test = require('node:test');
const assert = require('node:assert');
const ai = require('../lib/ai');

function stubProviders() {
  const openai = ai._providers.openai;
  const gemini = ai._providers.gemini;
  const originals = {
    openaiAvailable: openai.isAvailable,
    geminiAvailable: gemini.isAvailable,
    openaiChat: openai.chat,
    geminiChat: gemini.chat,
    openaiStructured: openai.generateStructured,
    geminiStructured: gemini.generateStructured,
  };
  openai.isAvailable = () => true;
  gemini.isAvailable = () => true;
  return {
    openai,
    gemini,
    restore() {
      openai.isAvailable = originals.openaiAvailable;
      gemini.isAvailable = originals.geminiAvailable;
      openai.chat = originals.openaiChat;
      gemini.chat = originals.geminiChat;
      openai.generateStructured = originals.openaiStructured;
      gemini.generateStructured = originals.geminiStructured;
    },
  };
}

test('chat retries with the configured provider fallback after a runtime failure', async () => {
  const stubs = stubProviders();
  try {
    stubs.openai.chat = async () => { throw new Error('rate limited'); };
    stubs.gemini.chat = async () => ({ text: 'fallback answer' });
    const result = await ai.chat({ task: 'chat', system: '', messages: [] });
    assert.equal(result.text, 'fallback answer');
    assert.equal(result.provider, 'gemini');
    assert.equal(result.fallbackFrom, 'openai');
  } finally {
    stubs.restore();
  }
});

test('structured generation retries with the configured provider fallback', async () => {
  const stubs = stubProviders();
  try {
    stubs.openai.generateStructured = async () => { throw new Error('timeout'); };
    stubs.gemini.generateStructured = async () => ({ sufficient: true });
    const result = await ai.generateStructured({
      task: 'evidence_gate', system: '', messages: [], schema: {}, schemaName: 'gate',
    });
    assert.deepEqual(result.data, { sufficient: true });
    assert.equal(result.provider, 'gemini');
    assert.equal(result.fallbackFrom, 'openai');
  } finally {
    stubs.restore();
  }
});
