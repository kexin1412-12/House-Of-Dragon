// Stages knowledge / narrative / diff for scripts/seed/run_episode.js (shares its ctx).
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const kbPaths = require('../../lib/kb-paths');
const { compilePrompt } = require('../../prompts/prompt-compiler');
const K = require('../../lib/seed/knowledge');
const ID = require('../../lib/seed/identity');
const VR = require('../../lib/seed/visual-roles');
const { ANALYSIS_LAYER } = require('../../prompts/vision/analysis');
const { POWER_SUBTEXT } = require('../../prompts/common/power-subtext');
const { buildLegacyNarrative } = require('../../lib/narrative-legacy');
const { validateNarrative } = require('../../lib/narrative-validate');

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
const out = (ctx, name) => path.join(ctx.work, 'out', name);

function guests(ctx) {
  const p = out(ctx, 'characters.supplement.json');
  return fs.existsSync(p) ? readJson(p).characters : [];
}

// Character DB + this episode's identified guests. Guests are shown by their relational label;
// their name (when the subtitles reveal one) is appended with the time it is first revealed.
function mergedCharDb(ctx) {
  return {
    ...ctx.charDb,
    characters: [
      ...ctx.charDb.characters,
      // guests already promoted into the character DB are not added twice
      ...guests(ctx).filter(g => !ctx.charDb.characters.some(c => c.character_id === g.character_id)).map(g => ({
        character_id: g.character_id,
        display_name_zh: g.label_zh,
        canonical_name: g.canonical_name,
        tags: ['guest'],
        actor_versions: [],
        state_timeline: [],
      })),
    ],
  };
}

function names(ctx) {
  const byId = new Map(ctx.charDb.characters.map(c => [c.character_id, c]));
  const g = new Map(guests(ctx).map(x => [x.character_id, x]));
  return {
    nameOf: (id) => {
      if (g.has(id)) {
        const x = g.get(id);
        return x.display_name_zh ? `${x.label_zh}（名字“${x.display_name_zh}”自 ${x.name_revealed_at.t.toFixed(0)} 秒起揭示）` : x.label_zh;
      }
      return (byId.get(id)?.display_name_zh) || id;
    },
    // riff cards show a guest's name only if it was revealed by the time of the line
    cardNameOf: (id, t) => {
      if (g.has(id)) {
        const x = g.get(id);
        return x.display_name_zh && x.name_revealed_at.t <= t ? x.display_name_zh : x.label_zh;
      }
      return (byId.get(id)?.display_name_zh) || id;
    },
    enNameOf: (id) => (g.has(id) ? null : (byId.get(id)?.canonical_name) || null),
  };
}

// Groups the episode's unknown people and names them from subtitle evidence; rewrites
// out/scene.json and writes out/characters.supplement.json + review/identity-issues.json.
// Idempotent: the accepted grouping is stored with its entry-key assignments, and a re-run
// (e.g. resuming the knowledge stage on an already-identified scene.json) only re-applies it.
async function stageIdentity(ctx, opts) {
  const scenePath = out(ctx, 'scene.json');
  const sceneKb = readJson(scenePath);
  const suppPath = out(ctx, 'characters.supplement.json');
  const prev = fs.existsSync(suppPath) ? readJson(suppPath) : null;
  if (prev && prev.assignments && !opts.redo) {
    ID.applyIdentities(sceneKb, new Map(Object.entries(prev.assignments)));
    writeJson(scenePath, sceneKb);
    console.log(`identity: re-applied ${prev.characters.length} guests from ${path.basename(suppPath)}`);
    return;
  }
  const entries = ID.collectUnknowns(sceneKb, ctx.cues);
  if (!entries.length) { console.log('identity: no unknown people left'); return; }
  const system = compilePrompt({ task: 'seed_knowledge', showId: ctx.cfg.show_id, episode: ctx.cfg.episode, seasonState: null }).system;
  const data = await seedText(ctx, opts, 'identity', { system, user: ID.identityPrompt(entries, ctx.roster), schema: ID.IDENTITY_SCHEMA, task: 'seed_video' });
  if (!data) return;
  const { people, assign, issues } = ID.acceptIdentities(data, {
    entries, cues: ctx.cues, rosterIds: new Set(ctx.roster.map(r => r.id)), episode: ctx.cfg.episode,
  });
  ID.applyIdentities(sceneKb, assign);
  writeJson(scenePath, sceneKb);
  writeJson(out(ctx, 'characters.supplement.json'), {
    _notes: ['本集主角色库以外的人物，由字幕称呼与画面证据确认；名字只在字幕里出现后才算揭示（name_revealed_at）。待审核后再并入角色库。'],
    episode: ctx.cfg.episode, characters: people,
    assignments: ID.stableAssignments(assign),
  });
  writeJson(path.join(ctx.work, 'review', 'identity-issues.json'), issues);
  const left = issues.filter(i => i.kind === 'identity_unresolved').length;
  console.log(`identity: ${entries.length} unknown entries → ${people.length} guests (${people.filter(p => p.display_name_zh).length} named), `
    + `${[...assign.values()].filter(id => !id.startsWith('guest_')).length} matched to the main roster, ${left} left unknown`);
}

