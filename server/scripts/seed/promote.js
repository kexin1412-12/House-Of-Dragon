#!/usr/bin/env node
// Moves a Seed 拉片 draft into the official KB, carrying over the parts of the old KB that are
// still better than the draft. Decisions live in the episode config's `promotion` section.
//
//   node scripts/seed/promote.js <episode-config.json> --step chars   character DB: guests,
//        subtitle aliases, old trigger scenes → new scene + exact second
//   node scripts/seed/promote.js <episode-config.json> --step carry   out/stance.json (old
//        triggers at corrected times), old scene hotspots → new scenes, riffs old + new
//   node scripts/seed/promote.js <episode-config.json> --step write   copy drafts + keyframes
//        into kb/ and client/public, drop this video's riffs from the show-level file
//
// The first run snapshots the old files into uploads/seed/<video_id>/legacy/; every step reads
// the OLD knowledge from that snapshot, so steps can be re-run after kb/ has been overwritten.

const path = require('path');
const fs = require('fs');
const kbPaths = require('../../lib/kb-paths');
const { applyBeats } = require('../../lib/seed/beats');
const { parseSrt } = require('../../lib/srt');
const { verifyNames, applyNames, applyWebNames, transliterationMap, normalizeNames } = require('../../lib/seed/names');
const { closeByEvents, buildNameIndex, indexReport, scanSubtitles } = require('../../lib/names/temporal');

const SERVER = path.join(__dirname, '..', '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`); };
const r3 = (x) => Math.round(x * 1000) / 1000;

function load(configPath) {
  const cfg = readJson(path.resolve(SERVER, configPath));
  const work = path.join(SERVER, 'uploads', 'seed', cfg.video_id);
  const legacy = path.join(work, 'legacy');
  const showRiffs = path.join(kbPaths.showDialogueRiffsDir(), `${cfg.show_id}.json`);
  if (!fs.existsSync(legacy)) {
    fs.mkdirSync(legacy, { recursive: true });
    for (const f of fs.readdirSync(kbPaths.videoDir(cfg.video_id))) {
      if (f.endsWith('.json')) fs.copyFileSync(path.join(kbPaths.videoDir(cfg.video_id), f), path.join(legacy, f));
    }
    fs.copyFileSync(kbPaths.charactersDb(cfg.show_id), path.join(legacy, 'characters.json'));
    if (fs.existsSync(showRiffs)) fs.copyFileSync(showRiffs, path.join(legacy, 'show-dialogue_riffs.json'));
  }
  return { cfg, work, legacy, out: (f) => path.join(work, 'out', f), showRiffs, p: cfg.promotion || {} };
}

// ------------------------------------------------------------------ chars
function guestRename(ctx) {
  const map = {};
  for (const [from, g] of Object.entries(ctx.p.guests || {})) if (g.character_id && g.character_id !== from) map[from] = g.character_id;
  return map;
}

// Draft ids → DB ids everywhere under out/ and in the cached analysis (ids are unique JSON
// string tokens, so a token replace is exact).
function renameTokens(ctx, map) {
  if (!Object.keys(map).length) return 0;
  let n = 0;
  for (const dir of ['out', 'raw']) {
    const d = path.join(ctx.work, dir);
    for (const f of fs.existsSync(d) ? fs.readdirSync(d) : []) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(d, f);
      const before = fs.readFileSync(file, 'utf8');
      let after = before;
      for (const [from, to] of Object.entries(map)) after = after.split(`"${from}"`).join(`"${to}"`).split(`${from}=`).join(`${to}=`);
      if (after !== before) { fs.writeFileSync(file, after); n++; }
    }
  }
  return n;
}

