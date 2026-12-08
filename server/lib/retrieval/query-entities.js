function compact(value) {
  return String(value || '').toLowerCase().replace(/[\s·・._-]+/g, '');
}

function normalizeTransliteration(value) {
  // Frequent Chinese transliteration variants in user queries. Keep this narrow:
  // it is an entity-linking aid, not a global text rewrite.
  return compact(value).replace(/妮/g, '尼');
}

function cjkOnly(value) {
  return String(value || '').replace(/[^\u3400-\u9fff]/g, '');
}

function editDistance(a, b) {
  const left = [...String(a || '')];
  const right = [...String(b || '')];
  const row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j];
      row[j] = left[i - 1] === right[j - 1]
        ? diagonal
        : 1 + Math.min(diagonal, row[j], row[j - 1]);
      diagonal = above;
    }
  }
  return row[right.length];
}

function fuzzyCjkMention(query, name) {
  const q = cjkOnly(query);
  const n = cjkOnly(String(name || '').split(/[·・]/)[0]);
  if (n.length < 3 || n.length > 6 || q.length < n.length) return false;
  for (let i = 0; i <= q.length - n.length; i++) {
    if (editDistance(q.slice(i, i + n.length), n) <= 1) return true;
  }
  return false;
}

function characterTerms(character) {
  const base = [
    character.character_id,
    character.display_name_zh,
    character.canonical_name,
    ...(Array.isArray(character.aliases) ? character.aliases : []),
    // nicknames / titles known from outside the aired subtitles: enough to tell who the user
    // means, but never handed to the model as something to say (see lib/seed/names.js)
    ...(Array.isArray(character.match_terms) ? character.match_terms : []),
  ].filter(Boolean);
  // Only derive the given/personal name. Shared family names are lore-level
  // mentions and must not resolve to every character in the same family.
  const personalNames = [character.display_name_zh, character.canonical_name, ...(character.aliases || [])]
    .filter(Boolean)
    .map(value => String(value).split(/[\s·・._-]+/)[0]);
  return [...new Set([...base, ...personalNames].filter(value => String(value).length >= 2))];
}

function matchQueryCharacters(query, characterDb) {
  const normalizedQuery = compact(query);
  const transliteratedQuery = normalizeTransliteration(query);
  const matches = [];
  for (const character of (characterDb && characterDb.characters) || []) {
    const terms = characterTerms(character);
    const exact = terms.some(term => {
      const normalized = compact(term);
      return normalized.length >= 2 && normalizedQuery.includes(normalized);
    });
    const transliteration = !exact && terms.some(term => {
      const normalized = normalizeTransliteration(term);
      return normalized.length >= 2 && transliteratedQuery.includes(normalized);
    });
    const fuzzy = !exact && !transliteration && [character.display_name_zh, ...(character.aliases || [])]
      .some(name => fuzzyCjkMention(query, name));
    if (exact || transliteration || fuzzy) {
      matches.push({
        characterId: character.character_id,
        terms,
        match: exact ? 'exact' : (transliteration ? 'transliteration' : 'fuzzy'),
        confidence: exact ? 3 : (transliteration ? 2 : 1),
      });
    }
  }
  const best = Math.max(0, ...matches.map(match => match.confidence));
  return matches.filter(match => match.confidence === best);
}

function inferKnowledgeTypes(query, intent) {
  const q = String(query || '').toLowerCase();
  if (/关系|朋友|敌人|盟友|疏远|亲近|父子|父女|母子|母女|夫妻|恋人/.test(q)) {
    return ['character_relationship', 'character_state', 'character_motivation'];
  }
  if (/身份|是谁|什么人|哪一边|站在|立场|阵营|头衔|职位|王后|国王|继承人/.test(q)) {
    return ['character_state', 'character_relationship', 'character_motivation'];
  }
  if (intent === 'character' || /为什么|动机|想要|目的/.test(q)) {
    return ['character_motivation', 'character_state', 'character_relationship'];
  }
  return [];
}

module.exports = {
  compact,
  normalizeTransliteration,
  editDistance,
  fuzzyCjkMention,
  matchQueryCharacters,
  inferKnowledgeTypes,
};
