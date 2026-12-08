// Names as facts with a validity period. A name, an office or a form of address is not a label
// on a character: it holds from one point of the broadcast to another, and a later plot event
// closes it instead of deleting it (the pattern of temporal knowledge graphs such as
// Graphiti's invalidated edges, and of Wikidata's start-time / end-time qualifiers).
//
//   close   — plot events recorded in the character DB close the names they end
//   index   — term → every fact that uses it, built from the DB, never written by hand
//   resolve — who a term means AS OF a broadcast position, given who speaks and who is present
//   scan    — a new episode's subtitles against the index: known / new / conflicting
//
// Time here is broadcast position { episode: 'S01E05', t: seconds }: what a viewer has seen.
// A fact may also carry story_time (in-world date) when the two diverge (flashbacks, time
// jumps); nothing reads it yet.

const norm = (s) => String(s || '').replace(/[\s\-—–·,，。.!！?？:：;；"'“”‘’…、/〝〞]/g, '').toLowerCase();

function epNum(ep) {
  const m = /S(\d+)E(\d+)/i.exec(ep || '');
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
}

// -1 / 0 / 1 for two positions; a position without t sorts at the start of its episode.
function cmp(a, b) {
  const ea = epNum(a && a.episode);
  const eb = epNum(b && b.episode);
  if (ea !== eb) return ea < eb ? -1 : 1;
  const ta = Number.isFinite(a.t) ? a.t : 0;
  const tb = Number.isFinite(b.t) ? b.t : 0;
  return ta === tb ? 0 : (ta < tb ? -1 : 1);
}

// Holds at `at` when it has started and has not been closed. A fact with no start is timeless
// (a spelling variant); one flagged `unaired` never holds for display purposes.
function holdsAt(fact, at) {
  if (!at || epNum(at.episode) == null) return false;
  if (fact.from && cmp(fact.from, at) > 0) return false;
  if (fact.until && cmp(fact.until, at) <= 0) return false;
  return true;
}

// ------------------------------------------------------------------ close
// Plot events that end a name. Each returns the facts it closes; nothing is deleted.
//   death        nobody addresses the dead: directed address terms to them close
//   marriage     "betrothed" terms between the pair close when a spouse title starts
//   handover     an office (kind 职位) held by one person closes when the subtitles give it
//                to another, or when its holder's title is revoked
// `verified` (optional) lists externally checked events { kind, character_ids, source_url,
// source_quote }; a closure whose event appears there carries that reference.
function closeByEvents(db, { episode, verified = [] } = {}) {
  const closures = [];
  const at = (t) => ({ episode, t });
  const stateChanges = [];
  for (const c of db.characters || []) {
    for (const st of c.state_timeline || []) {
      if (st.from === episode && Number.isFinite(st.triggered_at_time)) stateChanges.push({ c, st, t: st.triggered_at_time });
    }
  }
  const proof = (kind, ids) => {
    const v = verified.find(x => x.kind === kind && ids.every(id => (x.character_ids || []).includes(id)));
    return v ? { source_url: v.source_url, source_quote: v.source_quote } : null;
  };
  const close = (fact, t, rule, why, ids) => {
    if (fact.valid_until) return;
    if (fact.first_at && cmp(fact.first_at, at(t)) >= 0) return; // said after the event: still current
    fact.valid_until = at(t);
    fact.closed_by = { rule, why, verified_by: proof(rule, ids) };
    closures.push({ rule, why, term: fact.term || fact.text, until: at(t) });
  };

  for (const { c, st, t } of stateChanges) {
    if (st.alive === false) {
      for (const a of db.address_terms || []) {
        if (a.to === c.character_id) close(a, t, 'death', `${c.display_name_zh} 已死`, [c.character_id]);
      }
    }
    if (/之妻|之夫/.test(st.title_zh || '')) {
      for (const a of db.address_terms || []) {
        if ((a.from === c.character_id || a.to === c.character_id) && /未婚/.test(a.term)) {
          close(a, t, 'marriage', `${c.display_name_zh} 已成婚`, [a.from, a.to]);
        }
      }
    }
    if (st.triggered_by_change === 'title_revoked') {
      for (const x of (c.names && c.names.also_known_as) || []) {
        if (x.kind === '职位') close(x, t, 'handover', `${c.display_name_zh} 被解职`, [c.character_id]);
      }
    }
  }
  // an office named for someone new ends the previous holder's
  const offices = [];
  for (const c of db.characters || []) {
    for (const x of (c.names && c.names.also_known_as) || []) if (x.kind === '职位' && x.first_at) offices.push({ c, x });
  }
  offices.sort((p, q) => cmp(p.x.first_at, q.x.first_at));
  for (let i = 0; i < offices.length; i++) {
    for (let j = i + 1; j < offices.length; j++) {
      const a = offices[i];
      const b = offices[j];
      if (a.x.text !== b.x.text || a.c === b.c || b.x.first_at.episode !== episode) continue;
      // 大学士 addressed to two people within one scene is a rank, not a single seat: only a
      // singular office (one that says so) hands over
      if (!a.x.singular && !b.x.singular) continue;
      close(a.x, b.x.first_at.t, 'handover', `${b.c.display_name_zh} 接任 ${a.x.text}`, [a.c.character_id, b.c.character_id]);
    }
  }
  return closures;
}

// ------------------------------------------------------------------ index
// One entry per (term, character, way of use):
//   { term, character_id, kind, scope: 'name'|'address'|'state'|'spelling'|'web',
//     speaker?, from?, until?, unaired?, source }
function buildNameIndex(db) {
  const entries = [];
  const add = (term, e) => { if (term && String(term).length >= 2) entries.push({ term: String(term), key: norm(term), ...e }); };
  for (const c of db.characters || []) {
    const id = c.character_id;
    const short = String(c.display_name_zh || '').split('·')[0];
    add(c.display_name_zh, { character_id: id, kind: '标准名', scope: 'spelling', source: 'db' });
    add(short, { character_id: id, kind: '标准名', scope: 'spelling', source: 'db' });
    add(c.canonical_name, { character_id: id, kind: '英文名', scope: 'spelling', source: 'db' });
    for (const w of (c.names && c.names.transliterations) || []) add(w, { character_id: id, kind: '译名', scope: 'spelling', source: 'db' });
    for (const x of (c.names && c.names.also_known_as) || []) {
      add(x.text, { character_id: id, kind: x.kind, scope: 'name', from: x.first_at || null, until: x.valid_until || null, source: x.source || 'subtitle' });
    }
    for (const x of (c.names && c.names.web) || []) {
      const spelling = ['transliteration', 'english_variant', 'full_name'].includes(x.kind);
      add(x.text, { character_id: id, kind: x.kind, scope: spelling ? 'spelling' : 'web', unaired: !spelling, source: x.source_url });
    }
    // titles the state timeline gives a character hold for that state's span
    const states = c.state_timeline || [];
    states.forEach((st, i) => {
      if (!st.title_zh || !st.from) return;
      const from = { episode: st.from, t: Number.isFinite(st.triggered_at_time) ? st.triggered_at_time : 0 };
      const next = states[i + 1];
      const until = next && next.from ? { episode: next.from, t: Number.isFinite(next.triggered_at_time) ? next.triggered_at_time : 0 } : null;
      for (const title of String(st.title_zh).split(/[，,、；;/]/).map(s => s.trim()).filter(Boolean)) {
        add(title, { character_id: id, kind: '身份', scope: 'state', from, until, source: 'state_timeline' });
      }
    });
  }
  for (const a of db.address_terms || []) {
    add(a.term, { character_id: a.to, kind: a.kind || '称呼', scope: 'address', speaker: a.from, from: a.first_at || null, until: a.valid_until || null, source: 'subtitle' });
  }
  const byKey = new Map();
  for (const e of entries) {
    if (!byKey.has(e.key)) byKey.set(e.key, []);
    const list = byKey.get(e.key);
    // the same fact reached through two lists (a spelling that is also an alias) is one entry
    if (!list.some(x => x.character_id === e.character_id && x.scope === e.scope && x.speaker === e.speaker && x.kind === e.kind)) list.push(e);
  }
  return { byKey, size: byKey.size };
}

// ------------------------------------------------------------------ graph
// The character DB as a time-stamped graph, built once per DB object and then only read:
//   terms   Map(term key → facts)                         who a word can mean
//   nodes   Map(character → { names, states })            what a person is called / is
//   edges   Map('from>to' → { address, relation })        directed: what A calls B, what A is to B
//   out/in  Map(character → Set(character))               who is connected to whom
// Every list is sorted by start, so "as of t" is a walk that stops at the first later fact.
// A request touches only the characters it asks about — never the whole database.
function start(f) {
  return f.from || { episode: 'S00E00', t: 0 };
}

function buildCharacterGraph(db) {
  const index = buildNameIndex(db);
  const nodes = new Map();
  const edges = new Map();
  const out = new Map();
  const inn = new Map();
  const node = (id) => { if (!nodes.has(id)) nodes.set(id, { names: [], states: [] }); return nodes.get(id); };
  const edge = (a, b) => {
    const k = `${a}>${b}`;
    if (!edges.has(k)) {
      edges.set(k, { from: a, to: b, address: [], relation: [] });
      if (!out.has(a)) out.set(a, new Set());
      if (!inn.has(b)) inn.set(b, new Set());
      out.get(a).add(b);
      inn.get(b).add(a);
    }
    return edges.get(k);
  };
  for (const c of db.characters || []) {
    const n = node(c.character_id);
    for (const x of (c.names && c.names.also_known_as) || []) {
      n.names.push({ text: x.text, kind: x.kind, from: x.first_at || null, until: x.valid_until || null });
    }
    const states = c.state_timeline || [];
    states.forEach((st, i) => {
      if (!st.from) return;
      const next = states[i + 1];
      n.states.push({
        state: st,
        from: { episode: st.from, t: Number.isFinite(st.triggered_at_time) ? st.triggered_at_time : 0 },
        until: next && next.from ? { episode: next.from, t: Number.isFinite(next.triggered_at_time) ? next.triggered_at_time : 0 } : null,
      });
    });
  }
  for (const a of db.address_terms || []) {
    edge(a.from, a.to).address.push({ term: a.term, kind: a.kind || null, from: a.first_at || null, until: a.valid_until || null });
  }
  for (const r of db.relationships || []) {
    const tl = (r.timeline || []).filter(e => e && e.from)
      .map(e => ({ entry: e, from: { episode: e.from, t: Number.isFinite(e.triggered_at_time) ? e.triggered_at_time : 0 } }))
      .sort((x, y) => cmp(x.from, y.from));
    tl.forEach((x, i) => { x.until = tl[i + 1] ? tl[i + 1].from : null; });
    edge(r.source, r.target).relation.push(...tl);
  }
  for (const n of nodes.values()) { n.names.sort((x, y) => cmp(start(x), start(y))); n.states.sort((x, y) => cmp(x.from, y.from)); }
  for (const e of edges.values()) e.address.sort((x, y) => cmp(start(x), start(y)));
  return { index, nodes, edges, out, in: inn };
}

// Facts of a start-sorted list that hold at `at`.
function liveAt(list, at) {
  const res = [];
  for (const f of list) {
    if (f.from && cmp(f.from, at) > 0) break;
    if (!f.until || cmp(f.until, at) > 0) res.push(f);
  }
  return res;
}

const graphQueries = {
  // what a character is called at `at`
  namesOf(g, id, at) {
    const n = g.nodes.get(id);
    return n ? liveAt(n.names.filter(x => x.from), at) : [];
  },
  // the state-timeline entry in force at `at` (null before the first one)
  stateOf(g, id, at) {
    const n = g.nodes.get(id);
    const live = n ? liveAt(n.states, at) : [];
    return live.length ? live[live.length - 1].state : null;
  },
  // directed edge a → b at `at`: how a addresses b, and what a is to b
  edge(g, a, b, at) {
    const e = g.edges.get(`${a}>${b}`);
    if (!e) return null;
    const rel = liveAt(e.relation, at);
    return { from: a, to: b, address: liveAt(e.address.filter(x => x.from), at).map(x => x.term), relation: rel.length ? rel[rel.length - 1].entry : null };
  },
  // everyone connected to `id` (either direction) by a fact that holds at `at`
  neighbors(g, id, at) {
    const res = new Set();
    for (const b of g.out.get(id) || []) { const e = graphQueries.edge(g, id, b, at); if (e && (e.relation || e.address.length)) res.add(b); }
    for (const a of g.in.get(id) || []) { const e = graphQueries.edge(g, a, id, at); if (e && (e.relation || e.address.length)) res.add(a); }
    return [...res];
  },
  // the name sheet for the people in a scene: only their own nodes and incoming edges are read
  sheet(g, ids, at, nameOf) {
    const res = [];
    for (const id of new Set(ids || [])) {
      const aka = graphQueries.namesOf(g, id, at).map(x => x.text);
      const called = [];
      for (const a of g.in.get(id) || []) {
        const e = g.edges.get(`${a}>${id}`);
        for (const x of liveAt(e.address.filter(y => y.from), at)) called.push({ by: nameOf(a), term: x.term });
      }
      if (aka.length || called.length) res.push({ character_id: id, name: nameOf(id), also_known_as: aka, called });
    }
    return res;
  },
};

// Terms that point at more than one character. `hard` ones collide as plain names or
// spellings (a data error to fix); the rest are context-dependent by nature (陛下, 公主).
function indexReport(index) {
  const hard = [];
  const contextual = [];
  for (const [, list] of index.byKey) {
    const ids = new Set(list.map(e => e.character_id));
    if (ids.size < 2) continue;
    const spellingOwners = new Set(list.filter(e => e.scope === 'spelling').map(e => e.character_id));
    (spellingOwners.size > 1 ? hard : contextual).push({ term: list[0].term, characters: [...ids] });
  }
  return { hard, contextual };
}

// ------------------------------------------------------------------ resolve
// Who `term` means at `at`. Returns
//   { status: 'unique' | 'by_speaker' | 'by_presence' | 'ambiguous' | 'former' | 'not_yet' | 'unknown',
//     character_id?, candidates: [ids], entries }
// A term can be narrowed by who says it (address facts are directed) and by who is present.
// Web nicknames resolve (so a user's wording is understood) but are flagged unaired.
function resolveName(index, term, { at, speaker = null, present = null, includeUnaired = true } = {}) {
  const all = index.byKey.get(norm(term)) || [];
  if (!all.length) return { status: 'unknown', candidates: [], entries: [] };
  const ids = (list) => [...new Set(list.map(e => e.character_id))];
  const timed = all.filter(e => !e.unaired && e.scope !== 'spelling');
  const liveTimed = timed.filter(e => holdsAt(e, at));
  // a term the broadcast has used: the aired facts decide, not what the web says about it.
  // Closed for everyone → it named someone earlier ('former'); not started → 'not_yet'.
  if (timed.length && !liveTimed.length && !all.some(e => e.scope === 'spelling')) {
    const closed = at ? timed.filter(e => e.until && cmp(e.until, at) <= 0) : [];
    return closed.length
      ? { status: 'former', character_id: ids(closed)[0], candidates: ids(closed), entries: closed }
      : { status: 'not_yet', candidates: ids(timed), entries: timed };
  }
  const live = all.filter(e => (e.unaired ? includeUnaired && !timed.length : (e.scope === 'spelling' || holdsAt(e, at))));
  if (!live.length) return { status: 'not_yet', candidates: ids(all), entries: all };
  const done = (status, list) => ({ status, character_id: ids(list)[0], candidates: ids(list), entries: list, unaired: list.every(e => e.unaired) });
  if (ids(live).length === 1) return done('unique', live);
  if (speaker) {
    const bySpeaker = live.filter(e => e.scope === 'address' && e.speaker === speaker);
    if (ids(bySpeaker).length === 1) return done('by_speaker', bySpeaker);
  }
  if (present && present.length) {
    const here = live.filter(e => present.includes(e.character_id) && e.character_id !== speaker);
    if (ids(here).length === 1) return done('by_presence', here);
  }
  return { status: 'ambiguous', candidates: ids(live), entries: live };
}

// ------------------------------------------------------------------ scan
// Honorific / kinship shapes that mark a mention of a person in a subtitle line.
const MENTION_RE = /[一-龥]{1,6}(?:大人|爵士|夫人|小姐|公主|王子|王后|国王|陛下|殿下|学士|公爵|伯爵|领主|族长|骑士|之手|之主|之王|女王)/g;
const BARE = ['陛下', '殿下', '公主', '王子', '王后', '国王', '大人', '爵士', '夫人', '小姐', '大学士', '学士'];

// A new episode's subtitles against the index.
//   known     the mention resolves at its moment
//   conflict  it resolves only to someone the facts say it no longer names (closed), or it
//             stays ambiguous even with speaker and presence
//   unknown   nothing in the index — a candidate for the names file
//   awakened  a web-only nickname has now been said on screen: it can get its first-aired time
// sceneOf(t) → { present: [ids], speakerOf(cueIndex) → id|null } supplies context.
function scanSubtitles(index, cues, { episode, sceneOf }) {
  const out = { known: 0, unknown: [], conflict: [], awakened: [] };
  const seenUnknown = new Set();
  // every term the index already holds is looked for too, not only honorific-shaped ones
  const knownTerms = [...new Set([...index.byKey.values()].flat().map(e => e.term))].filter(t => /[一-龥]/.test(t));
  cues.forEach((cue, i) => {
    const text = String(cue.text || '');
    const at = { episode, t: cue.start };
    const ctx = sceneOf ? sceneOf(cue.start, i) : { present: [], speaker: null };
    const found = new Set();
    for (const m of text.matchAll(MENTION_RE)) found.add(m[0]);
    for (const b of BARE) if (text.includes(b)) found.add(b);
    const flat = norm(text);
    for (const k of knownTerms) if (flat.includes(norm(k))) found.add(k);
    // a longer mention covers the shorter ones inside it
    const mentions = [...found].filter(a => ![...found].some(b => b !== a && b.includes(a)));
    for (const term of mentions) {
      // the regex is greedy on the left: try the longest suffix the index knows
      let hit = null;
      let used = term;
      for (let k = 0; k < term.length - 1 && !hit; k++) {
        const cand = term.slice(k);
        const r = resolveName(index, cand, { at, speaker: ctx.speaker, present: ctx.present });
        if (r.status !== 'unknown') { hit = r; used = cand; }
      }
      if (!hit) {
        const key = norm(term);
        if (!seenUnknown.has(key)) { seenUnknown.add(key); out.unknown.push({ term, t: cue.start, srt_index: i, line: text.replace(/\n/g, ' / ') }); }
        continue;
      }
      if (hit.status === 'ambiguous' || hit.status === 'not_yet' || hit.status === 'former') {
        out.conflict.push({ term: used, status: hit.status, candidates: hit.candidates, t: cue.start, srt_index: i, line: text.replace(/\n/g, ' / ') });
      } else {
        out.known++;
        if (hit.unaired) out.awakened.push({ term: used, character_id: hit.character_id, t: cue.start, srt_index: i });
      }
    }
  });
  return out;
}

module.exports = { buildCharacterGraph, graphQueries, liveAt, closeByEvents, buildNameIndex, indexReport, resolveName, scanSubtitles, holdsAt, cmp, norm };