function stepChars(ctx) {
  const { cfg, p } = ctx;
  const renamed = renameTokens(ctx, guestRename(ctx));
  const supp = readJson(ctx.out('characters.supplement.json'));
  const db = readJson(path.join(ctx.legacy, 'characters.json'));
  const byId = new Map(db.characters.map(c => [c.character_id, c]));
  const report = { renamed_files: renamed, added: [], aliases: [], triggers: [], dropped_triggers: [] };

  // 1. guests → characters
  for (const g of supp.characters) {
    const over = Object.values(p.guests || {}).find(x => x.character_id === g.character_id) || (p.guests || {})[g.character_id] || {};
    if (byId.has(g.character_id)) continue;
    const named = !!over.display_name_zh;
    const entry = {
      character_id: g.character_id,
      canonical_name: over.canonical_name || null,
      display_name_zh: over.display_name_zh || g.label_zh,
      short_identity_zh: g.label_zh,
      house: over.house !== undefined ? over.house : null,
      tags: over.tags || ['extra', 'guest'],
      aliases: over.aliases || [],
      // no actor on record yet; first_seen keeps the character on later episodes' rosters
      actor_versions: [],
      state_timeline: [],
      first_seen: g.first_seen,
      name_revealed_at: named ? g.name_revealed_at : null,
      identity_evidence_zh: g.evidence,
      source: g.source,
    };
    db.characters.push(entry);
    byId.set(entry.character_id, entry);
    report.added.push(`${entry.character_id}（${entry.display_name_zh}）`);
  }

  // 2. subtitle spellings as aliases
  for (const [id, list] of Object.entries(cfg.subtitle_aliases || {})) {
    const c = byId.get(id);
    if (!c) continue;
    const merged = [...new Set([...(c.aliases || []), ...list])];
    if (merged.length !== (c.aliases || []).length) { c.aliases = merged; report.aliases.push(`${id}: ${list.join('、')}`); }
  }

  // 3. old trigger scenes → new scene + exact second
  const anchors = p.trigger_anchors || {};
  const drops = new Set((p.drop_triggers || []).map(d => d.legacy));
  const fix = (entry, kind, id) => {
    const legacyId = entry.triggered_by_legacy_scene_id || entry.triggered_by_scene_id;
    if (!legacyId) return;
    if (drops.has(legacyId)) {
      delete entry.triggered_by_scene_id;
      report.dropped_triggers.push(`${kind} ${id} (${legacyId})`);
      return;
    }
    if (entry.from !== cfg.episode) return;
    const o = (p.trigger_overrides || []).find(x => x.kind === kind && x.id === id && x.legacy === legacyId) || anchors[legacyId];
    if (!o) throw new Error(`no anchor for ${kind} ${id} trigger ${legacyId}`);
    entry.triggered_by_scene_id = o.scene;
    entry.triggered_at_time = o.t;
    entry.triggered_by_legacy_scene_id = legacyId;
    report.triggers.push(`${kind} ${id}: ${legacyId} → ${o.scene} @ ${o.t}`);
  };
  for (const c of db.characters) {
    (c.state_timeline || []).forEach(e => fix(e, 'state', c.character_id));
    (c.motivations_timeline || []).forEach(e => fix(e, 'motiv', c.character_id));
  }
  for (const r of db.relationships || []) (r.timeline || []).forEach(e => fix(e, 'rel', `${r.source}>${r.target}`));

  // 3b. relationship entries that lack a time, or describe later events, get an anchor
  report.relation_patches = [];
  for (const rp of p.relation_patches || []) {
    const rel = (db.relationships || []).find(r => r.source === rp.source && r.target === rp.target);
    const entry = rel && rel.timeline.find(e => e.from === cfg.episode && e.relation_zh === rp.relation_zh && !Number.isFinite(e.triggered_at_time));
    if (!entry) throw new Error(`relation patch ${rp.source}>${rp.target} "${rp.relation_zh}" matches no untimed ${cfg.episode} entry`);
    entry.triggered_by_scene_id = rp.scene;
    entry.triggered_at_time = rp.t;
    if (rp.summary_zh) { entry.summary_zh_original = entry.summary_zh; entry.summary_zh = rp.summary_zh; }
    report.relation_patches.push(`${rp.source}>${rp.target} ${rp.relation_zh} @ ${rp.t}`);
  }

  // 4. names: standard spellings, other names and who-calls-whom, each checked against the
  // subtitles / recorded on-screen text before it is merged
  const namesPath = path.join(SERVER, 'scripts', 'seed', 'episodes', `${cfg.video_id}.names.json`);
  report.names = null;
  if (fs.existsSync(namesPath)) {
    const cues = parseSrt(fs.readFileSync(path.resolve(SERVER, cfg.srt), 'utf8'));
    const verified = verifyNames(readJson(namesPath), {
      cues, sceneKb: readJson(ctx.out('scene.json')), characterIds: new Set(db.characters.map(c => c.character_id)),
      shortNames: new Map(db.characters.map(c => [c.character_id, String(c.display_name_zh || '').split('·')[0]])),
    });
    if (verified.errors.length) throw new Error(`names file has entries that are not in the subtitles:\n  ${verified.errors.join('\n  ')}`);
    applyNames(db, verified, { episode: cfg.episode, recorded: { source: path.basename(namesPath), date: new Date().toISOString().slice(0, 10) } });
    // names collected from the web for the whole show (matching only, never shown)
    const webPath = path.join(SERVER, 'scripts', 'seed', 'names', `${cfg.show_id}.web.json`);
    const web = fs.existsSync(webPath) ? applyWebNames(db, readJson(webPath)) : null;
    if (web) writeJson(path.join(ctx.work, 'review', 'web-names-rejected.json'), web.rejected);
    report.web_names = web ? { kept: web.kept, rejected: web.rejected.length } : null;
    // plot events of this episode close the names they end (nothing is deleted)
    const eventsPath = path.join(SERVER, 'scripts', 'seed', 'names', `${cfg.show_id}.verified-events.json`);
    const checked = fs.existsSync(eventsPath) ? readJson(eventsPath).events.filter(e => e.episode === cfg.episode) : [];
    report.closures = closeByEvents(db, { episode: cfg.episode, verified: checked });
    // the index is derived; a spelling owned by two characters is a data error
    const idx = indexReport(buildNameIndex(db));
    report.index = { hard_collisions: idx.hard, contextual: idx.contextual.length };
    if (idx.hard.length) throw new Error(`name index: spellings shared by two characters:\n  ${idx.hard.map(h => `${h.term} → ${h.characters.join(', ')}`).join('\n  ')}`);
    const fixed = normalizeNames(db, transliterationMap(db));
    report.names = { standard: verified.standard.length, also_known_as: verified.aka.length, address: verified.address.length, db_strings_normalized: fixed };
  }

  writeJson(kbPaths.charactersDb(cfg.show_id), db);
  writeJson(path.join(ctx.work, 'review', 'promotion-characters.json'), report);
  console.log(`chars: +${report.added.length} characters, aliases on ${report.aliases.length}, ${report.triggers.length} triggers re-anchored, ${report.dropped_triggers.length} dropped; ${renamed} draft files re-keyed`
    + (report.names ? `; names: ${report.names.standard} standard, ${report.names.also_known_as} other names, ${report.names.address} address terms, ${report.names.db_strings_normalized} DB strings normalized` : '')
    + (report.closures ? `; closed by plot events ${report.closures.length}` : '')
    + (report.web_names ? `; web names kept ${report.web_names.kept}, rejected ${report.web_names.rejected}` : ''));
}

