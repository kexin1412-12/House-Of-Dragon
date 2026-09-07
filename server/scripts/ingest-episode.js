#!/usr/bin/env node
/**
 * Episode ingest orchestrator — one command to run the full KB pipeline.
 *
 * Usage:
 *   node scripts/ingest-episode.js <video_path> --srt <srt> --show <showId> --episode S01E06
 *   node scripts/ingest-episode.js <video_path> --srt <srt> --show house-of-the-dragon --episode S01E06 --from stage4
 *   node scripts/ingest-episode.js <video_path> --dry-run
 *
 * Stages:
 *   1  preprocess       — PySceneDetect → scene cuts + keyframes
 *   2  transcribe       — Whisper ASR (skipped when --srt provided)
 *   3  annotate         — GPT-4o vision → plot/shot/narrative
 *   4a enrich-scenes    — Gemini → enhanced scene annotations
 *   4b bind-keyframes   — FFmpeg → refined keyframe timing
 *   4c backfill-chars   — text regex → scene.characters[]
 *   5  bind-locations   — link scenes → canonical locations
 *   6  enrich-insights  — reference knowledge → interpretations
 *   7  build-index      — rebuild retrieval vector index
 *   8a graph-snapshots  — family tree JSON + portraits
 *   8b char-profiles    — LLM character profile cards
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), override: true });
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');

const SERVER_DIR = path.join(__dirname, '..');

// ─── CLI parsing ────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    videoPath: null,
    srt: null,
    showId: 'house-of-the-dragon',
    episode: null,
    videoId: null,
    from: null,
    skip: new Set(),
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--srt' && args[i + 1]) { opts.srt = args[++i]; continue; }
    if (a === '--show' && args[i + 1]) { opts.showId = args[++i]; continue; }
    if (a === '--episode' && args[i + 1]) { opts.episode = args[++i]; continue; }
    if (a === '--id' && args[i + 1]) { opts.videoId = args[++i]; continue; }
    if (a === '--from' && args[i + 1]) { opts.from = args[++i]; continue; }
    if (a === '--skip' && args[i + 1]) { args[++i].split(',').forEach(s => opts.skip.add(s.trim())); continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '-h' || a === '--help') { opts.help = true; continue; }
    if (!opts.videoPath && !a.startsWith('--')) opts.videoPath = a;
  }
  return opts;
}

function printHelp() {
  console.log(`
Episode Ingest Orchestrator
===========================

Usage:
  node scripts/ingest-episode.js <video_path> [options]

Options:
  --srt <path>       Path to .srt subtitle file (skips stage 2 transcribe)
  --show <showId>    Show identifier (default: house-of-the-dragon)
  --episode <tag>    Episode tag, e.g. S01E06 (for spoiler cursor)
  --id <videoId>     Override video_id (default: derived from filename)
  --from <stage>     Resume from a specific stage (e.g. stage4, stage7)
  --skip <stages>    Comma-separated stages to skip (e.g. stage4a,stage6)
  --dry-run          Print what would run without executing
  -h, --help         Show this help

Stages:
  stage1   preprocess        stage4a  enrich-scenes     stage7   build-index
  stage2   transcribe        stage4b  bind-keyframes    stage8a  graph-snapshots
  stage3   annotate          stage4c  backfill-chars    stage8b  char-profiles
                             stage5   bind-locations
                             stage6   enrich-insights

Example:
  node scripts/ingest-episode.js uploads/hotd_s01e06.mp4 \\
    --srt uploads/hotd_s01e06.srt --episode S01E06
`);
}

function sanitizeId(s) {
  return s.replace(/[^a-zA-Z0-9_\-]/g, '_');
}

// ─── Run a child script ─────────────────────────────────────────────
function runScript(scriptPath, args, { label, dryRun }) {
  const cmd = process.execPath;
  const fullArgs = [scriptPath, ...args];
  const display = `node ${path.relative(SERVER_DIR, scriptPath)} ${args.join(' ')}`;

  if (dryRun) {
    console.log(`  [dry-run] ${display}`);
    return Promise.resolve();
  }

  console.log(`  $ ${display}`);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, fullArgs, {
      stdio: ['ignore', 'inherit', 'inherit'],
      cwd: SERVER_DIR,
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed with exit code ${code}`));
    });
  });
}

// ─── Checkpoint ─────────────────────────────────────────────────────
function statusPath(videoId) {
  return path.join(kbPaths.videoDir(videoId), '_ingest-status.json');
}

function loadStatus(videoId) {
  const p = statusPath(videoId);
  if (fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* ignore */ }
  }
  return { videoId, completedStages: [] };
}

