#!/usr/bin/env node
// Usage: node scripts/narrative/extract.js <videoId> [--refresh]
//          [--scene <path>] [--narrative <path>] [--out <path>] [--srt <path>] [--characters <path>] [--task <ai task>]
// The path flags point the run at draft files (e.g. Seed 拉片 drafts) instead of kb/videos/<id>/;
// --task picks the router task (default character_graph).
// Fills uncovered scenes with model gap events, then asks the model for claims / beliefs /
// open questions per event (in start order). Re-running replaces every source==='model'
// record; legacy records are never touched. Model responses are cached per input hash in
// scripts/narrative/.cache/ (--refresh ignores the cache). Nothing is written unless the
// validator reports 0 errors.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), override: true });
const fs = require('fs');
const crypto = require('crypto');
const kbPaths = require('../../lib/kb-paths');
const { parseSrt } = require('../../lib/srt');
const { EXTRACTION_SCHEMA } = require('../../lib/narrative-schema');
const { validateNarrative } = require('../../lib/narrative-validate');
const {
  proposeGapEvents, splitEventWindows, buildExtractionInput, acceptExtraction, extractionSystemPrompt,
} = require('../../lib/narrative-extract');

const PRIOR_CLAIMS_LIMIT = 40;
const CACHE_DIR = path.join(__dirname, '.cache');
const COLLECTIONS = ['events', 'claims', 'links', 'beliefs', 'questions', 'character_overlays'];
const MODEL_OWNED = ['events', 'claims', 'beliefs', 'questions'];

// OpenAI strict mode (the router fallback) needs every property listed as required.
const SCHEMA = {
  ...EXTRACTION_SCHEMA,
  required: ['title', 'summary', ...EXTRACTION_SCHEMA.required],
  properties: {
    ...EXTRACTION_SCHEMA.properties,
    title: { type: ['string', 'null'] },
    summary: { type: ['string', 'null'] },
  },
};

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function idCounter(doc) {
  const max = {};
  for (const key of COLLECTIONS) {
    for (const r of doc[key] || []) {
      const m = /^([a-z]+)_(\d+)$/.exec(r && r.id);
      if (m) max[m[1]] = Math.max(max[m[1]] || 0, Number(m[2]));
    }
  }
  return (prefix) => {
    max[prefix] = (max[prefix] || 0) + 1;
    return `${prefix}_${String(max[prefix]).padStart(3, '0')}`;
  };
}

