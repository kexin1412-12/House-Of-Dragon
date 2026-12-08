// Embedding client for retrieval, backed by Gemini.
//
// It exposes the one call the retrieval code uses — embeddings.create({ model, input, taskType })
// returning { data: [{ index, embedding }] } — so the index builder, the query path and the tests
// can stay provider-agnostic. Chat models are unaffected: this only covers vectors.
//
// Vectors from different models are not comparable, so the index and the query must use the same
// model. EMBEDDING_MODEL (vector-store.js) is stamped on every chunk and a chunk embedded with
// another model is re-embedded on the next index build.

const DIMENSIONS = Number(process.env.RETRIEVAL_EMBED_DIMS) || 768;
const MAX_BATCH = 100; // Gemini's per-request limit for embedContent

function isAvailable() {
  return !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function isRateLimit(err) {
  const msg = String((err && err.message) || err);
  return (err && (err.status === 429 || err.code === 429)) || /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(msg);
}

function createEmbedClient({ retries = 4 } = {}) {
  if (!isAvailable()) return null;
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY });

  async function embedBatch(model, texts, taskType) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await ai.models.embedContent({
          model,
          contents: texts,
          config: { taskType, outputDimensionality: DIMENSIONS },
        });
        const vectors = (res.embeddings || []).map(e => e.values);
        if (vectors.length !== texts.length) {
          throw new Error(`embedding count mismatch: sent ${texts.length}, got ${vectors.length}`);
        }
        return vectors;
      } catch (err) {
        if (!isRateLimit(err) || attempt >= retries) throw err;
        await sleep(Math.min(60000, 5000 * 2 ** attempt)); // back off on rate limits
      }
    }
  }

  return {
    embeddings: {
      async create({ model, input, taskType = 'RETRIEVAL_DOCUMENT' }) {
        const texts = (Array.isArray(input) ? input : [input]).map(String);
        const out = [];
        for (let i = 0; i < texts.length; i += MAX_BATCH) {
          out.push(...await embedBatch(model, texts.slice(i, i + MAX_BATCH), taskType));
        }
        return { data: out.map((embedding, index) => ({ index, embedding })) };
      },
    },
  };
}

module.exports = { createEmbedClient, isAvailable, DIMENSIONS };
