#!/usr/bin/env node
// Usage: node scripts/seed/apply_wiki_facts.js <showId> [--dry]
// Applies scripts/seed/names/<showId>.wiki-facts.json to the character DB: adds the listed
// characters, patches identity fields, sets state timelines and sets relationship timelines.
// Idempotent: a listed state timeline or relationship pair is replaced, never appended to.
const fs = require('fs');
const path = require('path');
const kbPaths = require('../../lib/kb-paths');
const characterTime = require('../../lib/character-time');

function main() {
  const showId = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!showId) { console.error('args: <showId> [--dry]'); process.exit(1); }
  const factsPath = path.join(__dirname, 'names', `${showId}.wiki-facts.json`);
  const facts = JSON.parse(fs.readFileSync(factsPath, 'utf8'));
  const dbPath = kbPaths.charactersDb(showId);
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const byId = new Map(db.characters.map(c => [c.character_id, c]));
  const errors = [];
  const known = new Set(Object.keys(facts.sources || {}).concat(['scene', 'subtitle']));
  const checkSrc = (where, src) => {
    if (!Array.isArray(src) || !src.length) errors.push(`${where}: no source`);
    for (const s of src || []) if (!known.has(s)) errors.push(`${where}: unknown source ${s}`);
  };

  // a record that turned out to duplicate an existing character
  const gone = new Set(facts.remove_characters || []);
  db.characters = db.characters.filter(c => !gone.has(c.character_id));
  for (const id of gone) byId.delete(id);
  db.relationships = db.relationships.filter(r => !gone.has(r.source) && !gone.has(r.target));

  let added = 0;
  for (const c of facts.add_characters || []) {
    if (byId.has(c.character_id)) continue;
    const row = { aliases: [], actor_versions: [], state_timeline: [], ...c };
    db.characters.push(row); byId.set(c.character_id, row); added++;
  }
  for (const [id, patch] of Object.entries(facts.patch_characters || {})) {
    if (!byId.has(id)) { errors.push(`patch: unknown character ${id}`); continue; }
    Object.assign(byId.get(id), patch);
  }

  const shortName = (id) => String((byId.get(id) || {}).display_name_zh || '').split('·')[0];
  const fill = (text, where) => (text == null ? text : String(text).replace(/\{([a-z0-9_]+)\}/g, (m, id) => {
    if (!byId.has(id)) { errors.push(`${where}: unknown character {${id}}`); return m; }
    return shortName(id);
  }));
  const scenesByEpisode = characterTime.loadScenesByEpisode();
  const clean = (entry, where) => {
    checkSrc(where, entry.src);
    const { src, scene, t, ...rest } = entry;
    const out = { ...rest, source_refs: src };
    if (scene) {
      const row = (scenesByEpisode.get(entry.from) || new Map()).get(scene);
      if (!row) errors.push(`${where}: scene ${scene} is not in the ${entry.from} scene KB`);
      else { out.triggered_by_scene_id = scene; out.triggered_at_time = row.start; out.time_precision = 'scene'; }
    }
    if (Number.isFinite(t)) out.triggered_at_time = t;
    for (const k of ['summary_zh', 'safe_summary_zh', 'political_role_zh']) if (k in out) out[k] = fill(out[k], where);
    return out;
  };

  const keepFrom = facts.keep_existing_states_from || null;
  for (const [id, states] of Object.entries(facts.states || {})) {
    const ch = byId.get(id);
    if (!ch) { errors.push(`states: unknown character ${id}`); continue; }
    const kept = keepFrom ? (ch.state_timeline || []).filter(s => !s.source_refs && s.from >= keepFrom) : [];
    const mine = states.map((s, i) => clean(s, `states.${id}[${i}]`));
    // an applied open-ended state stops where a kept later one begins
    if (kept.length) for (const s of mine) if (s.to == null) s.to = null;
    ch.state_timeline = [...mine.filter(s => !kept.length || s.from < keepFrom), ...kept];
  }

  const pairKey = (a, b) => `${a}>${b}`;
  const drop = new Set((facts.remove_relationships || []).map(([a, b]) => pairKey(a, b)));
  for (const r of facts.relationships || []) drop.add(pairKey(r.source, r.target));
  const before = db.relationships.length;
  db.relationships = db.relationships.filter(r => !drop.has(pairKey(r.source, r.target)));
  for (const r of facts.relationships || []) {
    for (const id of [r.source, r.target]) if (!byId.has(id)) errors.push(`relationship ${r.source}>${r.target}: unknown character ${id}`);
    db.relationships.push({
      source: r.source, target: r.target,
      timeline: r.timeline.map((t, i) => clean(t, `relationship ${r.source}>${r.target}[${i}]`)),
    });
  }

  // ── later phases appended to timelines that already exist ───────────────────
  const prevEpisode = (ep) => {
    const m = /^S(\d\d)E(\d\d)$/.exec(ep); if (!m) return ep;
    const e = +m[2] - 1;
    return e >= 1 ? `S${m[1]}E${String(e).padStart(2, '0')}` : ep;
  };
  // Re-running first undoes the previous append: drop the appended entry, reopen what it closed.
  const appendTo = (timeline, entry, where) => {
    for (let i = timeline.length - 1; i >= 0; i--) if (timeline[i].appended) timeline.splice(i, 1);
    for (const e of timeline) if (e.closed_by_append) { e.to = null; delete e.closed_by_append; }
    const open = timeline.filter(e => e.to == null && e.from < entry.from).sort((a, b) => String(a.from).localeCompare(String(b.from))).pop();
    if (open) { open.to = prevEpisode(entry.from); open.closed_by_append = true; }
    timeline.push({ ...clean(entry, where), appended: true });
  };
  for (const [id, entry] of Object.entries(facts.append_states || {})) {
    const ch = byId.get(id);
    if (!ch) { errors.push(`append_states: unknown character ${id}`); continue; }
    ch.state_timeline = ch.state_timeline || [];
    appendTo(ch.state_timeline, entry, `append_states.${id}`);
  }
  const findPair = (a, b) => db.relationships.find(r => r.source === a && r.target === b);
  for (const p of facts.append_phases || []) {
    const rel = findPair(p.source, p.target);
    if (!rel) { errors.push(`append_phases: no relationship ${p.source}>${p.target}`); continue; }
    appendTo(rel.timeline, p.phase, `append_phases ${p.source}>${p.target}`);
  }
  for (const p of facts.patch_relationship_start || []) {
    const rel = findPair(p.source, p.target);
    if (!rel) { errors.push(`patch_relationship_start: no relationship ${p.source}>${p.target}`); continue; }
    checkSrc(`patch_relationship_start ${p.source}>${p.target}`, p.src);
    const first = [...rel.timeline].sort((a, b) => String(a.from).localeCompare(String(b.from)))[0];
    if (first.from > p.from) { first.from = p.from; first.start_refs = p.src; }
  }

  characterTime.normalizeDb(db, scenesByEpisode);
  errors.push(...characterTime.validateCodes(db));
  if (errors.length) { for (const e of errors) console.error('ERROR ' + e); process.exit(1); }
  console.log(`characters +${added}, states set for ${Object.keys(facts.states || {}).length}, relationships ${before} -> ${db.relationships.length}`);
  if (dry) { console.log('dry run: nothing written'); return; }
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2) + '\n');
  console.log(`wrote ${dbPath}`);
}
main();
