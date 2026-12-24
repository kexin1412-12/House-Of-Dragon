// Sparse/keyword arm — in-memory BM25 over Chinese character bigrams plus
// latin/number tokens. Character ids remain a small contextual tie-breaker.
// This keeps exact names / IDs / dialogue reliable without letting the
// current on-screen cast overwhelm the user's actual query.

const { tagTerms } = require('./term-dictionary');

function bigrams(text) {
  const s = String(text || '').toLowerCase().replace(/\s+/g, '');
  const out = [];
  for (let i = 0; i < s.length - 1; i++) {
    const b = s.slice(i, i + 2);
    // Skip bigrams that are purely punctuation/symbols (all chars are non-alphanumeric and not CJK)
    if (/^[^\p{L}\p{N}]+$/u.test(b)) continue;
    out.push(b);
  }
  return out;
}

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/[\s·\-]+/g, '');
}

// `dictionary` (lib/retrieval/term-dictionary.js) is the show's vocabulary. A term it knows
// becomes ONE token named after what it means, so every spelling of it meets (坦格利安 /
// Targaryen) and a name stops sharing half of itself with a similar one (雷妮拉 / 雷妮丝). Text
// between known terms is cut into bigrams as before; without a dictionary nothing changes.
function lexicalTokens(text, dictionary = null) {
  const raw = String(text || '').toLowerCase();
  const compact = raw.replace(/[^\p{L}\p{N}_]+/gu, '');
  const tags = dictionary ? tagTerms(raw, dictionary) : [];
  const grams = [];
  let from = 0;
  for (const tag of tags) {
    grams.push(...bigrams(compact.slice(from, tag.start)), tag.token);
    from = tag.end;
  }
  grams.push(...bigrams(compact.slice(from)));
  // Preserve complete latin identifiers (e.g. alicent_hightower, S01E05)
  // in addition to character bigrams.
  const words = raw.match(/[a-z0-9_]+/g) || [];
  if (!grams.length && compact) grams.push(compact);
  return [...grams, ...words];
}

function termCounts(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
  return counts;
}

// Chunk tokens do not depend on the query; the index objects live as long as the process, so
// each chunk is tokenized once per dictionary instead of on every request.
const NO_DICTIONARY = {};
const TOKEN_CACHE = new WeakMap();
function chunkTokens(chunk, blob, dictionary) {
  const owner = dictionary || NO_DICTIONARY;
  if (!TOKEN_CACHE.has(owner)) TOKEN_CACHE.set(owner, new WeakMap());
  const byChunk = TOKEN_CACHE.get(owner);
  const hit = byChunk.get(chunk);
  if (hit && hit.blob === blob) return hit.tokens;
  const tokens = lexicalTokens(blob, dictionary);
  byChunk.set(chunk, { blob, tokens });
  return tokens;
}

function rankLexical(chunks, { query = '', nameKeys = [], k1 = 1.2, b = 0.75, dictionary = null } = {}) {
  const corpus = chunks || [];
  if (!corpus.length) return [];

  const docs = corpus.map(c => {
    const blob = String(c.retrieval_text || c.content || '').toLowerCase();
    const tokens = chunkTokens(c, blob, dictionary);
    return { c, blob, tokens, tf: termCounts(tokens) };
  });
  const avgdl = docs.reduce((sum, d) => sum + d.tokens.length, 0) / docs.length || 1;
  const queryTerms = [...new Set(lexicalTokens(query, dictionary))];
  const df = new Map();
  for (const term of queryTerms) {
    df.set(term, docs.reduce((n, d) => n + (d.tf.has(term) ? 1 : 0), 0));
  }
  const keys = (nameKeys || []).map(normalizeName).filter(Boolean);

  const scored = docs.map(d => {
    let score = 0;
    for (const term of queryTerms) {
      const tf = d.tf.get(term) || 0;
      if (!tf) continue;
      const n = df.get(term) || 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      const denom = tf + k1 * (1 - b + b * d.tokens.length / avgdl);
      score += idf * (tf * (k1 + 1)) / denom;
    }

    // Small context bonus for pronoun/ellipsis queries. Explicit names are already
    // represented in retrieval_text and therefore naturally score through BM25.
    const blobNorm = normalizeName(d.blob);
    const charNorms = (d.c.character_ids || [])
      .map(x => normalizeName(typeof x === 'string' ? x : (x?.id || x?.character_id)))
      .filter(Boolean);
    for (const nk of keys) {
      if (charNorms.some(cn => cn.includes(nk) || nk.includes(cn))) score += 0.35;
      else if (blobNorm.includes(nk)) score += 0.1;
    }
    return { id: d.c.id, score };
  });

  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(s => s.id);
}

module.exports = {
  bigrams, lexicalTokens, normalizeName, chunkTokens,
  // Span records pool size and resulting ranking only — the candidate pool itself is far too large.
  rankLexical: require('../trace').traceStage('RETRIEVER', 'rankLexical', rankLexical, {
    input: (chunks, options = {}) => ({ pool: (chunks || []).length, query: options.query, nameKeys: options.nameKeys, k1: options.k1 ?? 1.2, b: options.b ?? 0.75, terms: options.dictionary ? tagTerms(options.query, options.dictionary).map(t => t.token) : null }),
    output: result => ({ matched: result.length, top: result.slice(0, 40) }),
  }),
};
