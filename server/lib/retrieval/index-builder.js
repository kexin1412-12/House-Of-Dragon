const { EMBEDDING_MODEL } = require('./vector-store');

function syncIndex(existing, freshChunks) {
  const existingById = new Map((existing || []).map(c => [c.id, c]));
  const freshIds = new Set(freshChunks.map(c => c.id));
  const added = [], updated = [], merged = [];

  for (const fresh of freshChunks) {
    const prev = existingById.get(fresh.id);
    if (!prev) { added.push(fresh.id); merged.push(fresh); continue; }
    if (prev.content_hash === fresh.content_hash) {
      // A vector from another model is not comparable with the current one: drop it so it is rebuilt.
      const sameModel = prev.embedding != null && prev.embedding_model === EMBEDDING_MODEL;
      merged.push(sameModel
        ? { ...fresh, embedding: prev.embedding, embedding_model: prev.embedding_model } // reuse
        : { ...fresh, embedding: null });
    } else {
      updated.push(fresh.id);
      merged.push({ ...fresh, embedding: null }); // force re-embed
    }
  }
  const deleted = (existing || []).filter(c => !freshIds.has(c.id)).map(c => c.id);
  return { merged, added, updated, deleted };
}

async function embedMissing(chunks, { embedFn, embedBatchFn, batchSize = 64 }) {
  const missing = chunks.filter(c => c.embedding == null);
  if (embedBatchFn) {
    for (let i = 0; i < missing.length; i += batchSize) {
      const batch = missing.slice(i, i + batchSize);
      const vectors = await embedBatchFn(batch.map(c => c.retrieval_text || c.content));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(`embedding batch size mismatch: expected ${batch.length}, got ${vectors?.length}`);
      }
      batch.forEach((c, j) => {
        c.embedding = vectors[j];
        c.embedding_model = EMBEDDING_MODEL;
      });
    }
    return chunks;
  }

  if (typeof embedFn !== 'function' && missing.length) {
    throw new Error('embedFn or embedBatchFn is required');
  }
  for (const c of missing) {
    c.embedding = await embedFn(c.retrieval_text || c.content);
    c.embedding_model = EMBEDDING_MODEL;
  }
  return chunks;
}

module.exports = { syncIndex, embedMissing };