function saveStatus(videoId, status) {
  const dir = kbPaths.videoDir(videoId);
  fs.mkdirSync(dir, { recursive: true });
  status.lastUpdatedAt = new Date().toISOString();
  fs.writeFileSync(statusPath(videoId), JSON.stringify(status, null, 2));
}

// ─── Stage definitions ──────────────────────────────────────────────
function buildStages(opts) {
  const { videoPath, videoId, srt, showId, episode } = opts;
  const scripts = p => path.join(SERVER_DIR, 'scripts', p);

  const showsJson = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'shows.json'), 'utf8'));
  const showConfig = showsJson[showId] || {};
  const refInsights = showConfig.default_reference_insights
    ? path.join(SERVER_DIR, showConfig.default_reference_insights)
    : null;

  return [
    {
      id: 'stage1', label: 'preprocess',
      run: () => runScript(scripts('preprocess.js'),
        [videoPath, '--id', videoId], { label: 'preprocess', dryRun: opts.dryRun }),
    },
    {
      id: 'stage2', label: 'transcribe',
      skip: !!srt,
      run: () => runScript(scripts('transcribe.js'),
        [videoPath], { label: 'transcribe', dryRun: opts.dryRun }),
    },
    {
      id: 'stage3', label: 'annotate',
      run: () => {
        const args = [videoId];
        const srtFile = srt || path.join(SERVER_DIR, '..', 'uploads', `${videoId}.srt`);
        if (fs.existsSync(srtFile)) args.push('--srt', srtFile);
        return runScript(scripts('annotate.js'), args, { label: 'annotate', dryRun: opts.dryRun });
      },
    },
    {
      id: 'stage4a', label: 'enrich-scenes',
      parallel: '4',
      run: () => {
        const args = [videoId];
        const srtFile = srt || path.join(SERVER_DIR, '..', 'uploads', `${videoId}.srt`);
        if (fs.existsSync(srtFile)) args.push('--srt', srtFile);
        return runScript(scripts('enrich_scenes_gemini.js'), args, { label: 'enrich-scenes', dryRun: opts.dryRun });
      },
    },
    {
      id: 'stage4b', label: 'bind-keyframes',
      parallel: '4',
      run: () => runScript(scripts('bind_scene_keyframes.js'),
        [videoId, '--video', videoPath], { label: 'bind-keyframes', dryRun: opts.dryRun }),
    },
    {
      id: 'stage4c', label: 'backfill-chars',
      parallel: '4',
      run: () => runScript(scripts('backfill_scene_characters_from_text.js'),
        [videoId, '--show', showId, '--append'], { label: 'backfill-chars', dryRun: opts.dryRun }),
    },
    {
      id: 'stage5', label: 'bind-locations',
      run: () => runScript(scripts('bind_scene_locations.js'),
        [videoId], { label: 'bind-locations', dryRun: opts.dryRun }),
    },
    {
      id: 'stage6', label: 'enrich-insights',
      skip: !refInsights || !fs.existsSync(refInsights),
      run: () => runScript(scripts('enrich_with_insights.js'),
        [videoId, '--insights', refInsights], { label: 'enrich-insights', dryRun: opts.dryRun }),
    },
    {
      id: 'stage7', label: 'build-index',
      run: () => runScript(scripts('build_retrieval_index.js'),
        [showId, videoId], { label: 'build-index', dryRun: opts.dryRun }),
    },
    {
      id: 'stage8a', label: 'graph-snapshots',
      parallel: '8',
      run: () => runScript(scripts('build-graph-snapshots.js'),
        [], { label: 'graph-snapshots', dryRun: opts.dryRun }),
    },
    {
      id: 'stage8b', label: 'char-profiles',
      parallel: '8',
      run: () => runScript(scripts('build-character-profiles.js'),
        [], { label: 'char-profiles', dryRun: opts.dryRun }),
    },
  ];
}