function logUsage(ctx, entry) {
  fs.appendFileSync(path.join(ctx.work, 'usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// One cached text-analysis call; raw response archived under raw/knowledge-<name>.json.
// `task` picks the router task: seed_video for evidence completion (identity), kb_analysis for
// the deep-analysis stages (model chosen via AI_KB_ANALYSIS_PROVIDER / _MODEL).
async function seedText(ctx, opts, name, { system, user, schema, task = 'kb_analysis' }) {
  const rawPath = path.join(ctx.work, 'raw', `knowledge-${name}.json`);
  if (fs.existsSync(rawPath) && !opts.redo) return readJson(rawPath).data;
  if (opts.dryRun) { console.log(`knowledge/${name}: would call Seed (${user.length} chars)`); return null; }
  if (task === 'kb_analysis' && !process.env.AI_KB_ANALYSIS_PROVIDER) {
    throw new Error('deep analysis model not chosen: set AI_KB_ANALYSIS_PROVIDER (and AI_KB_ANALYSIS_MODEL) in .env');
  }
  const ai = require('../../lib/ai');
  const { provider, providerName, model } = ai.providerFor(task);
  console.log(`knowledge/${name}: calling ${providerName}/${model}…`);
  const t0 = Date.now();
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const args = { system, model, schema, schemaName: name, maxTokens: 32000, messages: [{ role: 'user', content: user }] };
      const res = provider.generateStructuredRaw
        ? await provider.generateStructuredRaw(args)
        : { data: await provider.generateStructured(args), raw: null, usage: null, mode: 'json_schema' };
      writeJson(rawPath, { name, model, mode: res.mode, usage: res.usage, system_prompt: system, user_prompt: user, data: res.data, response: res.raw });
      logUsage(ctx, { stage: `knowledge/${name}`, model, mode: res.mode, usage: res.usage, ms: Date.now() - t0 });
      console.log(`  ok: tokens in ${res.usage?.prompt_tokens} out ${res.usage?.completion_tokens} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
      return res.data;
    } catch (err) {
      lastErr = err;
      logUsage(ctx, { stage: `knowledge/${name}`, error: String(err.message).slice(0, 300), usage: err.raw?.usage || null });
      console.warn(`  attempt ${attempt} failed: ${err.message}`);
    }
  }
  throw lastErr;
}

async function recheckSymbols(ctx, opts, toCheck, issues) {
  if (!toCheck.length) return [];
  const rawPath = path.join(ctx.work, 'raw', 'knowledge-symbols-recheck.json');
  let results = fs.existsSync(rawPath) && !opts.redo ? readJson(rawPath).results : null;
  if (!results) {
    if (opts.dryRun) { console.log(`symbols recheck: would re-watch ${toCheck.length} items`); return []; }
    const ai = require('../../lib/ai');
    const { provider, model } = ai.providerFor('seed_video');
    results = [];
    const items = toCheck.map((s, i) => ({ ...s, check_id: `c${i + 1}` }));
    for (const seg of ctx.plan.segments) {
      const mine = items.filter(i => i.evidence_t >= seg.start && i.evidence_t < seg.end);
      if (!mine.length) continue;
      const st = ctx.progress.segments[seg.index] || {};
      let fileId = st.file_id;
      try { if (!fileId || (await provider.getFile(fileId)).status !== 'active') fileId = null; } catch { fileId = null; }
      if (!fileId) {
        fileId = (await provider.uploadVideo(require('./run_episode').segmentClip(ctx, seg), { fps: ctx.plan.fps, model })).id;
        st.file_id = fileId;
        ctx.progress.segments[seg.index] = st;
        ctx.saveProgress();
      }
      console.log(`symbols recheck: segment ${seg.index}, ${mine.length} items`);
      const res = await provider.generateStructuredRaw({
        system: '你是画面核对员，只根据视频画面如实回答，严格按 Schema 输出 JSON。',
        model, schema: K.RECHECK_SCHEMA, schemaName: 'recheck', maxTokens: 8000,
        messages: [{ role: 'user', content: [{ type: 'video', fileId }, { type: 'text', text: K.recheckPrompt(mine, seg.start) }] }],
      });
      logUsage(ctx, { stage: 'symbols-recheck', segment: seg.index, model, usage: res.usage });
      for (const c of res.data.checks || []) {
        const item = mine.find(i => i.check_id === c.check_id);
        if (item) results.push({ ...item, visible: c.visible, observed: c.observed });
      }
    }
    writeJson(rawPath, { results });
  }
  const kept = [];
  for (const r of results) {
    if (r.visible) kept.push({ ...r, evidence_in_frame: r.observed, source: 'seed_video_recheck' });
    else issues.push({ kind: 'symbol_dropped_after_recheck', where: `${r.scene_id}/${r.symbol_id}`, value: r.observed });
  }
  return kept;
}

// ------------------------------------------------------------------ unknown-people recheck
const obj1 = (properties) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const WHO_SCHEMA = obj1({
  visible: { type: 'boolean' },
  character_id: { type: ['string', 'null'] },
  label_zh: { type: ['string', 'null'] },
  observed: { type: 'string' },
  confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
});

// People still unknown after identity completion: Seed re-watches a short clip around each
// appearance at a higher frame rate (the 1 fps pass can miss brief appearances) and either
// matches a known character, gives a role label, or confirms a background extra.
async function stageRecheck(ctx, opts) {
  const scenePath = out(ctx, 'scene.json');
  const sceneKb = readJson(scenePath);
  const suppPath = out(ctx, 'characters.supplement.json');
  const supp = fs.existsSync(suppPath) ? readJson(suppPath) : { episode: ctx.cfg.episode, characters: [], assignments: {} };
  const targets = [];
  for (const s of sceneKb.scenes) {
    for (const c of s.characters) {
      if (!/^unknown_/.test(c.id) || targets.some(t => t.id === c.id)) continue;
      const ivs = [...c.on_screen, ...c.voice_only];
      if (!ivs.length) continue;
      targets.push({ id: c.id, scene: s, c, t0: Math.min(...ivs.map(i => i[0])), t1: Math.max(...ivs.map(i => i[1])) });
    }
  }
  if (!targets.length) { console.log('recheck: no unknown people left'); return; }
  const rawPath = path.join(ctx.work, 'raw', 'recheck-unknowns.json');
  const cache = fs.existsSync(rawPath) && !opts.redo ? readJson(rawPath) : {};
  const { nameOf } = names(ctx);
  const known = [...ctx.roster.map(r => r.id), ...supp.characters.map(g => g.character_id)];
  const knownSet = new Set(known);
  const review = [];
  for (const t of targets) {
    if (!cache[t.id]) {
      if (opts.dryRun) { console.log(`recheck: would re-watch ${t.id} in ${t.scene.scene_id}`); continue; }
      const a = Math.max(t.scene.start_time, t.t0 - 8);
      const b = Math.min(t.scene.end_time, t.t1 + 8);
      const clip = path.join(ctx.work, 'clips', `recheck-${t.id}.mp4`);
      const r = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(a), '-to', String(b), '-i', ctx.videoPath,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', clip], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`ffmpeg failed for recheck ${t.id}: ${r.stderr}`);
      const ai = require('../../lib/ai');
      const { provider, model } = ai.providerFor('seed_video');
      const user = [
        `这是一场戏（${t.scene.title}｜${t.scene.location}）中的一小段，时长 ${(b - a).toFixed(0)} 秒。`,
        `大约 ${(t.t0 - a).toFixed(0)}–${(t.t1 - a).toFixed(0)} 秒处有一个之前没认出的人：${t.c.note || '无描述'}${t.c.action ? `；动作：${t.c.action}` : ''}。`,
        '请仔细看这个人是谁。',
        '- 如果是下面名单里的人，character_id 填对应 ID。',
        '- 如果不在名单里但身份或职务从画面可以看出（服饰、站位、与谁同行），character_id 填 null，label_zh 用不超过 12 字的关系或职务描述他，不得用肤色、种族、体貌作标签，不得用你记忆中的人名。',
        '- 如果只是无法区分的背景群众，character_id 和 label_zh 都填 null。',
        '- visible：画面里是否真的能看到这个人；observed：你实际看到的（30–80 字）。',
        '',
        `名单：${known.map(id => `${id}=${nameOf(id)}`).join('；')}`,
      ].join('\n');
      console.log(`recheck: Seed re-watching ${t.id} (${t.scene.scene_id}, ${(b - a).toFixed(0)} s @3fps)…`);
      const res = await provider.generateStructuredRaw({
        system: '你是画面核对员，只根据视频画面如实回答，严格按 Schema 输出 JSON。',
        model, schema: WHO_SCHEMA, schemaName: 'who', maxTokens: 8000,
        messages: [{ role: 'user', content: [
          { type: 'video', url: `data:video/mp4;base64,${fs.readFileSync(clip).toString('base64')}`, fps: 3 },
          { type: 'text', text: user },
        ] }],
      });
      logUsage(ctx, { stage: 'recheck-unknown', target: t.id, model, usage: res.usage });
      cache[t.id] = { scene_id: t.scene.scene_id, window: [a, b], answer: res.data, usage: res.usage };
      writeJson(rawPath, cache);
    }
    const ans = cache[t.id].answer;
    const sure = ans.visible && ans.confidence !== 'low';
    if (sure && ans.character_id && knownSet.has(ans.character_id)) {
      supp.assignments[t.id] = ans.character_id;
    } else if (sure && !ans.character_id && ans.label_zh) {
      const id = `guest_recheck_${t.id.replace(/^unknown_/, '')}`;
      if (!supp.characters.some(g => g.character_id === id)) {
        supp.characters.push({
          character_id: id, display_name_zh: null, canonical_name: null, label_zh: ans.label_zh, house: null,
          name_revealed_at: null, first_seen: { episode: ctx.cfg.episode, t: t.t0 }, evidence: ans.observed,
          confidence: ans.confidence, source: 'seed_video_recheck', status: 'proposed',
        });
      }
      supp.assignments[t.id] = id;
    } else {
      review.push({ id: t.id, scene_id: t.scene.scene_id, t: [t.t0, t.t1], answer: ans });
    }
  }
  if (opts.dryRun) return;
  writeJson(suppPath, supp);
  ID.applyIdentities(sceneKb, new Map(Object.entries(supp.assignments)));
  writeJson(scenePath, sceneKb);
  writeJson(path.join(ctx.work, 'review', 'unknown-after-recheck.json'), review);
  console.log(`recheck: ${targets.length} re-watched, ${targets.length - review.length} resolved, ${review.length} left as background / unclear`);
}

// ------------------------------------------------------------------ visual detail roles
// What each recorded visual detail does in its scene, then cross-scene object tracking.
// Results live in scene.json (visual_evidence[*].role / .object_key) and out/objects.json;
// every model answer is cached per scene, so re-running after a re-merge costs nothing.
async function stageRoles(ctx, opts) {
  const scenePath = out(ctx, 'scene.json');
  const sceneKb = readJson(scenePath);
  const { nameOf } = names(ctx);
  const knownIds = new Set([...ctx.charDb.characters.map(c => c.character_id), ...guests(ctx).map(g => g.character_id)]);
  // the project's layered reading method (literal → second layer → craft) rides along as an addendum
  const system = compilePrompt({
    task: 'seed_visual_roles', showId: ctx.cfg.show_id, episode: ctx.cfg.episode, seasonState: null,
    coreAddendum: `${ANALYSIS_LAYER}\n${POWER_SUBTEXT}`,
  }).system;
  const todo = sceneKb.scenes.filter(s => s.scene_type === 'story' && s.visual_evidence.length);
  const issues = [];
  let next = 0;
  const failed = [];
  const worker = async () => {
    for (;;) {
      const s = todo[next++];
      if (!s) return;
      try {
        const data = await seedText(ctx, opts, `roles-${s.scene_id}`, { system, user: VR.rolesPrompt(sceneKb, s, nameOf), schema: VR.ROLES_SCHEMA });
        if (data) issues.push(...VR.acceptRoles(data, s, { cues: ctx.cues, knownIds }));
      } catch (err) {
        failed.push(`${s.scene_id}: ${String(err.message).slice(0, 200)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: opts.dryRun ? 1 : 4 }, worker));
  if (opts.dryRun) return;
  if (failed.length) {
    for (const f of failed) console.error(`roles FAILED ${f}`);
    throw new Error(`roles: ${failed.length} scene(s) failed; re-run to resume`);
  }
  const tracks = await seedText(ctx, opts, 'object-tracks', { system: compilePrompt({ task: 'seed_knowledge', showId: ctx.cfg.show_id, episode: ctx.cfg.episode, seasonState: null }).system, user: VR.trackPrompt(sceneKb), schema: VR.TRACK_SCHEMA });
  const { objects, issues: trackIssues } = VR.acceptTracks(tracks, sceneKb);
  issues.push(...trackIssues);
  writeJson(scenePath, sceneKb);
  writeJson(out(ctx, 'objects.json'), { _notes: ['同一物件或意象在整集里的多次出现；arc 是通看全集的后台分析，按 arc_revealed_at 控制可见时间。'], video_id: ctx.cfg.video_id, objects });
  writeJson(path.join(ctx.work, 'review', 'roles-issues.json'), issues);
  const all = sceneKb.scenes.flatMap(s => s.visual_evidence);
  const byFn = all.reduce((m, v) => (v.role ? { ...m, [v.role.function]: (m[v.role.function] || 0) + 1 } : m), {});
  const counts = issues.reduce((m, i) => ({ ...m, [i.kind]: (m[i.kind] || 0) + 1 }), {});
  console.log(`roles: ${all.filter(v => v.role).length}/${all.length} details have a role ${JSON.stringify(byFn)}; tracked objects ${objects.length}; issues ${JSON.stringify(counts)}`);
}

async function stageKnowledge(ctx, opts) {
  await stageIdentity(ctx, opts);
  const scenePath = out(ctx, 'scene.json');
  const sceneKb = readJson(scenePath);
  const { nameOf, cardNameOf, enNameOf } = names(ctx);
  const meta = ctx.cfg;
  const issues = [];
  const system = compilePrompt({ task: 'seed_knowledge', showId: meta.show_id, episode: meta.episode, seasonState: null }).system;
  const rosterLine = [...ctx.roster.map(r => r.id), ...guests(ctx).map(g => g.character_id)].map(id => `${id}=${nameOf(id)}`).join('；');
  const evidence = `身份不确定性（不得当成定论）：${JSON.stringify(guests(ctx).map(g => ({ id: g.character_id, confidence: g.confidence, status: g.status, evidence: g.evidence })))}\n人物 ID：${rosterLine}\n\n场景证据表（${meta.episode}，时间为整集秒数）：\n\n${K.sceneDigest(sceneKb, nameOf)}`;
  const ask = (task) => `${task}\n\n${evidence}`;

  const story = await seedText(ctx, opts, 'storyline', { system, user: ask(K.STORYLINE_TASK), schema: K.STORYLINE_SCHEMA });
  const stance = await seedText(ctx, opts, 'stance', { system, user: ask(K.STANCE_TASK), schema: K.STANCE_SCHEMA });
  const symbols = await seedText(ctx, opts, 'symbols', { system, user: ask(K.SYMBOLS_TASK), schema: K.SYMBOLS_SCHEMA });
  const riffs = await seedText(ctx, opts, 'dialogue_riffs', { system, user: ask(K.RIFFS_TASK), schema: K.RIFFS_SCHEMA });
  if (opts.dryRun) return;

  // foreshadow is re-derived on every run
  for (const s of sceneKb.scenes) s.foreshadow = { is_setup_for: [], is_payoff_of: [], setup_hint: null };
  K.applyForeshadow(sceneKb, story.foreshadow_links, { issues });
  writeJson(scenePath, sceneKb);

  writeJson(out(ctx, 'storyline.json'), K.assembleStoryline(story, { sceneKb, meta, issues }));
  writeJson(out(ctx, 'stance.json'), K.assembleStance(stance, { sceneKb, meta, issues }));
  const { grounded, toCheck } = K.groundSymbols(symbols, { sceneKb, issues });
  // Text-only analysis: unresolved visual evidence is retained for review, never triggers paid video calls.
  for (const item of toCheck) issues.push({ kind: 'symbol_needs_visual_review', where: item.scene_id, value: item });
  const rechecked = [];
  writeJson(out(ctx, 'symbols.json'), K.assembleSymbols([...grounded, ...rechecked], symbols.symbol_analysis, { meta }));
  writeJson(out(ctx, 'dialogue_riffs.json'), K.assembleRiffs(riffs, { sceneKb, cues: ctx.cues, nameOf, cardNameOf, enNameOf, meta, issues }));
  writeJson(path.join(ctx.work, 'review', 'knowledge-issues.json'), issues);
  const counts = issues.reduce((m, i) => ({ ...m, [i.kind]: (m[i.kind] || 0) + 1 }), {});
  console.log(`knowledge: storyline/stance/symbols/dialogue_riffs written; symbols grounded ${grounded.length}, rechecked kept ${rechecked.length}/${toCheck.length}; issues ${JSON.stringify(counts)}`);
}

async function stageNarrative(ctx, opts) {
  const sceneKb = readJson(out(ctx, 'scene.json'));
  const doc = buildLegacyNarrative({
    sceneKb, storyline: readJson(out(ctx, 'storyline.json')), stance: readJson(out(ctx, 'stance.json')), charDb: mergedCharDb(ctx),
  });
  const base = validateNarrative(doc, { sceneKb, charDb: mergedCharDb(ctx) });
  if (base.errors.length) {
    for (const e of base.errors) console.error(`ERROR ${e}`);
    throw new Error(`narrative base from drafts has ${base.errors.length} validation error(s)`);
  }
  const basePath = out(ctx, 'narrative.base.json');
  writeJson(basePath, doc);
  console.log(`narrative: base events ${doc.events.length}, links ${doc.links.length}, overlays ${doc.character_overlays.length}`);
  if (opts.dryRun) return;
  const args = [path.join(__dirname, '..', 'narrative', 'extract.js'), ctx.cfg.video_id,
    '--scene', out(ctx, 'scene.json'), '--narrative', basePath, '--out', out(ctx, 'narrative.json'),
    '--srt', ctx.srtPath, '--task', 'kb_analysis', '--characters', out(ctx, 'characters.merged.json')];
  writeJson(out(ctx, 'characters.merged.json'), mergedCharDb(ctx));
  if (opts.redo) args.push('--refresh');
  const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('narrative extraction failed');
}

// ------------------------------------------------------------------ diff
function count(doc, key) {
  return Array.isArray(doc?.[key]) ? doc[key].length : 0;
}

function stageDiff(ctx) {
  const vid = ctx.cfg.video_id;
  const rows = [];
  const files = [
    ['scene.json', kbPaths.sceneKb(vid), d => `${count(d, 'scenes')} 场`],
    ['storyline.json', kbPaths.storylineKb(vid), d => `${count(d, 'nodes')} 节点`],
    ['stance.json', kbPaths.stanceKb(vid), d => `${count(d, 'triggers')} 触发点`],
    ['symbols.json', kbPaths.sceneSymbols(vid), d => `${(d?.scenes || []).reduce((n, s) => n + s.symbols.length, 0)} 条符号`],
    ['dialogue_riffs.json', kbPaths.dialogueRiffs(vid), d => `${count(d, 'riffs')} 句`],
    ['narrative.json', kbPaths.narrativeKb(vid), d => `事件 ${count(d, 'events')}／说法 ${count(d, 'claims')}／认知 ${count(d, 'beliefs')}／疑问 ${count(d, 'questions')}／关联 ${count(d, 'links')}`],
  ];
  for (const [name, oldPath, sum] of files) {
    const oldDoc = fs.existsSync(oldPath) ? readJson(oldPath) : null;
    const newPath = out(ctx, name);
    const newDoc = fs.existsSync(newPath) ? readJson(newPath) : null;
    rows.push(`| ${name} | ${oldDoc ? sum(oldDoc) : '（无）'} | ${newDoc ? sum(newDoc) : '（未生成）'} |`);
  }
  const review = (f) => {
    const p = path.join(ctx.work, 'review', f);
    return fs.existsSync(p) ? readJson(p) : [];
  };
  const recheck = review('old-character-recheck.json');
  const draftScene = fs.existsSync(out(ctx, 'scene.json')) ? readJson(out(ctx, 'scene.json')) : { scenes: [] };
  const unknowns = draftScene.scenes.flatMap(s => s.characters.filter(c => /^unknown_/.test(c.id)));
  const guestCount = guests(ctx).length;
  const issues = [...review('issues.json'), ...review('knowledge-issues.json'), ...review('identity-issues.json')];
  const byKind = issues.reduce((m, i) => ({ ...m, [i.kind]: (m[i.kind] || 0) + 1 }), {});
  const usage = fs.existsSync(path.join(ctx.work, 'usage.jsonl'))
    ? fs.readFileSync(path.join(ctx.work, 'usage.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const tok = usage.reduce((a, u) => ({
    in: a.in + (u.usage?.prompt_tokens || 0), out: a.out + (u.usage?.completion_tokens || 0),
  }), { in: 0, out: 0 });
  const map = fs.existsSync(out(ctx, 'scene-id-map.json')) ? readJson(out(ctx, 'scene-id-map.json')) : { oldToNew: {} };
  const md = [
    `# ${ctx.cfg.title} Seed 拉片草稿 vs 现有知识库`,
    '',
    `拉片模型 ${ctx.model}；深度分析模型 ${process.env.AI_KB_ANALYSIS_MODEL || '未设置'}（用量未计入）。Seed 用量合计：输入 ${tok.in.toLocaleString()} tokens，输出 ${tok.out.toLocaleString()} tokens（${usage.length} 次调用记录）。`,
    '',
    '| 文件 | 现有 | 草稿 |', '|---|---|---|', ...rows,
    '',
    `旧场景 → 新场景映射：${Object.keys(map.oldToNew).length} 条旧记录，${Object.values(map.oldToNew).filter(v => !v).length} 条没有对应（见 out/scene-id-map.json）。`,
    '',
    `## 待人工核对`,
    `- 角色库外人物 ${guestCount} 个待审核（out/characters.supplement.json）；仍未识别 ${unknowns.length} 处`,
    `- 旧人物识别与 Seed 不一致的场景 ${recheck.length} 个（review/old-character-recheck.json）`,
    `- 问题清单：${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join('，') || '无'}`,
  ].join('\n');
  fs.mkdirSync(path.join(ctx.work, 'review'), { recursive: true });
  fs.writeFileSync(path.join(ctx.work, 'review', 'diff.md'), `${md}\n`);
  console.log(md);
}

module.exports = { stageIdentity, stageRecheck, stageRoles, stageKnowledge, stageNarrative, stageDiff };