// ------------------------------------------------------------------ carry
function sceneAtTime(scenes, t) {
  return scenes.find(s => s.start_time <= t && t < s.end_time) || null;
}

function stepCarry(ctx) {
  const { cfg, p } = ctx;
  const sceneKb = readJson(ctx.out('scene.json'));
  const scenes = sceneKb.scenes;
  const report = { stance: [], symbols_kept: 0, symbols_dropped: [], riffs_legacy: 0, riffs_new: 0, riffs_dropped: [] };

  // stance: the old hand-written triggers, each moved to the second its content has aired
  const oldStance = readJson(path.join(ctx.legacy, 'stance.json'));
  const anchors = p.stance_anchors || {};
  const triggers = oldStance.triggers.map((t) => {
    const ts = anchors[t.trigger_id];
    if (!Number.isFinite(ts)) throw new Error(`no stance anchor for ${t.trigger_id}`);
    const sc = sceneAtTime(scenes, ts);
    if (!sc) throw new Error(`stance anchor ${t.trigger_id}@${ts} is in no scene`);
    if (ts !== t.timestamp) report.stance.push(`${t.trigger_id}: ${t.timestamp} → ${ts}`);
    return { ...t, timestamp: ts, scene_id: sc.scene_id };
  }).sort((a, b) => a.timestamp - b.timestamp);
  writeJson(ctx.out('stance.json'), { ...oldStance, _notes: [...(oldStance._notes || []), '时间戳已按 Seed 拉片的场景证据重新校准（scripts/seed/promote.js）。'], triggers });

  // scene hotspots: old per-shot symbols → the new scene containing that shot, shown at the
  // shot's second; anything that sat in a non-story scene (title sequence) is dropped
  const oldScenes = readJson(path.join(ctx.legacy, 'scene.json')).scenes;
  for (const s of scenes) s.symbols = [];
  for (const o of oldScenes) {
    for (const sym of o.symbols || []) {
      const sc = sceneAtTime(scenes, o.start_time);
      if (!sc || sc.scene_type !== 'story') {
        report.symbols_dropped.push(`${sym.symbol_id} @ ${o.start_time}（${sc ? sc.title : '无场景'}）`);
        continue;
      }
      const prev = sc.symbols.find(x => x.symbol_id === sym.symbol_id);
      if (prev) { (prev.also_at = prev.also_at || []).push(r3(o.start_time)); continue; }
      sc.symbols.push({ ...sym, evidence_t: r3(o.start_time), legacy_scene_id: o.scene_id, source: sym.source || 'legacy_scene_hotspot' });
      report.symbols_kept++;
    }
  }
  // hotspots live inside scene.json for this video (hotspot tools read and write them there)
  if (fs.existsSync(ctx.out('symbols.json'))) fs.renameSync(ctx.out('symbols.json'), ctx.out('symbols.analysis-draft.json'));
  // symbols from the deep analysis are fused in, not swapped in: one that names a concept the
  // old hotspots already have lends that hotspot its reading (same scene) or adds an occurrence
  // under the old id; a new concept becomes a new hotspot
  report.symbols_fused = [];
  report.symbols_added = [];
  const analysisPath = ctx.out('symbols.analysis-draft.json');
  if (fs.existsSync(analysisPath)) {
    const draftSym = readJson(analysisPath);
    const mergeMap = p.symbol_merge || {};
    const byScene = new Map(scenes.map(s => [s.scene_id, s]));
    for (const ds of draftSym.scenes || []) {
      const sc = byScene.get(ds.scene_id);
      if (!sc) continue;
      for (const sym of ds.symbols || []) {
        const id = mergeMap[sym.symbol_id] || sym.symbol_id;
        const analysis = (draftSym.symbol_analysis || {})[sym.symbol_id] || {};
        const reading = {
          deep_reading: sym.deep_reading, meaning_zh: sym.meaning_zh, viewer_takeaway: sym.viewer_takeaway,
          selection_basis: analysis.selection_basis || null, expressive_function: analysis.expressive_function || null,
        };
        const prev = sc.symbols.find(x => x.symbol_id === id);
        if (prev) {
          for (const [k, v] of Object.entries(reading)) if (v && !prev[k]) prev[k] = v;
          prev.reading_source = 'kb_analysis';
          report.symbols_fused.push(`${ds.scene_id} ${sym.symbol_id} → ${id}`);
        } else {
          sc.symbols.push({
            symbol_id: id, confidence: sym.confidence, evidence_in_frame: sym.evidence_in_frame, evidence_t: r3(sym.evidence_t),
            category: sym.category, ...reading, bbox: null, source: 'kb_analysis',
          });
          report.symbols_added.push(`${ds.scene_id} ${id}`);
        }
      }
      sc.symbols.sort((a, b) => a.evidence_t - b.evidence_t);
    }
  }
  // beats inside scenes, from the hand-written list next to the episode config
  const beatsPath = path.join(SERVER, 'scripts', 'seed', 'episodes', `${cfg.video_id}.beats.json`);
  report.beats = fs.existsSync(beatsPath) ? applyBeats(sceneKb, readJson(beatsPath)) : 0;
  writeJson(ctx.out('scene.json'), sceneKb);

  // riffs: old curated ones stay; new ones are added unless they quote the same moment
  const draftPath = fs.existsSync(ctx.out('dialogue_riffs.analysis-draft.json')) ? ctx.out('dialogue_riffs.analysis-draft.json') : ctx.out('dialogue_riffs.json');
  const draft = readJson(draftPath);
  if (draftPath === ctx.out('dialogue_riffs.json')) fs.copyFileSync(draftPath, ctx.out('dialogue_riffs.analysis-draft.json'));
  const legacyShow = path.join(ctx.legacy, 'show-dialogue_riffs.json');
  const oldRiffs = fs.existsSync(legacyShow) ? readJson(legacyShow).riffs.filter(r => r.video_id === cfg.video_id) : [];
  const fresh = draft.riffs.filter((r) => {
    const clash = oldRiffs.find(o => Math.abs(o.anchor.start_time - r.anchor.start_time) <= 20);
    if (clash) report.riffs_dropped.push(`${r.riff_id}（与 ${clash.riff_id} 是同一处）`);
    return !clash;
  });
  report.riffs_legacy = oldRiffs.length;
  report.riffs_new = fresh.length;
  writeJson(ctx.out('dialogue_riffs.json'), {
    ...draft,
    _notes: ['旧的人工台词解读保留；Seed 拉片 + 深度分析新增的台词解读没有英文原句和互动数据。'],
    riffs: [...oldRiffs, ...fresh].sort((a, b) => a.anchor.start_time - b.anchor.start_time),
  });
  writeJson(path.join(ctx.work, 'review', 'promotion-carry.json'), report);
  console.log(`carry: stance ${triggers.length} (${report.stance.length} re-timed); hotspots kept ${report.symbols_kept}, dropped ${report.symbols_dropped.length}, fused ${report.symbols_fused.length}, added ${report.symbols_added.length}; riffs ${oldRiffs.length} old + ${fresh.length} new (${report.riffs_dropped.length} duplicates dropped); beats ${report.beats}`);
}

