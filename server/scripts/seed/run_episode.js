#!/usr/bin/env node
// Seed 拉片: whole episode → evidence (pass 1, video) → knowledge drafts (pass 2, text).
//
// Usage:
//   node scripts/seed/run_episode.js <episode-config.json> [--stage <name>] [--dry-run] [--only <n,...>] [--redo]
//
// Stages (run in order; each one skips work already done unless --redo):
//   plan       segment plan cut at plot-friendly points (no network)
//   cut        ffmpeg-cut each segment from the full video (no network)
//   video      upload segment (Files API) + Seed watches it → raw/video-NN.json
//   merge      episode timeline, cross-segment joins, ID / dialogue checks → out/scene.json
//   keyframes  one frame per new scene (no network)
//   identity   people outside the character DB: grouped and named from subtitle evidence (Seed)
//   recheck    people still unknown: Seed re-watches a short clip at 3 fps
//   knowledge  deep analysis (model from AI_KB_ANALYSIS_*) → storyline / stance / symbols / riffs
//   roles      what each visual detail does in its scene + cross-scene object tracking
//   narrative  legacy builder on the drafts + claim/belief extraction (same analysis model)
//   diff       old vs new report
// Everything lands in uploads/seed/<video_id>/ (git-ignored). Nothing under kb/ is touched.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), override: true, quiet: true });
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const kbPaths = require('../../lib/kb-paths');
const { parseSrt } = require('../../lib/srt');
const { planSegments, nextRollingSegment, cuesForSegment } = require('../../lib/seed/segments');
const { buildRoster } = require('../../lib/seed/roster');
const { VIDEO_FACTS_SCHEMA, videoSystemPrompt, buildVideoUserPrompt } = require('../../lib/seed/video-pass');
const {
  absolutizeSegment, mergeAcrossSegments, mapOldScenes, recheckOldCharacters, buildSceneKb,
} = require('../../lib/seed/merge');

const SERVER = path.join(__dirname, '..', '..');
const STAGES = ['plan', 'cut', 'video', 'merge', 'keyframes', 'identity', 'recheck', 'knowledge', 'roles', 'narrative', 'diff'];

function parseArgs(argv) {
  const opts = { config: null, stage: null, dryRun: false, only: null, redo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stage') opts.stage = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--redo') opts.redo = true;
    else if (a === '--only') opts.only = new Set(argv[++i].split(',').map(Number));
    else if (!opts.config) opts.config = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.config) throw new Error('usage: run_episode.js <episode-config.json> [--stage name] [--dry-run] [--only 1,2] [--redo]');
  if (opts.stage && !STAGES.includes(opts.stage)) throw new Error(`unknown stage ${opts.stage}; one of ${STAGES.join(', ')}`);
  return opts;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
