// The show's own vocabulary, used to read a question or a chunk as terms instead of raw
// character pairs: a person's name in any spelling, a house in Chinese or English, a place by
// any alias, a world term from the show glossary. Each maps to one token, so 坦格利安 and
// "Targaryen" meet, and 雷妮拉 no longer shares half a name with 雷妮丝.
//
// Matching only. The dictionary never decides what is visible — the temporal filter does — and
// it holds only spellings: nicknames, titles and forms of address have a time and a speaker, and
// stay with the name index (lib/names/temporal.js).
const fs = require('fs');
const kbPaths = require('../kb-paths');

const MAX_KEY = 24;

// The same compaction lexical.js applies before cutting bigrams.
function compactText(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, '');
}
const isLatin = key => /^[a-z0-9_]+$/.test(key);

function buildTermDictionary({ characterDb = null, locationDb = null, glossary = null } = {}) {
  const owners = new Map(); // key → Set(token); a key with two owners is ambiguous and dropped
  const add = (term, token) => {
    const key = compactText(term);
    if (key.length < 2 || key.length > MAX_KEY) return;
    if (!owners.has(key)) owners.set(key, new Set());
    owners.get(key).add(token);
  };

  const houses = new Map(); // house id → { zh:Set, en:Set, members }
  for (const c of (characterDb && characterDb.characters) || []) {
    const token = `@c:${c.character_id}`;
    const zh = String(c.display_name_zh || '');
    const en = String(c.canonical_name || '');
    add(zh, token);
    add(zh.split('·')[0], token);
    add(en, token);
    for (const w of (c.names && c.names.transliterations) || []) add(w, token);

    // A house is the surname shared by people whose English surname is their recorded house.
    const enLast = en.trim().split(/\s+/).slice(-1)[0] || '';
    const zhLast = zh.includes('·') ? zh.split('·').slice(-1)[0] : '';
    if (c.house && en.includes(' ') && enLast.toLowerCase() === String(c.house).toLowerCase()) {
      const id = enLast.toLowerCase();
      if (!houses.has(id)) houses.set(id, { zh: new Set(), en: new Set(), members: 0 });
      const h = houses.get(id);
      h.members++;
      h.en.add(enLast);
      if (zhLast) h.zh.add(zhLast);
    }
  }
  for (const [id, h] of houses) {
    if (h.members < 2) continue;
    for (const term of [...h.zh, ...h.en]) add(term, `@h:${id}`);
  }

  for (const loc of (locationDb && locationDb.locations) || []) {
    const token = `@l:${loc.location_id}`;
    for (const name of [loc.display_name_zh, loc.canonical_name, ...(loc.aliases || [])]) {
      if (name && !/[（(]/.test(name)) add(name, token); // "…（官方未命名）" are placeholders, not names
    }
  }

  for (const t of (glossary && glossary.terms) || []) {
    for (const name of [...(t.zh || []), ...(t.en || [])]) add(name, `@t:${t.id}`);
  }

  const byKey = new Map();
  for (const [key, set] of owners) {
    if (set.size !== 1) continue;
    byKey.set(key, [...set][0]);
  }
  return { byKey, size: byKey.size };
}

// Names as a source file wrote them → character ids. A value that is already an id passes; a
// name resolves when the whole of it is one person's spelling; anything else is dropped.
function resolveCharacterIds(names, dict, knownIds = new Set()) {
  const out = [];
  for (const name of names || []) {
    if (knownIds.has(name)) { out.push(name); continue; }
    const tags = tagTerms(name, dict);
    if (tags.length === 1 && tags[0].token.startsWith('@c:') && tags[0].end - tags[0].start === compactText(name).length) {
      out.push(tags[0].token.slice(3));
    }
  }
  return [...new Set(out)];
}

// Terms found in `text`, longest first, as spans over the compact text:
//   [{ token, start, end }]  — non-overlapping, in reading order.
// Chinese terms match anywhere; an English term must cover whole words ("Strong", not "stronger").
function tagTerms(text, dict) {
  if (!dict || !dict.size) return [];
  const raw = String(text || '').toLowerCase();
  const compact = compactText(raw);
  if (!compact) return [];

  // word boundaries of the latin runs, as offsets into the compact text
  const starts = new Set(), ends = new Set();
  {
    let pos = 0;
    for (const piece of raw.split(/([a-z0-9_]+)/)) {
      const len = compactText(piece).length;
      if (/^[a-z0-9_]+$/.test(piece)) { starts.add(pos); ends.add(pos + len); }
      pos += len;
    }
  }

  const tags = [];
  let i = 0;
  while (i < compact.length) {
    let hit = null;
    const maxLen = Math.min(MAX_KEY, compact.length - i);
    for (let len = maxLen; len >= 2; len--) {
      const key = compact.slice(i, i + len);
      const token = dict.byKey.get(key);
      if (!token) continue;
      if (isLatin(key) && !(starts.has(i) && ends.has(i + len))) continue;
      hit = { token, start: i, end: i + len };
      break;
    }
    if (hit) { tags.push(hit); i = hit.end; } else i++;
  }
  return tags;
}

const cache = new Map();
function readJson(file) {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch { return null; }
}
function loadTermDictionary(showId) {
  if (!showId) return null;
  if (!cache.has(showId)) {
    cache.set(showId, buildTermDictionary({
      characterDb: readJson(kbPaths.charactersDb(showId)),
      locationDb: readJson(kbPaths.locations(showId)),
      glossary: readJson(kbPaths.showGlossary(showId)),
    }));
  }
  return cache.get(showId);
}
function clearCache() { cache.clear(); }

module.exports = { buildTermDictionary, tagTerms, resolveCharacterIds, loadTermDictionary, compactText, clearCache };
