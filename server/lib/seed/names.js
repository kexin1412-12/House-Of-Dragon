// Names: how each character is referred to. A per-episode list
// (scripts/seed/episodes/<video>.names.json) is checked against the subtitles and the on-screen
// text the 拉片 recorded, then merged into the character DB:
//   character.display_name_zh   the standard spelling (follows the subtitles)
//   character.names             { transliterations, also_known_as[] } with first-seen time
//   character.aliases           derived, for the readers that match on a flat list
//   db.address_terms            directed: who calls whom what
// Nothing unverifiable is merged: a term must literally occur in its cited line.

const norm = (s) => String(s || '').replace(/[\s\-—–·,，。.!！?？:：;；"'“”‘’…、/〝〞]/g, '');
const r3 = (x) => Math.round(x * 1000) / 1000;

// kinds that identify one person on their own; the rest (陛下, 公主, 大学士…) depend on context
const ALIAS_KINDS = new Set(['译名', '全名', '外号']);

function findCue(cues, quote, t, window = 8) {
  const q = norm(quote);
  if (!q) return null;
  let best = null;
  cues.forEach((cue, index) => {
    if (cue.end < t - window || cue.start > t + window) return;
    if (!norm(cue.text).includes(q)) return;
    const dist = Math.abs(cue.start - t);
    if (!best || dist < best.dist) best = { index, cue, dist };
  });
  return best;
}

function findOnScreen(sceneKb, quote, t, window = 8) {
  const q = norm(quote);
  for (const s of sceneKb.scenes || []) {
    for (const v of s.visual_evidence || []) {
      if (Math.abs(v.t - t) <= window && norm(v.description).includes(q)) return { t: v.t, scene_id: s.scene_id };
    }
  }
  return null;
}

// Returns { items, errors }: every entry resolved to its evidence, or an error line.
function verifyNames(doc, { cues, sceneKb, characterIds, shortNames = null }) {
  const errors = [];
  const locate = (e, label, mustContain) => {
    if (e.source === 'on_screen_text') {
      const hit = findOnScreen(sceneKb, e.quote, e.t);
      if (!hit) { errors.push(`${label}: on-screen text "${e.quote}" not recorded near ${e.t}s`); return null; }
      if (!norm(e.quote).includes(norm(mustContain))) { errors.push(`${label}: "${mustContain}" is not in the cited on-screen text`); return null; }
      return { source: 'on_screen_text', t: r3(hit.t), quote: e.quote };
    }
    const hit = findCue(cues, e.quote, e.t);
    if (!hit) { errors.push(`${label}: no subtitle near ${e.t}s contains "${e.quote}"`); return null; }
    if (!norm(hit.cue.text).includes(norm(mustContain))) { errors.push(`${label}: "${mustContain}" is not in the cited subtitle "${hit.cue.text.replace(/\n/g, ' / ')}"`); return null; }
    return { source: 'subtitle', t: r3(hit.cue.start), srt_index: hit.index, quote: hit.cue.text.replace(/\n/g, ' / ') };
  };
  const known = (id, label) => {
    if (characterIds.has(id)) return true;
    errors.push(`${label}: unknown character ${id}`);
    return false;
  };

  const standard = [];
  for (const [id, e] of Object.entries(doc.standard || {})) {
    const label = `standard ${id}`;
    if (!known(id, label)) continue;
    const short = String(e.zh).split('·')[0];
    const ev = locate(e, label, short);
    if (ev) standard.push({ id, zh: e.zh, was: e.was || [], family_was: e.family_was || {}, evidence: ev });
  }
  // people the subtitles only mention: a minimal entry so the name resolves
  const mentioned = [];
  for (const e of doc.mentioned || []) {
    const ev = locate(e, `mentioned ${e.id}`, String(e.zh).split('·')[0]);
    if (ev) { mentioned.push({ id: e.id, zh: e.zh, evidence: ev }); characterIds.add(e.id); }
  }
  const aka = [];
  for (const e of doc.also_known_as || []) {
    const label = `also_known_as ${e.id} "${e.text}"`;
    if (!known(e.id, label)) continue;
    const ev = locate(e, label, e.text);
    if (!ev) continue;
    // a term that carries the person's own name (科利斯大人) first counts from its EARLIEST
    // subtitle, which may be before the cited line; generic terms keep the cited time
    const short = String((doc.standard && doc.standard[e.id] && doc.standard[e.id].zh) || '').split('·')[0];
    const nameBearing = ev.source === 'subtitle' && (e.kind === '全名' || e.kind === '外号' || (shortNames && shortNames.get(e.id) && e.text.includes(shortNames.get(e.id))) || (short && e.text.includes(short)));
    if (nameBearing) {
      const first = cues.findIndex(c => norm(c.text).includes(norm(e.text)));
      if (first >= 0 && cues[first].start < ev.t) ev.first_t = r3(cues[first].start);
    }
    aka.push({ id: e.id, text: e.text, kind: e.kind, singular: !!e.singular, evidence: ev });
  }
  const address = [];
  for (const e of doc.address || []) {
    const label = `address ${e.from}→${e.to} "${e.term}"`;
    if (!known(e.from, label) || !known(e.to, label)) continue;
    const ev = locate(e, label, e.term);
    if (ev) address.push({ from: e.from, to: e.to, term: e.term, kind: e.kind || null, evidence: ev });
  }
  return { standard, aka, address, mentioned, errors };
}

// Merges verified items into the character DB (mutates). Idempotent.
function applyNames(db, verified, { episode, recorded = null }) {
  for (const m of verified.mentioned || []) {
    if (db.characters.some(c => c.character_id === m.id)) continue;
    db.characters.push({
      character_id: m.id, canonical_name: null, display_name_zh: m.zh, short_identity_zh: null, house: null,
      tags: ['mentioned'], aliases: [], actor_versions: [], state_timeline: [],
      first_seen: null, first_mentioned: { episode, t: m.evidence.t }, identity_evidence_zh: m.evidence.quote, source: 'subtitle',
    });
  }
  const byId = new Map(db.characters.map(c => [c.character_id, c]));
  const at = (ev) => ({ episode, t: Number.isFinite(ev.first_t) ? ev.first_t : ev.t });
  const namesOf = (c) => {
    c.names = c.names || { transliterations: [], also_known_as: [] };
    c.names.transliterations = c.names.transliterations || [];
    c.names.also_known_as = c.names.also_known_as || [];
    return c.names;
  };
  for (const s of verified.standard) {
    const c = byId.get(s.id);
    const n = namesOf(c);
    const oldShort = String(c.display_name_zh || '').split('·')[0];
    const newShort = s.zh.split('·')[0];
    // a real name replacing a description ("阿莉森的伯父") is not a transliteration of it
    const named = !(c.tags || []).includes('extra') || c.canonical_name;
    for (const w of [...s.was, ...(named && oldShort && oldShort !== newShort ? [oldShort] : [])]) {
      if (!n.transliterations.includes(w)) n.transliterations.push(w);
    }
    if (c.display_name_zh !== s.zh) {
      if (!named) {
        c.short_identity_zh = c.short_identity_zh || c.display_name_zh;
        c.tags = [...new Set([...(c.tags || []).filter(t => t !== 'extra'), 'supporting'])];
        c.name_revealed_at = at(s.evidence);
      }
      c.display_name_zh = s.zh;
    }
    n.standard_evidence = { episode, ...s.evidence };
    // other spellings of the family name map to the family name, not to the given name
    db.name_replacements = db.name_replacements || [];
    for (const [from, to] of Object.entries(s.family_was || {})) {
      if (!db.name_replacements.some(p => p[0] === from)) db.name_replacements.push([from, to]);
    }
  }
  for (const a of verified.aka) {
    const n = namesOf(byId.get(a.id));
    if (n.also_known_as.some(x => x.text === a.text)) continue;
    n.also_known_as.push({
      text: a.text, kind: a.kind, ...(a.singular ? { singular: true } : {}), source: a.evidence.source,
      // first_at / valid_until: the span of the broadcast over which the name holds.
      // recorded: when and from which file this fact entered the DB (the second timeline).
      first_at: at(a.evidence), valid_until: null, quote: a.evidence.quote, recorded,
    });
  }
  for (const c of db.characters) {
    if (!c.names) continue;
    const short = String(c.display_name_zh || '').split('·')[0];
    const own = c.names.also_known_as
      .filter(x => ALIAS_KINDS.has(x.kind) || (short && x.text.includes(short)))
      .map(x => x.text);
    c.aliases = [...new Set([...(c.aliases || []), short, ...c.names.transliterations, ...own])]
      .filter(x => x && x !== c.display_name_zh);
  }
  db.address_terms = db.address_terms || [];
  for (const a of verified.address) {
    if (db.address_terms.some(x => x.from === a.from && x.to === a.to && x.term === a.term)) continue;
    db.address_terms.push({ from: a.from, to: a.to, term: a.term, kind: a.kind, first_at: at(a.evidence), valid_until: null, quote: a.evidence.quote, recorded });
  }
  db.address_terms.sort((x, y) => String(x.first_at.episode).localeCompare(String(y.first_at.episode)) || x.first_at.t - y.first_at.t);
}

// Names collected from the web (wikis, official pages), per show. An entry is kept only with a
// source URL and a quote from that page that contains the term. They never become something
// the assistant is told to say:
//   transliteration / english_variant / full_name → names.transliterations + aliases (matching
//     and spelling normalization); skipped when the spelling already belongs to someone else
//   nickname / title → names.web + match_terms (recognising who a user means). A web nickname
//     has no "first aired" time, so the name sheet never shows it; it becomes showable only
//     when a later episode's subtitles carry it and it is collected there with its line.
function applyWebNames(db, webDoc) {
  const report = { kept: 0, rejected: [] };
  const owner = new Map();
  for (const c of db.characters) {
    for (const t of [String(c.display_name_zh || '').split('·')[0], ...(c.aliases || [])]) if (t) owner.set(norm(t), c.character_id);
  }
  const byId = new Map(db.characters.map(c => [c.character_id, c]));
  for (const [id, list] of Object.entries(webDoc.characters || {})) {
    const c = byId.get(id);
    if (!c) { report.rejected.push(`${id}: not in the character DB`); continue; }
    c.names = c.names || { transliterations: [], also_known_as: [] };
    c.names.transliterations = c.names.transliterations || [];
    c.names.web = [];
    const short = String(c.display_name_zh || '').split('·')[0];
    for (const e of list || []) {
      const text = String(e.text || '').trim();
      const label = `${id} "${text}"`;
      if (text.length < 2) { report.rejected.push(`${label}: too short`); continue; }
      if (!/^https?:\/\//.test(e.source_url || '')) { report.rejected.push(`${label}: no source URL`); continue; }
      if (!norm(e.source_quote).toLowerCase().includes(norm(text).toLowerCase())) { report.rejected.push(`${label}: the quote does not contain the term`); continue; }
      if (text === c.display_name_zh || text === short) continue;
      const taken = owner.get(norm(text));
      if (taken && taken !== id) { report.rejected.push(`${label}: already a name of ${taken}`); continue; }
      const isSpelling = ['transliteration', 'english_variant', 'full_name'].includes(e.kind);
      if (isSpelling && e.lang === 'zh') {
        // the given-name part is what recurs in running text
        const given = text.split('·')[0];
        const clash = owner.get(norm(given));
        // a spelling that is part of another name (蒙德 inside 魏蒙德) or of the standard
        // itself (兰娜 inside 兰娜尔) would corrupt text when used for normalization
        const partOfAnother = db.characters.some(o => [String(o.display_name_zh || '').split('·')[0], ...((o.names && o.names.transliterations) || [])]
          .some(n => n && n !== given && n.includes(given)));
        if (given.length >= 2 && given !== short && !partOfAnother && !(clash && clash !== id) && !c.names.transliterations.includes(given)) {
          c.names.transliterations.push(given);
          owner.set(norm(given), id);
        }
      }
      owner.set(norm(text), id);
      c.names.web.push({
        text, lang: e.lang || null, kind: e.kind, applies_from: e.applies_from || 'unknown',
        in_show: e.in_show === undefined ? 'unknown' : e.in_show, source_url: e.source_url, source_quote: e.source_quote,
      });
      report.kept++;
    }
    const spellings = c.names.web.filter(x => ['transliteration', 'english_variant', 'full_name'].includes(x.kind)).map(x => x.text);
    c.aliases = [...new Set([...(c.aliases || []), ...c.names.transliterations, ...spellings])].filter(x => x && x !== c.display_name_zh);
    c.match_terms = [...new Set(c.names.web.filter(x => ['nickname', 'title'].includes(x.kind)).map(x => x.text))];
  }
  return report;
}

// Other spellings → the standard short name, longest first so 阿莉森特 wins over a prefix.
function transliterationMap(db) {
  const pairs = [...(db.name_replacements || []).map(p => [p[0], p[1]])];
  for (const c of db.characters || []) {
    const short = String(c.display_name_zh || '').split('·')[0];
    for (const w of (c.names && c.names.transliterations) || []) if (w && short && w !== short) pairs.push([w, short]);
  }
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

// Keys whose strings are verbatim source text (subtitles, quotes, the name tables themselves).
const VERBATIM_KEYS = new Set([
  'subtitles', 'key_dialogue', 'quote', 'cue_text', 'line', 'subtitle_zh', 'subtitle_en', 'highlight',
  'aliases', 'names', 'address_terms', 'match_terms', 'name_replacements', 'transliterations', 'also_known_as', 'evidence_zh', 'identity_evidence_zh',
  'character_id', 'id', 'scene_id', 'keyframe', 'symbol_id', 'object_key', 'trigger_id', 'node_id', 'riff_id',
]);

// Rewrites other spellings to the standard one in every generated string of `value` (in place
// for objects/arrays), leaving verbatim fields alone. Returns the number of strings changed.
function normalizeNames(value, pairs) {
  let changed = 0;
  const fix = (s) => {
    let out = s;
    for (const [from, to] of pairs) {
      if (!out.includes(from)) continue;
      // do not turn "阿莉森" inside an already-standard longer form into a doubled name
      out = to.startsWith(from) ? out.split(to).map(part => part.split(from).join(to)).join(to) : out.split(from).join(to);
    }
    if (out !== s) changed++;
    return out;
  };
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => { if (typeof v === 'string') node[i] = fix(v); else walk(v); });
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        // an evidence quote is verbatim only when it quotes a subtitle; knowledge-base evidence
        // quotes a generated label (a node title, a scene label)
        const label = k === 'quote' && typeof v === 'string' && node.kind && node.kind !== 'subtitle';
        if (VERBATIM_KEYS.has(k) && !label) continue;
        if (typeof v === 'string') node[k] = fix(v);
        else walk(v);
      }
    }
  };
  walk(value);
  return changed;
}

module.exports = { verifyNames, applyNames, applyWebNames, transliterationMap, normalizeNames, findCue };
