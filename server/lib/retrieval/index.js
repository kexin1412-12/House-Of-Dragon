const path = require('path');
const fs = require('fs');
const kbPaths = require('../kb-paths');
const { filterEligible } = require('./temporal-filter');
const { rankLexical } = require('./lexical');
const { rankDense, embedQuery } = require('./vector-store');
const { rrf } = require('./fusion');
const { rerank } = require('./rerank');
const { buildContext } = require('./context-builder');
const { matchQueryCharacters, inferKnowledgeTypes } = require('./query-entities');

let VECTOR_CACHE = null;
let QUERY_EMBED_CACHE = new Map();
let CHARACTER_CACHE = new Map();

function defaultLoadChunks(showId) {
  if (VECTOR_CACHE) return VECTOR_CACHE;
  const fp = kbPaths.vectors(showId || process.env.DEFAULT_SHOW_ID || 'house-of-the-dragon');
  VECTOR_CACHE = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : [];
  return VECTOR_CACHE;
}

function defaultEmbedClient() {
  if (!process.env.OPENAI_API_KEY || process.env.RETRIEVAL_DENSE === 'off') return null;
  // Route through the project's proxy-aware client (honors OPENAI_PROXY_URL).
  try { const { createOpenAIClient } = require('../ai/openai-client'); return createOpenAIClient(); } catch { return null; }
}

function defaultLoadCharacterDb(showId) {
  if (CHARACTER_CACHE.has(showId)) return CHARACTER_CACHE.get(showId);
  const fp = kbPaths.charactersDb(showId || process.env.DEFAULT_SHOW_ID || 'house-of-the-dragon');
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
  const embedClient = _deps.embedClient !== undefined ? _deps.embedClient : defaultEmbedClient();
  const embedCache = _deps.embedCache || QUERY_EMBED_CACHE;

  const all = loadChunks(showId);
  let eligible = filterEligible(all, cursor);
  if (excludeIds && excludeIds.size) {
    eligible = eligible.filter(c => !excludeIds.has(c.id));
  }
  if (eligible.length === 0) return [];

  const byId = new Map(eligible.map(c => [c.id, c]));
  const normalizedContextIds = normalizeCharacterIds(characterIds);
  const entityMatches = matchQueryCharacters(query, loadCharacterDb(showId));
  const queryCharacterIds = entityMatches.map(match => match.characterId);
  const queryEntityTerms = entityMatches.flatMap(match => match.terms);
  const nameKeys = [...characterNames, ...characterAliases, ...normalizedContextIds, ...queryEntityTerms];

  const lexRanked = rankLexical(eligible, { query, nameKeys }).slice(0, 40);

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
      rankedIds = rrf([
        { ids: denseRanked, weight: 1 },
        { ids: lexRanked, weight: 1.25 },
        { ids: structuredRanked, weight: 4 },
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
  return raw.map(({ id, knowledge_type, content, scene_id, available_from_episode, source_type, confidence, character_ids }) =>
    ({ id, knowledge_type, content, scene_id, available_from_episode, source_type, confidence, character_ids }));
}

function clearCache() { VECTOR_CACHE = null; QUERY_EMBED_CACHE = new Map(); CHARACTER_CACHE = new Map(); }

module.exports = { retrieve, clearCache, normalizeCharacterIds, rankStructured };
