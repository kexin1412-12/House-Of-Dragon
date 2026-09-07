// Reciprocal Rank Fusion — fuse ranked id lists by rank, not incomparable raw scores.
// Each item may also be { ids, weight }, allowing a validated retrieval channel to
// carry more influence without changing the legacy array-of-arrays API.
function rrf(rankedLists, k = 60) {
  const scores = new Map();
  for (const item of rankedLists || []) {
    const list = Array.isArray(item) ? item : (item && item.ids) || [];
    const weight = Array.isArray(item) ? 1 : Number(item && item.weight) || 1;
    list.forEach((id, i) => {
      const add = weight / (k + i + 1); // rank starts at 1
      scores.set(id, (scores.get(id) || 0) + add);
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

module.exports = { rrf };