// Windows can briefly lock the target (indexer / antivirus / an editor): retry the swap.
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (err) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
}
function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(v, null, 2)}
`);
  renameRetry(tmp, p);
}
const pad = (n) => String(n).padStart(2, '0');

function loadContext(configPath) {
  const cfgPath = path.resolve(SERVER, configPath);
  const cfg = readJson(cfgPath);
  const rel = (p) => path.resolve(SERVER, p); // config paths are server-relative
  const ctx = {
    cfg,
    videoPath: rel(cfg.video),
    srtPath: rel(cfg.srt),
    work: path.join(SERVER, 'uploads', 'seed', cfg.video_id),
  };
  for (const p of [ctx.videoPath, ctx.srtPath]) if (!fs.existsSync(p)) throw new Error(`missing input ${p}`);
  ctx.cues = parseSrt(fs.readFileSync(ctx.srtPath, 'utf8'));
  ctx.charDb = readJson(kbPaths.charactersDb(cfg.show_id));
  ctx.roster = buildRoster(ctx.charDb, { episode: cfg.episode, aliases: cfg.subtitle_aliases || {} });
  const oldScenePath = kbPaths.sceneKb(cfg.video_id);
  ctx.oldSceneKb = fs.existsSync(oldScenePath) ? readJson(oldScenePath) : null;
  ctx.progressPath = path.join(ctx.work, 'progress.json');
  ctx.progress = fs.existsSync(ctx.progressPath) ? readJson(ctx.progressPath) : { segments: {} };
  ctx.saveProgress = () => writeJson(ctx.progressPath, ctx.progress);
  ctx.model = process.env.AI_SEED_VIDEO_MODEL || process.env.ARK_MODEL;
  return ctx;
}

function ffprobeDuration(file) {
  const r = spawnSync(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  return Number(r.stdout.trim());
}

function logUsage(ctx, entry) {
  fs.mkdirSync(ctx.work, { recursive: true });
  fs.appendFileSync(path.join(ctx.work, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// ---------------------------------------------------------------- plan
function stagePlan(ctx, opts) {
  const planPath = path.join(ctx.work, 'segments.json');
  if (fs.existsSync(planPath) && !opts.redo) {
    ctx.plan = readJson(planPath);
    return;
  }
  const duration = ffprobeDuration(ctx.videoPath);
  const shotBounds = ctx.oldSceneKb ? ctx.oldSceneKb.scenes.map(s => s.start_time).filter(Number.isFinite) : [];
  const seg = ctx.cfg.segment || {};
  const segments = planSegments({
    duration, cues: ctx.cues, shotBounds, target: seg.target, minLen: seg.min, maxLen: seg.max,
  });
  ctx.plan = { video_id: ctx.cfg.video_id, duration, fps: ctx.cfg.video_fps, segments };
  if (!opts.dryRun) writeJson(planPath, ctx.plan);
  console.log(`plan: ${segments.length} segments over ${duration.toFixed(1)} s`);
  for (const s of segments) {
    const n = cuesForSegment(ctx.cues, s).length;
    console.log(`  #${pad(s.index)} ${s.start.toFixed(1)}–${s.end.toFixed(1)} (${(s.end - s.start).toFixed(0)} s, ${n} cues)`);
  }
}

// ---------------------------------------------------------------- cut
function clipPath(ctx, s) {
  return path.join(ctx.work, 'clips', `seg-${pad(s.index)}.mp4`);
}

