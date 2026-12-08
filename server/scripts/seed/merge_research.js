#!/usr/bin/env node
// Usage: node scripts/seed/merge_research.js <showId> <research.json> [more.json ...] [--dry]
// Validates researched character facts and merges the acceptable ones into
// scripts/seed/names/<showId>.wiki-facts.json (apply_wiki_facts.js then writes the DB).
//
// A research file has { sources, add_characters, states, relationships, unverified }.
// What is kept:
//   - a new character whose id is not taken
//   - states that start after the last period the DB already records for that character
//     (the hand-written S01E01–S01E05 timelines and anything already in the facts file win)
//   - a relationship pair the DB and the facts file do not already have, in either direction,
//     with the same kind
// Everything rejected is printed with the reason.
const fs = require('fs');
const path = require('path');
const kbPaths = require('../../lib/kb-paths');
const T = require('../../lib/character-time');

const EP = /^S0[12]E(0[1-9]|10)$/;
const LAST = 'S02E08';
const KINDS = new Set(['blood', 'marriage', 'ally', 'friend', 'enemy', 'secret', 'service', 'bond', 'other']);
const TIME_WORDS = /本集|这一集|此后|S\d\dE\d\d/;

function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const [showId, ...files] = args.filter(a => a !== '--dry');
  if (!showId || !files.length) { console.error('args: <showId> <research.json> [...] [--dry]'); process.exit(1); }
  const factsPath = path.join(__dirname, 'names', `${showId}.wiki-facts.json`);
  const facts = JSON.parse(fs.readFileSync(factsPath, 'utf8'));
  const db = JSON.parse(fs.readFileSync(kbPaths.charactersDb(showId), 'utf8'));
  const dict = T.dictionary();
  const ids = new Set(db.characters.map(c => c.character_id));
  const rejected = [];
  const no = (what, why) => rejected.push(`${what}: ${why}`);
  const stats = { characters: 0, states: 0, relationships: 0 };
  facts.extend_states = facts.extend_states || {};

  const validEp = (ep) => typeof ep === 'string' && EP.test(ep) && ep <= LAST;
  const mapSources = (file, src, local) => {
    // source keys are per file: rename on a clash so two files cannot point one key at two URLs
    const out = [];
    for (const k of src || []) {
      const url = local[k];
      if (!url) return null;
      let key = k;
      if (facts.sources[key] && facts.sources[key] !== url) key = `${k}_${path.basename(file, '.json').replace(/[^a-z]/gi, '').slice(-6)}`;
      facts.sources[key] = url;
      out.push(key);
    }
    return out.length ? out : null;
  };

  for (const file of files) {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    const local = r.sources || {};

    for (const c of r.add_characters || []) {
      if (!c.character_id || !/^[a-z][a-z0-9_]*$/.test(c.character_id)) { no(`character ${c.character_id}`, 'bad id'); continue; }
      if (ids.has(c.character_id)) continue;
      if (!c.display_name_zh || !c.canonical_name) { no(`character ${c.character_id}`, 'needs display_name_zh and canonical_name'); continue; }
      facts.add_characters.push({
        character_id: c.character_id, canonical_name: c.canonical_name, display_name_zh: c.display_name_zh,
        short_identity_zh: c.short_identity_zh || null, house: c.house || null, tags: Array.isArray(c.tags) ? c.tags : [],
      });
      ids.add(c.character_id); stats.characters++;
    }

    for (const [id, entries] of Object.entries(r.states || {})) {
      if (!ids.has(id)) { no(`states ${id}`, 'unknown character'); continue; }
      if (facts.states[id]) { no(`states ${id}`, 'the facts file already sets this timeline'); continue; }
      const ch = db.characters.find(c => c.character_id === id);
      const have = ((ch && ch.state_timeline) || []).filter(s => !s.extended && !s.appended && s.from < 'S03E01').map(s => s.from).sort();
      const after = have.length ? have[have.length - 1] : '';
      // someone the DB already records as dead needs no further periods
      if (((ch && ch.state_timeline) || []).some(x => !x.extended && !x.appended && x.alive === false)) { no(`states ${id}`, 'already recorded as dead'); continue; }
      const keep = [];
      for (const [i, e] of (entries || []).entries()) {
        const w = `states ${id}[${i}]`;
        if (!validEp(e.from) || (e.to != null && !validEp(e.to))) { no(w, `episode out of range (${e.from}..${e.to})`); continue; }
        if (e.to != null && e.to < e.from) { no(w, 'ends before it starts'); continue; }
        if (e.from <= after) continue; // the DB already covers this period
        if (!e.title_zh || typeof e.alive !== 'boolean' || !e.safe_summary_zh) { no(w, 'needs title_zh, alive and safe_summary_zh'); continue; }
        if (TIME_WORDS.test(e.safe_summary_zh)) { no(w, 'summary carries a time word'); continue; }
        const src = mapSources(file, e.src, local);
        if (!src) { no(w, 'no usable source'); continue; }
        keep.push({ from: e.from, to: e.to == null ? null : e.to, title_zh: e.title_zh, political_role_zh: e.political_role_zh || null, alive: e.alive, safe_summary_zh: e.safe_summary_zh, src });
      }
      if (keep.length) {
        facts.extend_states[id] = keep; stats.states += keep.length;
        // drop a separately recorded death only when the researched timeline records it itself
        if (facts.append_states && keep.some(k => k.alive === false)) delete facts.append_states[id];
      }
    }

    const kindsOf = (a, b) => {
      const out = new Set();
      const scan = (list) => { for (const x of list) if ((x.source === a && x.target === b) || (x.source === b && x.target === a)) for (const t of x.timeline || []) out.add(t.relation_kind || (dict.relation_type[T.relationType(t.relation_en)] || {}).kind); };
      scan(db.relationships || []); scan(facts.relationships || []);
      return out;
    };
    for (const rel of r.relationships || []) {
      const w = `relationship ${rel.source}>${rel.target}`;
      if (!ids.has(rel.source) || !ids.has(rel.target)) { no(w, 'unknown character'); continue; }
      if (rel.source === rel.target) { no(w, 'self relation'); continue; }
      const phases = [];
      let bad = null;
      for (const t of rel.timeline || []) {
        if (!validEp(t.from) || (t.to != null && !validEp(t.to))) { bad = `episode out of range (${t.from}..${t.to})`; break; }
        if (!t.relation_zh || !t.relation_en) { bad = 'needs relation_zh and relation_en'; break; }
        if (t.relation_kind && !KINDS.has(t.relation_kind)) { bad = `unknown kind ${t.relation_kind}`; break; }
        if (TIME_WORDS.test(t.summary_zh || '')) { bad = 'summary carries a time word'; break; }
        const src = mapSources(file, t.src, local);
        if (!src) { bad = 'no usable source'; break; }
        const phase = { from: t.from, to: t.to == null ? null : t.to, relation_zh: t.relation_zh, relation_en: t.relation_en, summary_zh: t.summary_zh || '', src };
        if (t.relation_kind) phase.relation_kind = t.relation_kind;
        if (t.to != null) phase.end_reason = dict.end_reason[t.end_reason] ? t.end_reason : 'unknown';
        phases.push(phase);
      }
      if (bad) { no(w, bad); continue; }
      if (!phases.length) { no(w, 'empty timeline'); continue; }
      const mine = new Set(phases.map(p => p.relation_kind || (dict.relation_type[T.relationType(p.relation_en)] || {}).kind));
      const have = kindsOf(rel.source, rel.target);
      if ([...mine].some(k => have.has(k))) {
        // Already recorded. If the research places it earlier than the record does, move the
        // record's start back rather than adding a second copy.
        const first = phases[0];
        const same = (x) => (x.source === rel.source && x.target === rel.target) || (x.source === rel.target && x.target === rel.source);
        const inFacts = (facts.relationships || []).find(same);
        if (inFacts && inFacts.timeline[0].from > first.from) {
          inFacts.timeline[0].from = first.from;
          inFacts.timeline[0].src = [...new Set([...(inFacts.timeline[0].src || []), ...first.src])];
          stats.earlier = (stats.earlier || 0) + 1;
        } else if (!inFacts) {
          const inDb = (db.relationships || []).find(same);
          const dbFirst = inDb && [...inDb.timeline].sort((a, b) => String(a.from).localeCompare(String(b.from)))[0];
          if (dbFirst && dbFirst.from > first.from && !(facts.patch_relationship_start || []).some(p => p.source === inDb.source && p.target === inDb.target)) {
            facts.patch_relationship_start = facts.patch_relationship_start || [];
            facts.patch_relationship_start.push({ source: inDb.source, target: inDb.target, from: first.from, src: first.src });
            stats.earlier = (stats.earlier || 0) + 1;
          }
        }
        continue;
      }
      facts.relationships.push({ source: rel.source, target: rel.target, timeline: phases });
      stats.relationships++;
    }
    for (const u of r.unverified || []) console.log(`  unverified (${path.basename(file)}): ${String(u).slice(0, 160)}`);
  }

  for (const x of rejected) console.log('  rejected ' + x);
  console.log(`accepted: ${stats.characters} characters, ${stats.states} states, ${stats.relationships} relationships, ${stats.earlier || 0} existing relationships moved earlier; rejected ${rejected.length}`);
  if (dry) { console.log('dry run: facts file not written'); return; }
  fs.writeFileSync(factsPath, JSON.stringify(facts, null, 2) + '\n');
  console.log(`wrote ${factsPath}`);
}
main();