// ------------------------------------------------------------------ write
function stepWrite(ctx) {
  const { cfg } = ctx;
  const dir = kbPaths.videoDir(cfg.video_id);
  const files = ['scene.json', 'storyline.json', 'stance.json', 'dialogue_riffs.json', 'narrative.json', 'objects.json'];
  // generated text is rewritten to the standard name spellings on the way in; subtitles,
  // quoted lines and evidence quotes stay verbatim
  const pairs = transliterationMap(readJson(kbPaths.charactersDb(cfg.show_id)));
  let normalized = 0;
  for (const f of files) {
    if (!fs.existsSync(ctx.out(f))) throw new Error(`write: draft ${f} is missing`);
    const doc = readJson(ctx.out(f));
    normalized += normalizeNames(doc, pairs);
    writeJson(path.join(dir, f), doc);
  }
  // the season file's hand-written entry for this episode: standard spellings, and key-event
  // times moved to the second the event airs
  const seasonNo = Number(/S(\d+)/.exec(cfg.episode)[1]);
  const seasonPath = path.join(kbPaths.seasonsDir(), `${cfg.show_id}.season-${seasonNo}.json`);
  if (fs.existsSync(seasonPath)) {
    const season = readJson(seasonPath);
    const ep = (season.episodes || []).find(e => e.video_id === cfg.video_id);
    if (ep) {
      normalized += normalizeNames(ep, pairs);
      const moves = ctx.p.season_key_event_times || {};
      for (const ev of ep.key_events || []) if (typeof moves[ev.t] === 'string') ev.t = moves[ev.t];
      (ep.key_events || []).sort((a, b) => String(a.t).localeCompare(String(b.t)));
      writeJson(seasonPath, season);
    }
  }
  // keyframes: served from server/kb/frames in dev and from client/public in deploys
  const src = path.join(ctx.work, 'out', 'frames', cfg.video_id);
  let frames = 0;
  for (const dest of [path.join(kbPaths.KB_ROOT, 'frames', cfg.video_id), path.join(SERVER, '..', 'client', 'public', 'kb', 'frames', cfg.video_id)]) {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of fs.readdirSync(src)) { fs.copyFileSync(path.join(src, f), path.join(dest, f)); frames++; }
  }
  // this video's riffs now live in its own file
  let moved = 0;
  if (fs.existsSync(ctx.showRiffs)) {
    const show = readJson(ctx.showRiffs);
    const keep = show.riffs.filter(r => r.video_id !== cfg.video_id);
    moved = show.riffs.length - keep.length;
    if (moved) writeJson(ctx.showRiffs, { ...show, riffs: keep });
  }
  console.log(`write: ${normalized} strings normalized to standard names; ${files.length} files → ${path.relative(SERVER, dir)}; ${frames / 2} keyframes × 2 locations; ${moved} riffs moved out of the show-level file`);
}