function stageCut(ctx, opts) {
  fs.mkdirSync(path.join(ctx.work, 'clips'), { recursive: true });
  for (const s of ctx.plan.segments) {
    if (opts.only && !opts.only.has(s.index)) continue;
    const out = segmentClip(ctx, s);
    if (fs.existsSync(out) && !opts.redo) continue;
    if (opts.dryRun) { console.log(`cut: would write ${out}`); continue; }
    const tmp = out.replace(/\.mp4$/, '.part.mp4');
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(s.start), '-to', String(s.end), '-i', ctx.videoPath,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', tmp];
    const r = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', args, { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ffmpeg failed on segment ${s.index}: ${r.stderr}`);
    fs.renameSync(tmp, out);
    console.log(`cut: seg-${pad(s.index)} ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
  }
}

// ---------------------------------------------------------------- video
function rawVideoPath(ctx, s) {
  return path.join(ctx.work, 'raw', `video-${pad(s.index)}.json`);
}

function rollingClipPath(ctx, s) {
  return path.join(ctx.work, 'clips', `seg-${pad(s.index)}_${Math.round(s.start)}-${Math.round(s.end)}.mp4`);
}

function segmentClip(ctx, s) {
  return s.rolling ? rollingClipPath(ctx, s) : clipPath(ctx, s);
}

function cutClip(ctx, s, out) {
  const tmp = out.replace(/\.mp4$/, '.part.mp4');
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(s.start), '-to', String(s.end), '-i', ctx.videoPath,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', tmp];
  const r = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed on segment ${s.index}: ${r.stderr}`);
  fs.renameSync(tmp, out);
}

// Last scene the next call should know about (rolling: the last one this segment keeps).
function keptScenes(ctx, s) {
  const p = rawVideoPath(ctx, s);
  if (!fs.existsSync(p)) return null;
  const scenes = readJson(p).data.scenes || [];
  if (s.keep_until == null) return scenes;
  return scenes.filter(x => s.start + Number(x.start) < s.keep_until - 0.5);
}

function previousTail(ctx, s) {
  const prev = ctx.plan.segments.find(x => x.index === s.index - 1);
  const scenes = prev && keptScenes(ctx, prev);
  const last = scenes && scenes[scenes.length - 1];
  return last ? { title: last.title, location: last.location, characters: (last.characters || []).map(c => c.id) } : null;
}

async function watchSegment(ctx, opts, s, { ai, system }) {
  const rawPath = rawVideoPath(ctx, s);
  if (fs.existsSync(rawPath) && !opts.redo) {
    const raw = readJson(rawPath);
    if (raw.segment.start === s.start && raw.segment.end === s.end) return true;
    fs.renameSync(rawPath, rawPath.replace(/\.json$/, `.stale-${Date.now()}.json`)); // bounds changed
  }
  const total = s.rolling ? '?' : ctx.plan.segments.length;
  const user = buildVideoUserPrompt({
    episode: ctx.cfg.episode, segment: s, segmentCount: total,
    cues: cuesForSegment(ctx.cues, s), roster: ctx.roster, previousTail: previousTail(ctx, s),
  });
  const { provider, model } = ai.providerFor('seed_video');
  let st = ctx.progress.segments[s.index];
  // an entry without recorded bounds belongs to the old fixed plan: never reuse it for a rolling segment
  if (!st || ((st.start != null || s.rolling) && (st.start !== s.start || st.end !== s.end))) st = {};
  st.start = s.start;
  st.end = s.end;
  ctx.progress.segments[s.index] = st;
  if (st.file_id) {
    try {
      if ((await provider.getFile(st.file_id)).status !== 'active') st.file_id = null;
    } catch { st.file_id = null; }
  }
  const clip = segmentClip(ctx, s);
  if (!fs.existsSync(clip)) cutClip(ctx, s, clip);
  if (!st.file_id) {
    console.log(`video #${pad(s.index)} [${s.start.toFixed(1)}–${s.end.toFixed(1)}]: uploading…`);
    st.file_id = (await provider.uploadVideo(clip, { fps: ctx.plan.fps, model })).id;
    st.uploaded_at = new Date().toISOString();
    ctx.saveProgress();
  }
  console.log(`video #${pad(s.index)}: Seed watching ${(s.end - s.start).toFixed(0)} s…`);
  const t0 = Date.now();
  st.attempts = (st.attempts || 0) + 1;
  try {
    const res = await provider.generateStructuredRaw({
      system, model, schema: VIDEO_FACTS_SCHEMA, schemaName: 'video_facts', maxTokens: 32000,
      messages: [{ role: 'user', content: [{ type: 'video', fileId: st.file_id }, { type: 'text', text: user }] }],
    });
    writeJson(rawPath, {
      segment: { index: s.index, start: s.start, end: s.end }, model, mode: res.mode, usage: res.usage,
      prompt_hash: crypto.createHash('sha256').update(system + user).digest('hex').slice(0, 16),
      user_prompt: user, data: res.data, response: res.raw,
    });
    st.status = 'done';
    st.usage = res.usage;
    delete st.error;
    logUsage(ctx, { stage: 'video', segment: s.index, model, mode: res.mode, usage: res.usage, ms: Date.now() - t0 });
    console.log(`  ok: ${res.data.scenes.length} scenes, tokens in ${res.usage?.prompt_tokens} out ${res.usage?.completion_tokens} (${((Date.now() - t0) / 1000).toFixed(0)} s, ${res.mode})`);
    return true;
  } catch (err) {
    st.status = 'failed';
    st.error = String(err.message || err).slice(0, 500);
    if (err.raw) writeJson(rawPath.replace(/\.json$/, '.failed.json'), { segment: s, error: st.error, response: err.raw });
    logUsage(ctx, { stage: 'video', segment: s.index, error: st.error, usage: err.raw?.usage || null });
    console.error(`  FAILED: ${st.error}`);
    return false;
  } finally {
    ctx.saveProgress();
  }
}

async function stageVideo(ctx, opts) {
  const ai = require('../../lib/ai');
  const system = videoSystemPrompt({ showId: ctx.cfg.show_id, episode: ctx.cfg.episode });
  const seg = ctx.cfg.segment || {};
  const rollingFrom = seg.rolling_from || null;
  if (opts.dryRun) {
    for (const s of ctx.plan.segments) {
      if (rollingFrom && s.index >= rollingFrom) break;
      console.log(`video #${pad(s.index)}: ${s.start.toFixed(1)}–${s.end.toFixed(1)}`);
    }
    if (rollingFrom) console.log(`segments from #${rollingFrom} are planned one at a time from Seed's scene boundaries`);
    return;
  }
  // fixed part
  for (const s of ctx.plan.segments) {
    if (rollingFrom && s.index >= rollingFrom) break;
    if (opts.only && !opts.only.has(s.index)) continue;
    if (!(await watchSegment(ctx, opts, s, { ai, system }))) {
      console.error(`stopping at segment ${s.index}; re-run to resume`);
      return;
    }
  }
  if (!rollingFrom || opts.only) return;
  // rolling part: drop the fixed plan from rollingFrom on, then extend one segment at a time
  ctx.plan.segments = ctx.plan.segments.filter(s => s.index < rollingFrom || s.rolling);
  ctx.plan.rolling_from = rollingFrom;
  const shotBounds = ctx.oldSceneKb ? ctx.oldSceneKb.scenes.map(s => s.start_time).filter(Number.isFinite) : [];
  const rollOpts = {
    duration: ctx.plan.duration, cues: ctx.cues, shotBounds,
    target: seg.rolling_target || 300, minLen: seg.rolling_min || 180, maxLen: seg.rolling_max || 420,
  };
  // rolling segments already planned (resume) are watched first if they have no result yet
  for (const s of ctx.plan.segments.filter(x => x.rolling)) {
    if (!(await watchSegment(ctx, opts, s, { ai, system }))) {
      console.error(`stopping at segment ${s.index}; re-run to resume`);
      return;
    }
  }
  for (;;) {
    const prev = ctx.plan.segments[ctx.plan.segments.length - 1];
    if (!fs.existsSync(rawVideoPath(ctx, prev))) return; // fixed part incomplete
    let next = ctx.plan.segments.find(s => s.index === prev.index + 1);
    if (!next) {
      const scenes = readJson(rawVideoPath(ctx, prev)).data.scenes || [];
      const step = nextRollingSegment(prev, scenes[scenes.length - 1], rollOpts);
      if (!step) break;
      if (step.keepUntil != null) prev.keep_until = step.keepUntil;
      next = step.next;
      ctx.plan.segments.push(next);
      writeJson(path.join(ctx.work, 'segments.json'), ctx.plan);
      console.log(`rolling: #${pad(next.index)} ${next.start.toFixed(1)}–${next.end.toFixed(1)}`
        + (step.keepUntil != null ? ` (re-watches #${pad(prev.index)}'s unfinished last scene)` : ''));
    }
    if (!(await watchSegment(ctx, opts, next, { ai, system }))) {
      console.error(`stopping at segment ${next.index}; re-run to resume`);
      return;
    }
  }
  console.log(`video pass complete: ${ctx.plan.segments.length} segments`);
}

// ---------------------------------------------------------------- merge
function stageMerge(ctx, opts) {
  const missing = ctx.plan.segments.filter(s => !fs.existsSync(rawVideoPath(ctx, s)));
  if (missing.length) throw new Error(`merge: video pass missing for segments ${missing.map(s => s.index).join(', ')}`);
  const issues = [];
  const rosterIds = new Set(ctx.roster.map(r => r.id));
  const bySeg = ctx.plan.segments.map(s => absolutizeSegment(readJson(rawVideoPath(ctx, s)).data, s, {
    rosterIds, cues: ctx.cues, fps: ctx.plan.fps, issues,
  }));
  const merged = mergeAcrossSegments(bySeg, { issues });
  const sceneKb = buildSceneKb(merged, {
    meta: { ...ctx.cfg, duration: ctx.plan.duration, model: ctx.model }, cues: ctx.cues,
  });
  const oldScenes = ctx.oldSceneKb ? ctx.oldSceneKb.scenes : [];
  const mapping = mapOldScenes(oldScenes, sceneKb.scenes);
  for (const s of sceneKb.scenes) s.legacy_scene_ids = mapping.newToOld[s.scene_id];
  const recheck = recheckOldCharacters(oldScenes, sceneKb.scenes);
  const unknowns = [];
  for (const s of sceneKb.scenes) {
    for (const c of s.characters) {
      if (c.id.startsWith('unknown_')) unknowns.push({ scene_id: s.scene_id, id: c.id, note: c.note, on_screen: c.on_screen });
      else if (c.confidence === 'low') issues.push({ kind: 'low_confidence_character', where: s.scene_id, value: c.id });
    }
  }
  if (opts.dryRun) { console.log(`merge: ${sceneKb.scenes.length} scenes, ${issues.length} issues (dry run, nothing written)`); return; }
  writeJson(path.join(ctx.work, 'out', 'scene.json'), sceneKb);
  writeJson(path.join(ctx.work, 'out', 'scene-id-map.json'), mapping);
  writeJson(path.join(ctx.work, 'review', 'issues.json'), issues);
  writeJson(path.join(ctx.work, 'review', 'unknown-characters.json'), unknowns);
  writeJson(path.join(ctx.work, 'review', 'old-character-recheck.json'), recheck);
  const counts = issues.reduce((m, i) => ({ ...m, [i.kind]: (m[i.kind] || 0) + 1 }), {});
  console.log(`merge: ${sceneKb.scenes.length} scenes (${sceneKb.scenes.filter(s => s.scene_type === 'story').length} story); `
    + `unknown people ${unknowns.length}; old-character disagreements in ${recheck.length} scenes; issues ${JSON.stringify(counts)}`);
}

// ---------------------------------------------------------------- keyframes
function stageKeyframes(ctx, opts) {
  const sceneKb = readJson(path.join(ctx.work, 'out', 'scene.json'));
  const dir = path.join(ctx.work, 'out', 'frames', ctx.cfg.video_id);
  fs.mkdirSync(dir, { recursive: true });
  for (const s of sceneKb.scenes) {
    const out = path.join(dir, path.basename(s.keyframe));
    if (fs.existsSync(out) && !opts.redo) continue;
    if (opts.dryRun) continue;
    const t = s.start_time + (s.end_time - s.start_time) / 2;
    const r = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', ctx.videoPath,
      '-frames:v', '1', '-q:v', '3', out], { encoding: 'utf8' });
    if (r.status !== 0) console.error(`keyframe ${s.scene_id} failed: ${r.stderr}`);
  }
  console.log(`keyframes: ${dir}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ctx = loadContext(opts.config);
  const knowledge = () => require('./knowledge');
  const runners = {
    plan: () => stagePlan(ctx, opts),
    cut: () => stageCut(ctx, opts),
    video: () => stageVideo(ctx, opts),
    merge: () => stageMerge(ctx, opts),
    keyframes: () => stageKeyframes(ctx, opts),
    identity: () => knowledge().stageIdentity(ctx, opts),
    recheck: () => knowledge().stageRecheck(ctx, opts),
    knowledge: () => knowledge().stageKnowledge(ctx, opts),
    roles: () => knowledge().stageRoles(ctx, opts),
    narrative: () => knowledge().stageNarrative(ctx, opts),
    diff: () => knowledge().stageDiff(ctx, opts),
  };
  const order = opts.stage ? STAGES.slice(0, STAGES.indexOf(opts.stage) + 1) : STAGES;
  for (const name of order) {
    // earlier stages only load/skip when a later stage is named; plan always loads
    if (opts.stage && name !== opts.stage && name !== 'plan') continue;
    await runners[name]();
    if (name === 'video') {
      const failed = ctx.plan.segments.filter(s => !fs.existsSync(rawVideoPath(ctx, s)));
      if (failed.length && !opts.dryRun) {
        console.error(`stopping: video pass incomplete for segments ${failed.map(s => s.index).join(', ')} — re-run to resume`);
        process.exitCode = 1;
        return;
      }
    }
    if (opts.dryRun && ['video'].includes(name)) break;
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { parseArgs, STAGES, segmentClip };
