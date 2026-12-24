const { tagTerms, compactText } = require('./term-dictionary');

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

// Index-based matching: every substring of the query is looked up in the name index (a map,
// so the cost depends on the query length, not on the size of the character DB), and each hit
// is resolved AS OF the cursor — a name that has not aired yet does not resolve, a name that
// several people share resolves only when exactly one of them is present, a closed name
// resolves to who it used to mean. Returns [] when there is no index or nothing resolves.
function matchQueryByIndex(query, characterDb, { episode = null, cursorTime = null, present = [] } = {}) {
  const { characterGraph } = require('../characters');
  const { resolveName, norm } = require('../names/temporal');
  const graph = characterGraph(characterDb);
  if (!graph) return [];
  const q = norm(query);
  const hits = [];
  const maxLen = Math.min(24, q.length);
  for (let len = maxLen; len >= 2; len--) {
    for (let i = 0; i + len <= q.length; i++) {
      const key = q.slice(i, i + len);
      if (!graph.index.byKey.has(key)) continue;
      // a longer hit covering this span already speaks for it (魏蒙德 over 蒙德)
      if (hits.some(h => h.i <= i && i + len <= h.i + h.len)) continue;
      hits.push({ i, len, key });
    }
  }
  const at = episode ? { episode, t: Number.isFinite(cursorTime) ? cursorTime : 0 } : null;
  const byChar = new Map();
  for (const h of hits) {
    const term = graph.index.byKey.get(h.key)[0].term;
    const r = resolveName(graph.index, term, { at, present });
    if (!['unique', 'by_presence', 'former'].includes(r.status)) continue;
    const c = (characterDb.characters || []).find(x => x.character_id === r.character_id);
    if (!c) continue;
    const prev = byChar.get(r.character_id) || { characterId: r.character_id, terms: new Set([c.display_name_zh, String(c.display_name_zh || '').split('·')[0]].filter(Boolean)), match: 'index', confidence: 3, resolved: [] };
    prev.terms.add(term);
    prev.resolved.push({ term, status: r.status, unaired: !!r.unaired });
    byChar.set(r.character_id, prev);
  }
  return [...byChar.values()].map(m => ({ ...m, terms: [...m.terms] }));
}

// Places, houses and world terms the question names, as vocabulary tokens (@l: / @h: / @t:), in
// reading order. People are resolved by matchQueryCharacters, which knows about time.
function matchQueryTerms(query, dictionary) {
  if (!dictionary) return [];
  return [...new Set(tagTerms(query, dictionary).map(t => t.token).filter(token => !token.startsWith('@c:')))];
}

// The question with every place, house and world term blanked out. The spelling heuristics
// below compare raw characters, and 瓦[雷利亚] is one edit away from 雷妮亚.
function withoutWorldTerms(query, dictionary) {
  if (!dictionary) return query;
  const compact = compactText(query);
  let out = '', from = 0;
  for (const tag of tagTerms(query, dictionary)) {
    if (tag.token.startsWith('@c:')) continue;
    out += compact.slice(from, tag.start) + ' / ';
    from = tag.end;
  }
  return out + compact.slice(from);
}

function matchQueryCharacters(query, characterDb, context) {
  // the name index first; the spelling heuristics below only when it finds nobody
  // (a typo, or 妮/尼-style variants nobody has recorded)
  const indexed = matchQueryByIndex(query, characterDb, context || {});
  if (indexed.length) return indexed;

  // a separator that survives compact() keeps the pieces around a blanked term apart
  const pieces = withoutWorldTerms(query, context && context.dictionary).split(' / ');
  const normalizedQuery = pieces.map(compact).join('/');
  const transliteratedQuery = pieces.map(normalizeTransliteration).join('/');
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
      .some(name => pieces.some(piece => fuzzyCjkMention(piece, name)));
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
  matchQueryByIndex,
  matchQueryTerms,
  inferKnowledgeTypes,
};