async function callModel(ai, { system, user }, { refresh, stats, task = 'character_graph' }) {
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify({ system, user, schema: SCHEMA, task }))
    .digest('hex').slice(0, 24);
  const file = path.join(CACHE_DIR, `${hash}.json`);
  if (!refresh && fs.existsSync(file)) {
    stats.cacheHits++;
    return readJson(file).data;
  }
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      stats.calls++;
      const res = await ai.generateStructured({
        task, system, messages: [{ role: 'user', content: user }],
        schema: SCHEMA, schemaName: 'narrative_extraction', temperature: 0.2, maxTokens: 16384,
      });
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ provider: res.provider, model: res.model, data: res.data }, null, 2));
      return res.data;
    } catch (err) {
      lastErr = err;
      stats.failures++;
      console.warn(`  model call failed (attempt ${attempt}/3): ${err.message}`);
      await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

async function main() {
  const videoId = process.argv[2];
  const refresh = process.argv.includes('--refresh');
  const flag = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? path.resolve(process.argv[i + 1]) : null;
  };
  const taskIdx = process.argv.indexOf('--task');
  const task = taskIdx > 0 ? process.argv[taskIdx + 1] : 'character_graph';
  if (!videoId) {
    console.error('Usage: node scripts/narrative/extract.js <videoId> [--refresh]');
    process.exit(1);
  }
  const ai = require('../../lib/ai');
  const narrativePath = flag('--narrative') || kbPaths.narrativeKb(videoId);
  const outPath = flag('--out') || narrativePath;
  const doc = readJson(narrativePath);
  const sceneKb = readJson(flag('--scene') || kbPaths.sceneKb(videoId));
  const charDb = readJson(flag('--characters') || kbPaths.charactersDb(doc.show_id));
  const srtPath = flag('--srt') || path.join(__dirname, '..', '..', 'uploads', `${videoId}.srt`);
  const srtLines = fs.existsSync(srtPath) ? parseSrt(fs.readFileSync(srtPath, 'utf8')) : [];
  if (!srtLines.length) console.warn(`WARN no subtitles at ${srtPath}`);

  // idempotency: drop previous model output before proposing fresh records
  for (const key of MODEL_OWNED) doc[key] = (doc[key] || []).filter(r => r && r.source !== 'model');
  const nextId = idCounter(doc);
  const charIds = new Set((charDb.characters || []).map(c => c.character_id));
  const sceneById = new Map(sceneKb.scenes.map(s => [s.scene_id, s]));

  const gapEvents = proposeGapEvents(sceneKb, doc.events).map((g) => {
    const participants = [];
    for (const sid of g.scene_ids) {
      for (const c of sceneById.get(sid).characters || []) {
        const cid = c && (c.id || c.character_id);
        if (charIds.has(cid) && !participants.some(p => p.character_id === cid)) participants.push({ character_id: cid, role: 'actor' });
      }
    }
    return {
      id: nextId('ev'), status: 'proposed', source: 'model',
      scene_ids: g.scene_ids, start: g.start, end: g.end, participants,
      title: null, summary: null, story_order: null, story_order_revealed_at: null, legacy_refs: null,
      revealed_at: { episode: doc.episode, t: g.start },
      evidence: [{ kind: 'visual', scene_id: g.scene_ids[0], start: g.start, end: g.end, quote: null, precision: 'exact' }],
    };
  });
  const gapIds = new Set(gapEvents.map(e => e.id));
  const ordered = [...doc.events, ...gapEvents].sort((a, b) => a.start - b.start || a.end - b.end);
  const system = extractionSystemPrompt({ showId: doc.show_id, episode: doc.episode });

  const stats = { calls: 0, cacheHits: 0, failures: 0, failedEvents: [] };
  const out = { claims: [], beliefs: [], questions: [], dropped: [] };
  const keptGaps = [];
  const prior = [];

  for (const event of ordered) {
    // prior-claims rule is per parent event (windows of one event never see each other's claims)
    const priorClaims = prior
      .filter(p => p.event_start < event.start && p.revealed_t <= event.start)
      .slice(-PRIOR_CLAIMS_LIMIT);
    // events longer than 120 s are extracted window by window (claims stay about the parent);
    // gap events are <= 120 s (or one scene) by construction, so they are a single window
    const windows = splitEventWindows(event, sceneKb);
    const isGap = gapIds.has(event.id);
    const newClaims = [];
    for (const [wi, win] of windows.entries()) {
      const label = windows.length > 1 ? `${event.id}#${wi + 1}/${windows.length}` : event.id;
      const { user, castIds } = buildExtractionInput({ event: win, sceneKb, srtLines, charDb, priorClaims });
      let raw;
      try {
        raw = await callModel(ai, { system, user }, { refresh, stats, task });
      } catch (err) {
        stats.failedEvents.push(`${label}: ${err.message}`);
        console.error(`${label}: giving up (${err.message})`);
        if (isGap) break;
        continue;
      }
      if (isGap) {
        const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
        const summary = typeof raw?.summary === 'string' ? raw.summary.trim() : '';
        if (!summary) {
          out.dropped.push(`${event.id}: gap event dropped, model gave no summary`);
          break;
        }
        event.title = title || null;
        event.summary = summary;
        keptGaps.push(event);
      }
      const scenes = win.scene_ids.map(id => sceneById.get(id)).filter(Boolean);
      const res = acceptExtraction(raw, { event: win, castIds, nextId, episode: doc.episode, scenes, srtLines });
      out.claims.push(...res.claims);
      out.beliefs.push(...res.beliefs);
      out.questions.push(...res.questions);
      out.dropped.push(...res.dropped.map(d => `${label} ${d}`));
      newClaims.push(...res.claims);
      console.log(`${label} [${win.start}-${win.end}] claims ${res.claims.length}, beliefs ${res.beliefs.length}, questions ${res.questions.length}, dropped ${res.dropped.length}`);
    }
    for (const c of newClaims) prior.push({ statement: c.statement, event_start: event.start, revealed_t: c.revealed_at.t });
  }

  doc.events.push(...keptGaps);
  doc.claims.push(...out.claims);
  doc.beliefs.push(...out.beliefs);
  doc.questions.push(...out.questions);

  const { errors, warnings } = validateNarrative(doc, { sceneKb, charDb });
  for (const w of warnings) console.warn(`WARN  ${w}`);
  for (const e of errors) console.error(`ERROR ${e}`);
  console.log(`events ${doc.events.length} (gap events proposed ${gapEvents.length}, kept ${keptGaps.length}); `
    + `claims ${out.claims.length}, beliefs ${out.beliefs.length}, questions ${out.questions.length}; dropped ${out.dropped.length}`);
  console.log(`model calls ${stats.calls} (cache hits ${stats.cacheHits}, failed attempts ${stats.failures}, failed events ${stats.failedEvents.length})`);
  for (const d of out.dropped) console.log(`  dropped: ${d}`);
  if (errors.length) {
    console.error(`${errors.length} validation error(s); ${outPath} not written`);
    process.exit(1);
  }
  fs.writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n');
  console.log(`wrote ${outPath}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
