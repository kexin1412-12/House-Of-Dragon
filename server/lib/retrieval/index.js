const path = require('path');
const fs = require('fs');
const kbPaths = require('../kb-paths');
const { filterEligible } = require('./temporal-filter');
const { loadShowProfile } = require('../../prompts/prompt-compiler');
const { resolveSourcePolicy, filterBySourcePolicy, inferCanonLayer } = require('../source-registry');
const { rankLexical, chunkTokens } = require('./lexical');
const { loadTermDictionary } = require('./term-dictionary');
const { rankDense, embedQuery } = require('./vector-store');
const { rrf } = require('./fusion');
const { rerank } = require('./rerank');
const { buildContext } = require('./context-builder');
const { matchQueryCharacters, matchQueryTerms, inferKnowledgeTypes } = require('./query-entities');

let VECTOR_CACHE = new Map();
let QUERY_EMBED_CACHE = new Map();
let CHARACTER_CACHE = new Map();

function defaultLoadChunks(showId) {
  if (!showId) return [];
  if (VECTOR_CACHE.has(showId)) return VECTOR_CACHE.get(showId);
  const fp = kbPaths.vectors(showId);
  const chunks = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : [];
  VECTOR_CACHE.set(showId, chunks);
  return chunks;
}

function defaultEmbedClient() {
  if (process.env.RETRIEVAL_DENSE === 'off') return null;
  // Gemini embeddings; null (no key) means lexical + structured retrieval only.
  try { return require('./embed-client').createEmbedClient(); } catch { return null; }
}

function defaultLoadCharacterDb(showId) {
  if (!showId) return { characters: [] };
  if (CHARACTER_CACHE.has(showId)) return CHARACTER_CACHE.get(showId);
  const fp = kbPaths.charactersDb(showId);
  const db = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : { characters: [] };
  CHARACTER_CACHE.set(showId, db);
  return db;
}

function normalizeCharacterIds(values) {
  return [...new Set((values || []).map(value => {
    if (typeof value === 'string') return value;
    return value && (value.character_id || value.id);
  }).filter(Boolean))];
}

function episodeNumber(value) {
  const match = String(value || '').match(/S(\d+)E(\d+)/i);
  return match ? Number(match[1]) * 1000 + Number(match[2]) : -1;
}

function rankStructured(chunks, queryCharacterIds, typePriority, baseRank) {
  if (!queryCharacterIds.length) return [];
  const wanted = new Set(queryCharacterIds);
  const typeRank = new Map(typePriority.map((type, i) => [type, i]));
  let candidates = chunks
    .map(chunk => {
      const coverage = (chunk.character_ids || []).filter(id => wanted.has(id)).length;
      return { chunk, coverage };
    })
    .filter(item => item.coverage > 0);
  // A confident route (e.g. “是什么身份” → character_state) is a constraint,
  // not merely a tiny preference. Otherwise dozens of semantically related scene
  // and relationship chunks can still swamp the exact state record in RRF.
  const primaryType = typePriority[0];
  const primary = primaryType
    ? candidates.filter(item => item.chunk.knowledge_type === primaryType)
    : [];
  if (primary.length) candidates = primary;
  return candidates
    .sort((a, b) => {
      const allA = a.coverage === wanted.size ? 1 : 0;
      const allB = b.coverage === wanted.size ? 1 : 0;
      if (allA !== allB) return allB - allA;
      const typeA = typeRank.has(a.chunk.knowledge_type) ? typeRank.get(a.chunk.knowledge_type) : 99;
      const typeB = typeRank.has(b.chunk.knowledge_type) ? typeRank.get(b.chunk.knowledge_type) : 99;
      if (typeA !== typeB) return typeA - typeB;
      const episodeDelta = episodeNumber(b.chunk.available_from_episode) - episodeNumber(a.chunk.available_from_episode);
      if (episodeDelta) return episodeDelta;
      return (baseRank.get(a.chunk.id) ?? 9999) - (baseRank.get(b.chunk.id) ?? 9999);
    })
    .map(item => item.chunk.id);
}

// Chunks that mention the places, houses or world terms the question names. A chunk that
// defines the term (a lore card, a recap note) comes before one that merely uses it.
const TERM_TYPE_ORDER = ['lore_card', 'external_knowledge', 'scene_reading', 'scene_fact'];
function rankTerms(chunks, termTokens, dictionary, baseRank) {
  if (!termTokens.length || !dictionary) return [];
  const typeRank = type => { const i = TERM_TYPE_ORDER.indexOf(type); return i === -1 ? TERM_TYPE_ORDER.length : i; };
  return chunks
    .map(chunk => {
      const tokens = new Set(chunkTokens(chunk, String(chunk.retrieval_text || chunk.content || '').toLowerCase(), dictionary));
      return { chunk, coverage: termTokens.filter(token => tokens.has(token)).length };
    })
    .filter(item => item.coverage > 0)
    .sort((a, b) => (b.coverage - a.coverage)
      || (typeRank(a.chunk.knowledge_type) - typeRank(b.chunk.knowledge_type))
      || ((baseRank.get(a.chunk.id) ?? 9999) - (baseRank.get(b.chunk.id) ?? 9999)))
    .map(item => item.chunk.id);
}

