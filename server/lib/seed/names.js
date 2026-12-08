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
function verifyNames(doc, { cues, sceneKb, characterIds }) {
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
    if (ev) standard.push({ id, zh: e.zh, was: e.was || [], evidence: ev });
  }
  const aka = [];
  for (const e of doc.also_known_as || []) {
    const label = `also_known_as ${e.id} "${e.text}"`;
    if (!known(e.id, label)) continue;
    const ev = locate(e, label, e.text);
    if (ev) aka.push({ id: e.id, text: e.text, kind: e.kind, evidence: ev });
  }
  const address = [];
  for (const e of doc.address || []) {
    const label = `address ${e.from}→${e.to} "${e.term}"`;
    if (!known(e.from, label) || !known(e.to, label)) continue;
    const ev = locate(e, label, e.term);
    if (ev) address.push({ from: e.from, to: e.to, term: e.term, kind: e.kind || null, evidence: ev });
  }
  return { standard, aka, address, errors };
}

// Merges verified items into the character DB (mutates). Idempotent.
function applyNames(db, verified, { episode }) {
  const byId = new Map(db.characters.map(c => [c.character_id, c]));
  const at = (ev) => ({ episode, t: ev.t });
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
  }
  for (const a of verified.aka) {
    const n = namesOf(byId.get(a.id));
    if (n.also_known_as.some(x => x.text === a.text)) continue;
    n.also_known_as.push({ text: a.text, kind: a.kind, source: a.evidence.source, first_at: at(a.evidence), quote: a.evidence.quote });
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
    db.address_terms.push({ from: a.from, to: a.to, term: a.term, kind: a.kind, first_at: at(a.evidence), quote: a.evidence.quote });
  }
  db.address_terms.sort((x, y) => String(x.first_at.episode).localeCompare(String(y.first_at.episode)) || x.first_at.t - y.first_at.t);
}

// Other spellings → the standard short name, longest first so 阿莉森特 wins over a prefix.
function transliterationMap(db) {
  const pairs = [];
  for (const c of db.characters || []) {
    const short = String(c.display_name_zh || '').split('·')[0];
    for (const w of (c.names && c.names.transliterations) || []) if (w && short && w !== short) pairs.push([w, short]);
  }
  return pairs.sort((a, b) => b[0].length - a[0].length);
}

// Keys whose strings are verbatim source text (subtitles, quotes, the name tables themselves).
const VERBATIM_KEYS = new Set([
  'subtitles', 'key_dialogue', 'quote', 'cue_text', 'line', 'subtitle_zh', 'subtitle_en', 'highlight',
  'aliases', 'names', 'address_terms', 'transliterations', 'also_known_as', 'evidence_zh', 'identity_evidence_zh',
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

module.exports = { verifyNames, applyNames, transliterationMap, normalizeNames, findCue };