// ─── Orchestrator ───────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) return printHelp();

  if (!opts.videoPath) {
    console.error('Error: <video_path> is required.\n');
    printHelp();
    process.exit(1);
  }
  if (!fs.existsSync(opts.videoPath)) {
    console.error(`Error: video not found: ${opts.videoPath}`);
    process.exit(1);
  }

  const videoBasename = path.basename(opts.videoPath, path.extname(opts.videoPath));
  opts.videoId = opts.videoId || sanitizeId(videoBasename);

  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  Episode Ingest Pipeline                     ║`);
  console.log(`╚══════════════════════════════════════════════╝`);
  console.log(`  video:    ${opts.videoPath}`);
  console.log(`  videoId:  ${opts.videoId}`);
  console.log(`  show:     ${opts.showId}`);
  console.log(`  episode:  ${opts.episode || '(not set)'}`);
  console.log(`  srt:      ${opts.srt || '(will transcribe)'}`);
  if (opts.from) console.log(`  resume:   from ${opts.from}`);
  if (opts.skip.size) console.log(`  skip:     ${[...opts.skip].join(', ')}`);
  if (opts.dryRun) console.log(`  mode:     DRY RUN`);
  console.log();

  const stages = buildStages(opts);
  const status = loadStatus(opts.videoId);
  const completed = new Set(status.completedStages || []);

  // Determine starting point
  let started = !opts.from;
  let lastParallel = null;
  let parallelBatch = [];

  async function flushParallel() {
    if (parallelBatch.length === 0) return;
    const labels = parallelBatch.map(s => s.label).join(', ');
    console.log(`\n▸ Running in parallel: ${labels}`);
    try {
      await Promise.all(parallelBatch.map(s => s.run()));
      for (const s of parallelBatch) {
        completed.add(s.id);
      }
      saveStatus(opts.videoId, { ...status, completedStages: [...completed] });
    } catch (err) {
      console.error(`\n✗ Parallel batch failed: ${err.message}`);
      console.error(`  Resume with: node scripts/ingest-episode.js ${opts.videoPath} --id ${opts.videoId} --from ${parallelBatch[0].id}`);
      process.exit(1);
    }
    parallelBatch = [];
  }

  for (const stage of stages) {
    if (!started) {
      if (stage.id === opts.from) started = true;
      else continue;
    }

    if (opts.skip.has(stage.id)) {
      console.log(`  [skip] ${stage.id} (${stage.label})`);
      continue;
    }

    if (stage.skip) {
      console.log(`  [skip] ${stage.id} (${stage.label}) — not applicable`);
      continue;
    }

    if (completed.has(stage.id) && !opts.from) {
      console.log(`  [done] ${stage.id} (${stage.label}) — already completed`);
      continue;
    }

    // Handle parallel grouping
    if (stage.parallel) {
      if (lastParallel && lastParallel !== stage.parallel) {
        await flushParallel();
      }
      lastParallel = stage.parallel;
      parallelBatch.push(stage);
      continue;
    }

    // Flush any pending parallel batch before running sequential stage
    await flushParallel();
    lastParallel = null;

    console.log(`\n▸ Stage ${stage.id}: ${stage.label}`);
    try {
      await stage.run();
      completed.add(stage.id);
      if (!opts.dryRun) {
        saveStatus(opts.videoId, { ...status, completedStages: [...completed] });
      }
    } catch (err) {
      console.error(`\n✗ Stage ${stage.id} (${stage.label}) failed: ${err.message}`);
      console.error(`  Resume with: node scripts/ingest-episode.js ${opts.videoPath} --id ${opts.videoId} --from ${stage.id}`);
      process.exit(1);
    }
  }

  // Flush trailing parallel batch
  await flushParallel();

  console.log(`\n╔══════════════════════════════════════════════╗`);
  console.log(`║  ✓ Ingest complete: ${opts.videoId.padEnd(25)}║`);
  console.log(`╚══════════════════════════════════════════════╝`);
  console.log(`  KB: ${path.relative(process.cwd(), kbPaths.sceneKb(opts.videoId))}`);
  console.log();
}

main().catch(err => {
  console.error(`\n✗ Fatal: ${err.message}`);
  process.exit(1);
});