// ------------------------------------------------------------------ scan
// This episode's subtitles against the name index, as of each line: what is known, what is
// new (candidates for the names file), what conflicts, which web nicknames were said on air.
function stepScan(ctx) {
  const { cfg } = ctx;
  const db = readJson(kbPaths.charactersDb(cfg.show_id));
  const sceneKb = readJson(kbPaths.sceneKb(cfg.video_id));
  const cues = parseSrt(fs.readFileSync(path.resolve(SERVER, cfg.srt), 'utf8'));
  const speakerByCue = new Map();
  for (const s of sceneKb.scenes) for (const d of s.key_dialogue || []) if (d.speaker_id) speakerByCue.set(d.srt_index, d.speaker_id);
  const sceneOf = (t, i) => {
    const s = sceneKb.scenes.find(x => x.start_time <= t && t < x.end_time);
    const present = s ? s.characters.filter(c => (c.on_screen || []).some(([a, b]) => a - 30 <= t && t <= b + 30)).map(c => c.id) : [];
    return { present, speaker: speakerByCue.get(i) || null };
  };
  const res = scanSubtitles(buildNameIndex(db), cues, { episode: cfg.episode, sceneOf });
  writeJson(path.join(ctx.work, 'review', 'names-scan.json'), res);
  console.log(`scan: ${res.known} mentions resolved, ${res.unknown.length} unknown terms, ${res.conflict.length} unresolved in context, ${res.awakened.length} web nicknames said on air`);
}

function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf('--step');
  const step = i >= 0 ? args[i + 1] : null;
  const config = args.find((a, k) => !a.startsWith('--') && k !== i + 1);
  const steps = { chars: stepChars, carry: stepCarry, write: stepWrite, scan: stepScan };
  if (!config || !steps[step]) {
    console.error('usage: node scripts/seed/promote.js <episode-config.json> --step chars|carry|write|scan');
    process.exit(1);
  }
  steps[step](load(config));
}

if (require.main === module) main();
module.exports = { renameTokens, sceneAtTime };