// Measured on scripts/eval/datasets/retrieval.json: +0.014 MRR over the same run without this arm.
const TERM_WEIGHT = 1.5;

async function retrieve(params = {}) {
  const {
    query = '', characterNames = [], characterAliases = [], k = 8,
    cursor = null, characterIds = [], intent = null, currentScene = null,
    excludeIds = null,
    _deps = {},
  } = params;

  const showId = cursor && cursor.show_id;
  const loadChunks = _deps.loadChunks || defaultLoadChunks;
  const loadCharacterDb = _deps.loadCharacterDb || defaultLoadCharacterDb;
  const profileLoader = _deps.loadShowProfile || loadShowProfile;
  const embedClient = _deps.embedClient !== undefined ? _deps.embedClient : defaultEmbedClient();
  const embedCache = _deps.embedCache || QUERY_EMBED_CACHE;
  const dictionary = (_deps.loadTermDictionary || loadTermDictionary)(showId);

  const all = loadChunks(showId);
  const effectiveSourcePolicy = resolveSourcePolicy(profileLoader(showId));
  let eligible = filterBySourcePolicy(filterEligible(all, cursor), effectiveSourcePolicy);
  if (excludeIds && excludeIds.size) {
    eligible = eligible.filter(c => !excludeIds.has(c.id));
  }
  if (eligible.length === 0) return [];

  const byId = new Map(eligible.map(c => [c.id, c]));
  const normalizedContextIds = normalizeCharacterIds(characterIds);
  const entityMatches = matchQueryCharacters(query, loadCharacterDb(showId), {
    episode: cursor && cursor.episode, cursorTime: cursor && cursor.cursorTime, present: normalizedContextIds, dictionary,
  });
  const queryTerms = matchQueryTerms(query, dictionary);
  const queryCharacterIds = entityMatches.map(match => match.characterId);
  const queryEntityTerms = entityMatches.flatMap(match => match.terms);
  const nameKeys = [...characterNames, ...characterAliases, ...normalizedContextIds, ...queryEntityTerms];

  const lexRanked = rankLexical(eligible, { query, nameKeys, dictionary }).slice(0, 40);

  let rankedIds;
  if (embedClient) {
    try {
      const qEmb = await embedQuery(query, { client: embedClient, cache: embedCache });
      const denseRanked = rankDense(eligible, qEmb).slice(0, 40);
      const baseFused = rrf([denseRanked, lexRanked]).map(r => r.id);
      const baseRank = new Map(baseFused.map((id, i) => [id, i]));
      const structuredRanked = rankStructured(
        eligible, queryCharacterIds, inferKnowledgeTypes(query, intent), baseRank,
      ).slice(0, 40);
      const termRanked = rankTerms(eligible, queryTerms, dictionary, baseRank).slice(0, 40);
      rankedIds = rrf([
        { ids: denseRanked, weight: 1 },
        { ids: lexRanked, weight: 1.25 },
        { ids: structuredRanked, weight: 4 },
        { ids: termRanked, weight: TERM_WEIGHT },
      ]).map(r => r.id);
    } catch {
      rankedIds = lexRanked; // fallback
    }
  } else {
    rankedIds = lexRanked;
  }

  const cursorCtx = {
    sceneId: currentScene && currentScene.scene_id,
    characterIds: [...new Set([...normalizedContextIds, ...queryCharacterIds])],
    locationIds: (currentScene && currentScene.location_ids) || [],
    symbolIds: [], cursorTime: cursor && cursor.cursorTime, intent,
  };
  const reranked = rerank(rankedIds.map(id => byId.get(id)).filter(Boolean), cursorCtx);
  const raw = buildContext(reranked, { total: k });
  return raw.map(chunk => ({
    id: chunk.id,
    knowledge_type: chunk.knowledge_type,
    content: chunk.content,
    scene_id: chunk.scene_id,
    available_from_episode: chunk.available_from_episode,
    source_type: chunk.source_type,
    canon_layer: inferCanonLayer(chunk),
    source_id: chunk.source_id || null,
    authority_class: chunk.authority_class || null,
    source_url: chunk.source_url || null,
    confidence: chunk.confidence,
    character_ids: chunk.character_ids,
  }));
}

function clearCache() { VECTOR_CACHE = new Map(); QUERY_EMBED_CACHE = new Map(); CHARACTER_CACHE = new Map(); }

module.exports = { retrieve: require('../trace').traceFunction('RETRIEVER', retrieve), clearCache, normalizeCharacterIds, rankStructured, rankTerms };
