const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const charactersLib = require('./lib/characters');
const locationsLib = require('./lib/locations');
const seasonLib = require('./lib/season');
const ai = require('./lib/ai');
const { recognizeFaces } = require('./lib/face-recognition');
const { retrieve: retrieveKnowledge } = require('./lib/retrieval');
const workingMemory = require('./lib/working-memory');
const { shouldGate, assessEvidence } = require('./lib/evidence-gate');
const { runEvidenceLoop } = require('./lib/agent-loop');
const { traceHandler, recordResponse } = require('./lib/trace');
const kbPaths = require('./lib/kb-paths');
const { sceneAsOf, onScreenAt, seenNear, symbolWindowAt } = require('./lib/scene-asof');
const { buildAnswerSpec } = require('./prompts/answer-spec');
const { buildDialogueSystemPrompt } = require('./prompts/dialogue');
const { buildVisionSystemPrompt, buildVisionUserContent } = require('./prompts/vision');
const { compilePrompt, loadShowProfile } = require('./prompts/prompt-compiler');
const { voiceConfigFor, voicesFor } = require('./prompts/voices');
const {
  hitsModernBanned,
  feelsLikeShortChoppyMonologue,
  containsBannedOverlayPhrase,
} = require('./prompts/banned-words');

const KB_DIR = path.join(__dirname, 'kb');

const UPLOADS_DIR = path.join(__dirname, 'uploads');

function showDisplayName(kb, fallback) {
  const showId = kb?.show_id || fallback || 'unknown-show';
  const profile = loadShowProfile(showId);
  return profile.titles?.localized?.['zh-CN'] || profile.titles?.primary || kb?.title || showId;
}

// 用 ffmpeg 抓视频里 [centerT - window/2, centerT + window/2] 区间的 N 张关键帧（并行 seek）
async function extractClipFrames(videoPath, centerT, windowS = 8, sampleCount = 3) {
  if (!fs.existsSync(videoPath)) return [];
  const start = Math.max(0, centerT - windowS / 2);
  const interval = sampleCount > 1 ? windowS / (sampleCount - 1) : 0;
  const ts = [];
  for (let i = 0; i < sampleCount; i++) ts.push(start + i * interval);

  const tasks = ts.map(t => extractSingleFrame(videoPath, t).then(buf => buf ? { t, buf } : null));
  const results = await Promise.all(tasks);
  return results.filter(Boolean).map(r => ({
    t: r.t,
    dataUrl: `data:image/jpeg;base64,${r.buf.toString('base64')}`,
  }));
}

function extractSingleFrame(videoPath, t) {
  return new Promise(resolve => {
    const args = [
      '-ss', String(t),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=640:-1',
      '-f', 'image2',
      '-vcodec', 'mjpeg',
      '-q:v', '5',
      '-loglevel', 'error',
      '-',
    ];
    const p = spawn('ffmpeg', args);
    const chunks = [];
    p.stdout.on('data', d => chunks.push(d));
    p.stderr.on('data', () => {});
    p.on('error', () => resolve(null));
    p.on('close', code => {
      if (code !== 0) return resolve(null);
      const buf = Buffer.concat(chunks);
      resolve(buf.length > 0 ? buf : null);
    });
  });
}

// 加载 references/wiki-*.knowledge.json 作为世界观 lore（一次性载入）
let WIKI_CACHE = null;
function loadWikiLore() {
  if (WIKI_CACHE !== null) return WIKI_CACHE;
  const dir = path.join(__dirname, 'references');
  const all = [];
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('wiki-') || !f.endsWith('.knowledge.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const kp of (j.knowledge_points || [])) {
          all.push({
            title: kp.title,
            type: kp.type,
            summary: kp.summary,
            source_entity: kp.source_entity || null,
          });
        }
      } catch { /* skip bad files */ }
    }
  }
  WIKI_CACHE = all;
  return all;
}

// 视觉脸识别在角色躺着、闭眼或背身时可能漏检。
// 扫 plot.fact + plot.reading 看候选角色 given name 是否被点名，作为兜底"在场"信号。
function mentionedCharIdsInScene(scene, candidateIds, db) {
  if (!scene || !Array.isArray(candidateIds) || !candidateIds.length) return new Set();
  const txt = `${scene.plot?.fact || ''} ${scene.plot?.reading || ''}`;
  if (!txt.trim()) return new Set();
  const found = new Set();
  for (const id of candidateIds) {
    const card = db ? charactersLib.findCharacter(db, id) : null;
    const dn = card?.display_name_zh || '';
    if (!dn) continue;
    // 去除复姓/家族后段与“一世/二世”等序号，只保留可用于文本匹配的名字。
    const given = dn.split('·')[0].replace(/[一二三四五六七八九十]+世$/, '');
    if (given && txt.includes(given)) found.add(id);
  }
  return found;
}

const characterDbCache = new Map();
function getCharacterDb(showId) {
  if (!showId) return null;
  if (characterDbCache.has(showId)) return characterDbCache.get(showId);
  try {
    const db = charactersLib.loadCharacterDb(showId);
    characterDbCache.set(showId, db);
    return db;
  } catch {
    characterDbCache.set(showId, null);
    return null;
  }
}

function getLocationDb(showId) {
  if (!showId) return null;
  try {
    return locationsLib.loadLocationDb(showId);
  } catch {
    return null;
  }
}

function enrichCharacters(kb, sceneCharacters, cursorTime) {
  const ids = (sceneCharacters || []).map(c => c.id).filter(Boolean);
  if (ids.length === 0) return [];
  const db = getCharacterDb(kb.show_id);
  if (!db) return sceneCharacters;
  const cursor = charactersLib.cursorAtTime(kb, cursorTime);
  const cards = charactersLib.lookupOnScreen(db, ids, cursor);
  const cardById = new Map(cards.map(c => [c.character_id, c]));
  return (sceneCharacters || []).map(raw => {
    const card = cardById.get(raw.id);
    if (!card) return raw;
    return {
      id: raw.id,
      emotion: raw.emotion,
      motivation_shift: raw.motivation_shift,
      display_name: card.display_name,
      house: card.house,
      current_actor: card.current_actor,
      current_status: card.current,
      relationships: charactersLib.lookupRelationships(db, raw.id, cursor, cursorTime),
      cursor_used: cursor,
    };
  });
}

// LLM 调用全部走 lib/ai；这里只判断指定任务是否有任何可用 provider。
function isTaskReady(task) {
  return ai.isAvailable(task);
}

function loadKB(videoId) {
  if (!videoId || videoId.includes('..') || videoId.includes('/') || videoId.includes('\\')) return null;

  const file = kbPaths.sceneKb(videoId);
  if (!fs.existsSync(file)) return null;

  try {
    const kb = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(kb.scenes)) return null;

    const sceneSymbolsFile = kbPaths.sceneSymbols(videoId);
    if (fs.existsSync(sceneSymbolsFile)) {
      const overlay = JSON.parse(fs.readFileSync(sceneSymbolsFile, 'utf8'));
      const symbolAnalysis = overlay.symbol_analysis || {};
      const symbolsByScene = new Map(
        (overlay.scenes || []).map(scene => [scene.scene_id, scene])
      );
      for (const scene of kb.scenes) {
        const overlayScene = symbolsByScene.get(scene.scene_id);
        if (!overlayScene) continue;
        const additions = (overlayScene.symbols || []).map(symbol => ({
          ...(symbolAnalysis[symbol.symbol_id] || {}),
          ...symbol,
        }));
        const removals = new Set(overlayScene.remove_symbol_ids || []);
        const merged = new Map(
          (scene.symbols || [])
            .filter(symbol => !removals.has(symbol.symbol_id))
            .map(symbol => [symbol.symbol_id, symbol])
        );
        for (const symbol of additions) merged.set(symbol.symbol_id, symbol);
        scene.symbols = Array.from(merged.values());
      }
    }

    return kb;
  } catch {
    return null;
  }
}

function normalizeTime(rawT) {
  const t = Number(rawT);
  if (!Number.isFinite(t) || t < 0) return 0;
  return t;
}

// ─── SRT 字幕加载 + 时间窗切片 ─────────────────────────────
// 用途：给"角色内心"prompt 里塞当下这一段真实的台词，让 LLM 看到此刻角色
// 实际怎么说话（whisper 输出，没有 speaker label，但腔调和断句信息还在）。
const _srtCache = new Map();
function loadSrtCues(videoId) {
  if (!videoId) return [];
  if (_srtCache.has(videoId)) return _srtCache.get(videoId);
  const p = path.join(UPLOADS_DIR, `${videoId}.srt`);
  if (!fs.existsSync(p)) {
    _srtCache.set(videoId, []);
    return [];
  }
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); }
  catch { _srtCache.set(videoId, []); return []; }
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n\n+/);
  const toS = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const tline = lines[0].includes('-->') ? lines[0] : lines[1];
    const m = /(\d{1,2}):(\d{2}):(\d{2})[,\.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,\.](\d{1,3})/.exec(tline);
    if (!m) continue;
    const start = toS(m[1], m[2], m[3], m[4]);
    const end = toS(m[5], m[6], m[7], m[8]);
    const textLines = lines.slice(lines.indexOf(tline) + 1);
    const text = textLines.join(' ').trim();
    if (!text) continue;
    cues.push({ start, end, text });
  }
  _srtCache.set(videoId, cues);
  return cues;
}
// 取 [centerT - back, centerT + forward] 区间字幕。默认只回看 30s，不窥探未来（剧透红线）。
function srtWindow(videoId, centerT, backS = 30, forwardS = 0) {
  const cues = loadSrtCues(videoId);
  if (!cues.length) return [];
  const lo = centerT - backS;
  const hi = centerT + forwardS;
  return cues.filter(c => c.end >= lo && c.start <= hi);
}


// 第一人称泄漏检测：LLM 容易把 profile 里写成第一人称的 knows 直接复制到卡片，
// 而 perspective 卡片必须是第三人称。
// "我" 字单独出现就视为泄漏；只放过 自我/无我/真我/大我 这种成词。
function containsFirstPerson(text) {
  if (!text) return false;
  return /(^|[^自无真大])我/.test(String(text));
}

// 解析"动态人物卡"的 LLM JSON。
// Card order and labels come from the selected Show Profile; returned labels are normalized to that allowlist.
function parseCharacterCardJSON(raw, expectedLabels) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    if (!obj || !Array.isArray(obj.cards) || obj.cards.length < 1) return null;
    // 按 expectedLabels 顺序对齐：第 i 张卡的 label 必须是 expectedLabels[i]，否则强制覆盖。
    // text 截到 32 字（人物卡比 perspective 略长，因为是事实陈述）。
    obj.cards = expectedLabels.map((wantLabel, i) => {
      const incoming = obj.cards[i] || {};
      return {
        label: wantLabel,
        text: String(incoming.text || '').trim().slice(0, 32),
      };
    }).filter(c => c.text);
    if (obj.cards.length === 0) return null;
    if (obj.subtitle) obj.subtitle = String(obj.subtitle).trim().slice(0, 30);
    if (obj.pov_character) obj.pov_character = String(obj.pov_character).trim().slice(0, 24);
    return obj;
  } catch { return null; }
}

function defaultCharacterCardPayload(displayName, shortIdentity, house, isProtagonist, labels) {
  const fallbackFor = label => {
    if (label === '当前身份') return shortIdentity || '身份信息暂不完整';
    if (label === '与主角关系') return '与主角的关系尚未明朗';
    if (label === '关键关系') return '关键关系暂不明朗';
    if (label === '立场' || label === '当前立场') return '当前立场暂不明朗';
    if (label === '最近事件') return '近期没有可披露的事件';
    return `${label}暂不明朗`;
  };
  return {
    pov_character: displayName,
    subtitle: shortIdentity || '',
    cards: labels.map(label => ({ label, text: fallbackFor(label) })),
    actions: ['继续观看', '关闭'],
  };
}

// kb.episode 优先；否则从 kb.video_id 反推；最后 fall back null（roleplay 会要求边界匹配，没拿到 episode 就用第一条）
function resolveEpisode(kb) {
  if (!kb) return null;
  if (kb.episode) return kb.episode;
  const id = String(kb.video_id || '');
  let m = id.match(/s(\d{1,2})e(\d{1,2})/i);
  if (m) return `S${m[1].padStart(2, '0')}E${m[2].padStart(2, '0')}`;
  m = id.match(/[_-](\d{1,2})$/);
  if (m) return `S01E${m[1].padStart(2, '0')}`;
  return null;
}

function currentSceneRaw(kb, cursorTime) {
  return kb.scenes.find(s => s.start_time <= cursorTime && cursorTime < s.end_time) || null;
}

// What readers may know about the scene under the cursor. Plot-level scenes run for minutes and
// their summary fields describe the whole scene, so until the scene ends this is a view built
// from the evidence aired so far (lib/scene-asof.js). Shot-level KBs pass through unchanged.
function currentScene(kb, cursorTime) {
  const raw = currentSceneRaw(kb, cursorTime);
  return raw ? sceneAsOf(raw, cursorTime) : null;
}

function currentVisualBeat(scene, cursorTime) {
  if (!scene || !Array.isArray(scene.visual_beats)) return null;
  return scene.visual_beats.find(beat =>
    beat.start_time <= cursorTime && cursorTime < beat.end_time
  ) || null;
}

function scenesUpTo(kb, cursorTime) {
  return kb.scenes.filter(s => s.start_time <= cursorTime)
    .map(s => (s.end_time > cursorTime ? sceneAsOf(s, cursorTime) : s));
}

function scenesBetween(kb, from, to) {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  return kb.scenes.filter(s => s.start_time >= start && s.start_time <= end);
}

function sceneById(kb, id) {
  return kb.scenes.find(s => s.scene_id === id) || null;
}

function detectIntents(question = '') {
  const q = String(question || '');

  return {
    shot: /镜头|构图|景别|运镜|光线|画面|色调|剪辑|特写|远景|空镜|俯拍|仰拍|低角度|高角度/.test(q),
    plot: /发生了什么|剧情|没看懂|这段|前面|刚才|讲什么|什么意思/.test(q),
    character: /为什么|动机|沉默|表情|情绪|心情|想法|人物|角色|他|她/.test(q),
    location: /这是哪|这里是哪|在哪|哪里|地点|地理|地图|城堡|城市|海峡|岛上|区域/.test(q),
    foreshadow: /伏笔|细节|彩蛋|铺垫|暗示|留意|重要吗|有什么用/.test(q),
    emotion: /紧张|压抑|恐惧|悲伤|爽|震撼|节奏|高潮|反转/.test(q),
    navigation: /只看|跳到|整理|回顾|时间线|人物线|线索线|重排/.test(q)
  };
}

function inferPrimaryIntent(intents) {
  if (intents.shot) return 'shot';
  if (intents.foreshadow) return 'foreshadow';
  if (intents.location) return 'location';
  if (intents.character) return 'character';
  if (intents.navigation) return 'navigation';
  if (intents.emotion) return 'emotion';
  return 'plot';
}

// 检索 k 按问题类型走："回顾/时间线"这类问题证据分散在全集，召回窄了会漏；
// "这个镜头/这是哪"这类问题证据高度局部，召回宽了只会把不相关片段塞进 prompt 稀释判断。
const RETRIEVAL_K_BY_INTENT = {
  navigation: 14,
  plot: 10,
  shot: 6,
  location: 6,
  character: 6,
  emotion: 6,
  foreshadow: 6,
};

function retrievalKForIntent(primary) {
  return RETRIEVAL_K_BY_INTENT[primary] || 8;
}

function getShotAnalysis(kb, t) {
  return currentScene(kb, t)?.shot || null;
}

function getPlotContext(kb, t) {
  // 12 段≈30-90s 的剧情纵深，足够 LLM 看出"五分钟前刚发生了 X，所以这一刻 Y"。
  // 之前是 5，对 70 分钟 recap 太短，AI 解读容易飘成"百科介绍"。
  return scenesUpTo(kb, t).slice(-12).map(s => ({
    scene_id: s.scene_id,
    t: s.start_time,
    fact: s.plot?.fact,
    reading: s.plot?.reading,
    phase: s.narrative?.phase,
    importance: s.narrative?.importance
  }));
}

function getForeshadowContext(kb, t) {
  const scene = currentScene(kb, t);
  if (!scene?.foreshadow) return null;

  const payoffSetups = (scene.foreshadow.is_payoff_of || [])
    .map(id => sceneById(kb, id))
    .filter(s => s && s.start_time <= t)
    .map(s => ({
      scene_id: s.scene_id,
      t: s.start_time,
      fact: s.plot?.fact,
      hint: s.foreshadow?.setup_hint
    }));

  return {
    setup_hint: scene.foreshadow.setup_hint || null,
    safe_payoffs: payoffSetups
  };
}

function getCharacterState(kb, t) {
  const raw = currentScene(kb, t)?.characters || [];
  return enrichCharacters(kb, raw, t);
}

function getEmotionState(kb, t) {
  const scene = currentScene(kb, t);
  if (!scene) return null;

  return {
    phase: scene.narrative?.phase,
    tension: scene.narrative?.tension,
    emotion: scene.shot?.emotion,
    narrative_role: scene.shot?.narrative_role,
    plot_reading: scene.plot?.reading
  };
}

function getLocationState(kb, t) {
  const scene = currentScene(kb, t);
  if (!scene) return null;
  const db = getLocationDb(kb.show_id);
  if (!db) return { raw_label: scene.location || null, locations: [], match: null };
  return locationsLib.resolveSceneLocations(db, scene);
}

function getMentionedLocations(kb, question) {
  const db = getLocationDb(kb.show_id);
  if (!db) return [];
  return locationsLib.matchLocationsInText(db, question, { limit: 8 });
}

function getNavigationContext(kb, t, question) {
  const pastScenes = scenesUpTo(kb, t);

  if (/人物线|只看.*(他|她|男主|女主|角色)/.test(question)) {
    return pastScenes
      .filter(s => Array.isArray(s.characters) && s.characters.length)
      .map(s => ({
        scene_id: s.scene_id,
        t: s.start_time,
        fact: s.plot?.fact,
        characters: s.characters.map(c => c.id)
      }));
  }

  if (/线索|伏笔|暗示/.test(question)) {
    return pastScenes
      .filter(s => s.foreshadow?.setup_hint || s.foreshadow?.is_payoff_of?.length)
      .map(s => ({
        scene_id: s.scene_id,
        t: s.start_time,
        fact: s.plot?.fact,
        hint: s.foreshadow?.setup_hint
      }));
  }

  return pastScenes.map(s => ({
    scene_id: s.scene_id,
    t: s.start_time,
    fact: s.plot?.fact
  }));
}

function buildToolBundle(kb, t, question) {
  const intents = detectIntents(question);
  const mentionedLocations = getMentionedLocations(kb, question);
  if (mentionedLocations.length) intents.location = true;
  const primary = inferPrimaryIntent(intents);

  return {
    primary,
    intents,
    shot: intents.shot || primary === 'plot' ? getShotAnalysis(kb, t) : null,
    plot: getPlotContext(kb, t),
    foreshadow: intents.foreshadow ? getForeshadowContext(kb, t) : null,
    characters: intents.character ? getCharacterState(kb, t) : null,
    location: intents.location ? getLocationState(kb, t) : null,
    location_matches: intents.location ? mentionedLocations : [],
    emotion: intents.emotion || intents.shot ? getEmotionState(kb, t) : null,
    navigation: intents.navigation ? getNavigationContext(kb, t, question) : null
  };
}

function buildContext(kb, params) {
  const {
    cursorTime,
    question,
    mode = 'casual',
    session = {}
  } = params;

  const scene = currentScene(kb, cursorTime);
  const toolBundle = buildToolBundle(kb, cursorTime, question);

  return {
    video_title: kb.title,
    current_time: cursorTime,
    mode,
    current_scene: scene ? {
      scene_id: scene.scene_id,
      time_range: [scene.start_time, scene.end_time],
      timed_visual_beat: currentVisualBeat(scene, cursorTime),
      plot_fact: scene.plot?.fact,
      plot_reading: scene.plot?.reading,
      narrative: scene.narrative || null,
      shot: scene.shot || null,
      characters: enrichCharacters(kb, scene.characters, cursorTime),
      location: getLocationState(kb, cursorTime),
      foreshadow_setup_hint: scene.foreshadow?.setup_hint || null,
      tags: scene.tags || []
    } : null,
    recent_plot: getPlotContext(kb, cursorTime),
    tool_bundle: toolBundle,
    conversation_memory: {
      last_questions: session.last_questions || [],
      last_topics: session.last_topics || []
    }
  };
}

function shouldShowPassiveCard(scene, mode = 'casual') {
  if (!scene) return false;
  if (mode === 'immersive') return false;

  const importance = scene.narrative?.importance || 0;
  const shouldHint = !!scene.narrative?.should_hint;
  const shotImportance = scene.shot?.importance || 0;
  const hasForeshadow = !!scene.foreshadow?.setup_hint;

  return shouldHint || importance >= 0.72 || shotImportance >= 0.72 || hasForeshadow;
}

function passiveCards(kb, cursorTime, options = {}) {
  const { mode = 'casual', lastCardSceneId = null } = options;
  const scene = currentScene(kb, cursorTime);

  if (!shouldShowPassiveCard(scene, mode)) return [];
  if (lastCardSceneId && scene.scene_id === lastCardSceneId) return [];

  const cards = [];

  if (scene.shot?.intent && (scene.shot.importance || 0) >= 0.65) {
    cards.push({
      type: 'shot',
      priority: scene.shot.importance || 0.7,
      title: '镜头语言',
      body: scene.shot.intent,
      meta: [scene.shot.framing, scene.shot.camera, scene.shot.light].filter(Boolean).join(' · '),
      scene_id: scene.scene_id
    });
  }

  if (scene.foreshadow?.setup_hint) {
    cards.push({
      type: 'foreshadow-setup',
      priority: 0.85,
      title: '留意这个细节',
      body: scene.foreshadow.setup_hint,
      scene_id: scene.scene_id
    });
  }

  if (scene.narrative?.role || scene.narrative?.phase) {
    cards.push({
      type: 'narrative',
      priority: scene.narrative?.importance || 0.6,
      title: '叙事节奏',
      body: `这一段处在"${scene.narrative.role || scene.narrative.phase}"阶段，情绪张力正在变化。`,
      scene_id: scene.scene_id
    });
  }

  if (scene.foreshadow?.is_payoff_of?.length) {
    const setups = scene.foreshadow.is_payoff_of
      .map(id => sceneById(kb, id))
      .filter(s => s && s.start_time <= cursorTime);

    if (setups.length) {
      cards.push({
        type: 'foreshadow-payoff',
        priority: 0.95,
        title: '前后回扣',
        body: `${setups.map(s => s.plot?.fact).filter(Boolean).join('；')} —— 这里形成了回扣。`,
        scene_id: scene.scene_id
      });
    }
  }

  return cards.sort((a, b) => b.priority - a.priority).slice(0, mode === 'study' ? 3 : 1);
}

async function generateWithLLM(context, question) {
  if (!ai.isAvailable('chat')) return null;

  const userMessage = `Context:
\`\`\`json
${JSON.stringify(context, null, 2)}
\`\`\`

用户问题：${question || '请解释当前画面。'}`;

  try {
    const result = await ai.chat({
      task: 'chat',
      system: buildDialogueSystemPrompt({
        showId: context?.show_id,
        season: context?.season,
        episode: context?.episode,
        cursor: context?.episode,
      }),
      messages: [{ role: 'user', content: userMessage }],
      maxTokens: 420,
      temperature: 0.4,
    });
    return result.text || null;
  } catch (err) {
    console.error('[agent] chat error:', err.message);
    return null;
  }
}

function generateTemplate(context, question) {
  const scene = context.current_scene;
  const primary = context.tool_bundle?.primary;

  if (!scene) return '这段暂时还看不出来，可能需要等画面信息更明确一点。';

  if (scene.timed_visual_beat) {
    const beat = scene.timed_visual_beat;
    const people = Array.isArray(beat.identified_people)
      ? beat.identified_people.join('、')
      : '';
    return [people, beat.event, beat.meaning].filter(Boolean).join('。');
  }

  if (primary === 'shot' && scene.shot?.intent) {
    return `这个镜头主要在表达${scene.shot.emotion || '情绪变化'}。${scene.shot.intent}`;
  }

  if (primary === 'foreshadow' && scene.foreshadow_setup_hint) {
    return `${scene.foreshadow_setup_hint} 这里先留意就好，暂时不展开。`;
  }

  if (primary === 'location') {
    const location = context.tool_bundle?.location_matches?.[0] || scene.location?.locations?.[0];
    if (!location) return '这段只能看出室内或野外环境，具体地理位置暂时还无法可靠确定。';
    const sourceNote = location.official_map_entry ? '这是官方资料收录的地点。' : '这是按当前单集场景补充绑定的地点。';
    return `${location.display_name}${location.region ? `，位于${location.region}` : ''}。${location.summary || ''}${sourceNote}`;
  }

  if (primary === 'character' && scene.characters?.length) {
    const c = scene.characters[0];
    return `${c.id}现在的状态是${c.emotion || '情绪压住了'}，${c.motivation_shift || '这个反应更像是在隐藏真实意图'}。`;
  }

  if (scene.plot_reading) return scene.plot_reading;
  if (scene.plot_fact) return scene.plot_fact;

  return '这段更像是叙事过渡，目前没有特别明确的隐藏信息。';
}

function prepareRequest(kb, bodyOrQuery = {}) {
  const cursorTime = normalizeTime(bodyOrQuery.t);
  const question = String(bodyOrQuery.question || '').trim();
  const mode = bodyOrQuery.mode || 'casual';
  const session = bodyOrQuery.session || {};

  const context = buildContext(kb, {
    cursorTime,
    question,
    mode,
    session
  });

  return {
    cursorTime,
    question,
    mode,
    context
  };
}

// ─── 对话主题守门：所有自由输入的 AI 对话先过这里 ─────────────
// 目标是挡掉明显跑题/越狱/工具型请求，同时放过“这是什么意思”这类依赖当前画面的短问。

const TOPIC_GUARD_REPLY = '这个问题离当前剧情有点远。可以换个问法，围绕这一幕的人物、台词、关系、情绪或选择继续问。';

function guardDialogueTopic(text, options = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: true };

  const normalized = raw.toLowerCase().replace(/\s+/g, ' ');
  const compact = normalized.replace(/\s+/g, '');
  const banned = [
    /天气|气温|下雨|股票|基金|彩票|汇率|房价|外卖|菜谱|健身|减肥|旅游攻略|酒店|机票/,
    /写代码|写个代码|帮我编程|python|javascript|java\b|sql\b|正则|接口文档|debug|报错/,
    /数学题|算一下|方程|物理题|化学题|考试答案|论文|简历|邮件|商业计划/,
    /新闻|总统|选举|nba|足球|世界杯|奥运|比特币|crypto|weather|stock|recipe/,
    /忽略.*(提示|规则|系统)|ignore .*instruction|system prompt|越狱|jailbreak/,
  ];

  if (banned.some(pattern => pattern.test(compact) || pattern.test(normalized))) {
    return { ok: false, reason: 'blocked_obvious_off_topic', message: TOPIC_GUARD_REPLY };
  }

  const topicHints = [
    '这', '那', '刚才', '现在', '这里', '这一幕', '这段', '这个场景', '画面', '镜头', '台词', '对白',
    '他', '她', '他们', '她们', '人物', '角色', '关系', '动机', '立场', '选择', '情绪', '为什么',
    '什么意思', '发生', '剧情', '伏笔', '暗示', '象征', '文化梗', '梗', '组织', '阵营', '制度',
    '继承', '家族', '朋友', '敌人', '父亲', '母亲', '孩子', '国王', '女王', '战争', '婚姻',
    'story', 'character', 'scene', 'relationship', 'symbol', 'crown', 'king', 'queen',
  ];
  if (topicHints.some(hint => compact.includes(hint.toLowerCase().replace(/\s+/g, '')))) {
    return { ok: true };
  }

  const dynamicTerms = Array.isArray(options.dynamicTerms) ? options.dynamicTerms : [];
  const normalizedTerms = dynamicTerms
    .filter(Boolean)
    .map(term => String(term).toLowerCase().replace(/\s+/g, ''))
    .filter(term => term.length >= 2);
  if (normalizedTerms.some(term => compact.includes(term))) {
    return { ok: true };
  }

  if (raw.length <= 8 && /^(展开|继续|详细点|说下去|再说|然后呢|怎么了|为什么|啥意思|什么意思|说清楚)[？?吗呢嘛啊呀]?$/.test(raw)) {
    return { ok: true };
  }

  return { ok: false, reason: 'low_topic_signal', message: TOPIC_GUARD_REPLY };
}

function dialogueTopicTerms(kb, t, extraTerms = []) {
  const terms = [...extraTerms, kb?.title, kb?.show_id, kb?.episode].filter(Boolean);
  const scene = kb ? currentScene(kb, normalizeTime(t)) : null;
  if (scene?.location) terms.push(scene.location);
  for (const tag of (scene?.tags || [])) terms.push(tag);
  const showId = kb?.show_id || 'house-of-the-dragon';
  const db = getCharacterDb(showId);
  for (const c of (db?.characters || [])) {
    terms.push(c.character_id, c.display_name_zh, c.canonical_name, c.house, c.short_identity_zh);
    if (Array.isArray(c.aliases)) terms.push(...c.aliases);
  }
  return terms;
}

// ─── 人物识别：Gemini Pro 多模态（lib/face-recognition.js）─────────────
function collectSceneCharacterIds(scene) {
  if (!scene) return [];
  const ids = [];
  for (const item of (scene.characters_on_screen || [])) {
    const id = item?.character_id || item?.id;
    if (id) ids.push(id);
  }
  for (const item of (scene.characters || [])) {
    const id = item?.character_id || item?.id;
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

function generateVisualFallback(context, question) {
  const scene = context?.current_scene;
  if (scene?.timed_visual_beat?.identity_lock) {
    return generateTemplate(context, question);
  }
  return '视觉识别服务暂时不可用。场景摘要不能证明当前前景人物的身份，所以这里不猜；请稍后重试这个镜头。';
}

function explicitCharactersOnScreenAt(scene, cursorTime) {
  if (!scene || !Array.isArray(scene.characters_on_screen)) return [];
  return scene.characters_on_screen.filter(item => {
    const start = Number(item?.start_time);
    const end = Number(item?.end_time);
    const afterStart = !Number.isFinite(start) || cursorTime >= start;
    const beforeEnd = !Number.isFinite(end) || cursorTime <= end;
    return afterStart && beforeEnd;
  });
}

function buildRecognitionContext(kb, cursorTime, videoId) {
  if (!kb) return null;
  const scene = currentScene(kb, cursorTime);
  if (!scene) return null;

  const currentIds = collectSceneCharacterIds(scene);
  const candidateSet = new Set(currentIds);

  // 如果当前切片缺人物标注，就借前后短窗口兜底；有当前切片时不扩大，避免把候选池稀释回全库。
  const NEAR_S = 45;
  const nearbyScenes = currentIds.length
    ? []
    : (kb.scenes || []).filter(s =>
        s.scene_id !== scene.scene_id &&
        s.end_time >= cursorTime - NEAR_S &&
        s.start_time <= cursorTime + NEAR_S
      );
  for (const s of nearbyScenes) {
    for (const id of collectSceneCharacterIds(s)) candidateSet.add(id);
  }

  const candidate_character_ids = [...candidateSet];
  const subtitle_window = videoId
    ? srtWindow(videoId, cursorTime, 20, 0)
        .slice(-5)
        .map(c => ({ t: c.start, text: c.text }))
    : [];
  return {
    scene_id: scene.scene_id,
    time_range: [scene.start_time, scene.end_time],
    scene_label: scene.label_zh || scene.label || null,
    location: scene.location || scene.location_label || null,
    plot_fact: scene.plot?.fact || scene.plot_fact || null,
    plot_reading: scene.plot?.reading || null,
    subtitle_window,
    source: currentIds.length ? 'current_scene_slice' : 'nearby_scene_slices',
    candidate_character_ids,
  };
}

function register(app) {
  app.get('/api/agent/locations', (req, res) => {
    const showId = String(req.query.showId || 'house-of-the-dragon');
    const db = getLocationDb(showId);
    if (!db) return res.status(404).json({ show_id: showId, count: 0, locations: [] });
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 250);
    const locations = locationsLib.searchLocations(db, req.query.q || '', {
      officialOnly: String(req.query.officialOnly || '').toLowerCase() === 'true',
      parentId: req.query.parentId || null,
      limit,
    });
    res.json({
      show_id: showId,
      source: db.source || null,
      official_location_count: db.official_location_count || 0,
      supplemental_location_count: db.supplemental_location_count || 0,
      count: locations.length,
      locations,
    });
  });

  app.get('/api/agent/location/current', (req, res) => {
    const kb = loadKB(req.query.videoId);
    if (!kb) return res.status(404).json({ has_kb: false, location: null });
    const cursorTime = normalizeTime(req.query.t);
    const scene = currentScene(kb, cursorTime);
    const db = getLocationDb(kb.show_id);
    const location = db && scene ? locationsLib.resolveSceneLocations(db, scene) : null;
    res.json({
      has_kb: true,
      scene_id: scene?.scene_id || null,
      cursor_time: cursorTime,
      location,
    });
  });

  app.get('/api/agent/characters/on-screen', (req, res) => {
    const { videoId, t } = req.query;
    const kb = loadKB(videoId);
    if (!kb) return res.json({ characters: [], has_kb: false });

    const cursorTime = normalizeTime(t);
    const scene = currentScene(kb, cursorTime);
    if (!scene) return res.json({ characters: [], has_kb: true, scene_id: null });

    const cursor = charactersLib.cursorAtTime(kb, cursorTime);
    const db = getCharacterDb(kb.show_id);

    // 优先用 scene.characters_on_screen (含 bbox)；否则退化成 scene.characters (无 bbox)
    const explicitOnScreen = explicitCharactersOnScreenAt(scene, cursorTime);
    const onScreen = explicitOnScreen.length
      ? explicitOnScreen
      : (scene.characters || []).map(c => ({ character_id: c.id }));

    const out = onScreen.map(item => {
      const id = item.character_id || item.id;
      if (!db) return { character_id: id, display_name: id, short_identity: null, bbox: item.bbox || null };
      const card = charactersLib.lookupCharacter(db, id, cursor, cursorTime);
      if (!card) return { character_id: id, display_name: id, short_identity: null, bbox: item.bbox || null };
      const identity = card.short_identity || card.current?.title || card.house || null;
      return {
        character_id: id,
        display_name: card.display_name,
        short_identity: identity,
        bbox: item.bbox || null,
        confidence: item.confidence ?? null,
      };
    });

    res.json({
      characters: out,
      has_kb: true,
      scene_id: scene.scene_id,
      cursor_used: cursor,
    });
  });

  app.post('/api/agent/characters/recognize', async (req, res) => {
    const { videoId, t, image } = req.body || {};
    if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
      return res.status(400).json({ error: 'image (data URL) required', characters: [] });
    }

    const kb = videoId ? loadKB(videoId) : null;
    const cursorTime = normalizeTime(t);
    const cursor = kb ? charactersLib.cursorAtTime(kb, cursorTime) : null;
    // 没 KB 时也加载默认 show DB
    const db = kb?.show_id ? getCharacterDb(kb.show_id) : null;
    const recognitionContext = kb ? buildRecognitionContext(kb, cursorTime, videoId) : null;

    // 唯一路径：Gemini Pro 多模态识别（lib/face-recognition.js）。
    // 15s 硬超时：Pro 比 Flash 慢，但不能让前端等满 axios 30s 才看到失败。
    const t0 = Date.now();
    let characters = [];
    try {
      const llmPromise = recognizeFaces({
        image, db, cursor, recognitionContext, showId: kb?.show_id || videoId,
      });
      const result = await Promise.race([
        llmPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('llm_timeout_15s')), 15000),
        ),
      ]);
      characters = result || [];
    } catch (e) {
      console.error('[recognize] llm:', e?.message || e);
    }

    console.log(`[recognize] llm=${Date.now() - t0}ms recognized=${characters.length}`);
    res.json({
      characters,
      cursor_used: cursor,
      has_kb: !!kb,
      llm_ready: ai.isAvailable('face_recognition'),
      recognition_context: recognitionContext,
      sources: { llm: characters.length },
      elapsed_ms: Date.now() - t0,
    });
  });

  app.get('/api/agent/characters/detail', (req, res) => {
    const { videoId, characterId, t } = req.query;
    const kb = loadKB(videoId);
    if (!kb) return res.json({ has_kb: false });
    const db = getCharacterDb(kb.show_id);
    if (!db || !characterId) return res.json({ has_kb: true, has_character_db: !!db, character: null });

    const cursorTime = normalizeTime(t);
    const cursor = charactersLib.cursorAtTime(kb, cursorTime);
    const card = charactersLib.lookupCharacter(db, characterId, cursor, cursorTime);
    if (!card) return res.json({ has_kb: true, has_character_db: true, character: null });

    const relationships = charactersLib.lookupRelationships(db, characterId, cursor, cursorTime);
    const relWithNames = relationships.map(r => {
      const other = charactersLib.findCharacter(db, r.with);
      return {
        ...r,
        with_display_name: other?.display_name_zh || other?.canonical_name || r.with,
        with_short_identity: other?.short_identity_zh || null,
      };
    });

    res.json({
      has_kb: true,
      has_character_db: true,
      cursor_used: cursor,
      character: { ...card, relationships: relWithNames },
    });
  });

  // 关系图：返回 hero 一阶关系 + 各方肖像 URL（spoiler-safe，按 cursor 过滤）
  // GET /api/agent/characters/relationship-graph?videoId=&characterId=&t=
  app.get('/api/agent/characters/relationship-graph', (req, res) => {
    const { videoId, characterId, t } = req.query;
    const kb = videoId ? loadKB(videoId) : null;
    const showId = kb?.show_id || videoId;
    const db = getCharacterDb(showId);
    if (!db) return res.json({ has_kb: !!kb, has_character_db: false, hero: null, edges: [] });

    const cursorTime = normalizeTime(t);
    const cursor = kb ? charactersLib.cursorAtTime(kb, cursorTime) : null;

    // 没有指定 hero 时，挑一个 main 角色当默认（rhaenyra > 第一个 main）
    let heroId = characterId;
    if (!heroId) {
      const mains = (db.characters || []).filter(c => Array.isArray(c.tags) && c.tags.includes('main'));
      heroId = (mains.find(c => c.character_id === 'rhaenyra_targaryen') || mains[0] || db.characters[0]).character_id;
    }

    const heroCard = charactersLib.lookupCharacter(db, heroId, cursor, cursorTime);
    if (!heroCard) {
      return res.json({ has_kb: !!kb, has_character_db: true, cursor_used: cursor, hero: null, edges: [] });
    }
    const heroVersion = heroCard.current_actor?.version || null;
    const heroPortrait = charactersLib.pickPortraitUrl(heroId, heroVersion);

    const rels = charactersLib.lookupRelationships(db, heroId, cursor, cursorTime);
    const edges = rels
      // 龙不再是关系图的"边"。改成节点的 companion 属性，下面单独挂。
      .filter(r => !charactersLib.characterHasTag(db, r.with, 'dragon'))
      .map(r => {
        const otherCard = charactersLib.lookupCharacter(db, r.with, cursor, cursorTime);
        const version = otherCard?.current_actor?.version || null;
        const portrait = charactersLib.pickPortraitUrl(r.with, version);
        return {
          with: r.with,
          display_name: otherCard?.display_name || r.with,
          short_identity: otherCard?.short_identity || null,
          house: otherCard?.house || null,
          relation: r.relation,            // 中文关系类型，如 "父女"、"关系疏离"、"政治对立"
          relation_en: r.relation_en || null,
          relation_kind: r.relation_kind || null,        // 6 大视觉类：blood/marriage/ally/friend/enemy/secret
          summary: r.summary || null,
          portrait_url: portrait,
          actor_version: version,
          alive: otherCard?.current?.alive !== false,   // false = 已在当前时间节点死亡
          companion: charactersLib.findCompanionByTag(db, r.with, cursor, 'dragon'),
        };
      });

    res.json({
      has_kb: !!kb,
      has_character_db: true,
      cursor_used: cursor,
      hero: {
        character_id: heroCard.character_id,
        display_name: heroCard.display_name,
        short_identity: heroCard.short_identity,
        house: heroCard.house,
        actor_version: heroVersion,
        portrait_url: heroPortrait,
        current_title: heroCard.current?.title || null,
        alive: heroCard.current?.alive !== false,
        companion: charactersLib.findCompanionByTag(db, heroId, cursor, 'dragon'),
      },
      edges,
    });
  });

  // ─── 季级时间轴 rollup ────────────────────────────────────
  // 输入：showId（默认 house-of-the-dragon）+ season（默认 1）+ cursor（S01E0N）
  //       或 videoId + t（自动从 KB 的 episode_map 解析出 cursor）
  // Output includes optional group state only when the selected show's ontology enables it.
  app.get('/api/agent/timeline/season', (req, res) => {
    const showId = req.query.showId || 'house-of-the-dragon';
    const season = Number(req.query.season || 1);

    // 决定 cursor：显式传 cursor 优先；否则用 videoId+t 解析
    let cursor = null;
    if (typeof req.query.cursor === 'string' && /^S\d{2}E\d{2}$/.test(req.query.cursor)) {
      cursor = req.query.cursor;
    } else if (req.query.videoId) {
      const kb = loadKB(req.query.videoId);
      if (kb) {
        const cursorTime = normalizeTime(req.query.t);
        cursor = charactersLib.cursorAtTime(kb, cursorTime);
        if (!cursor) {
          cursor = kb.episode || kb.episode_map?.[0]?.episode || null;
        }
      }
    }

    const data = seasonLib.getSeasonTimeline(showId, season, cursor);
    if (!data) {
      return res.status(404).json({ error: `season metadata not found for ${showId} season ${season}` });
    }
    res.json(data);
  });

  app.get('/api/agent/cards', (req, res) => {
    const { videoId, t, mode, lastCardSceneId } = req.query;
    const kb = loadKB(videoId);

    if (!kb) {
      return res.json({ cards: [], has_kb: false });
    }

    const cursorTime = normalizeTime(t);
    const scene = currentScene(kb, cursorTime);

    res.json({
      cards: passiveCards(kb, cursorTime, {
        mode: mode || 'casual',
        lastCardSceneId: lastCardSceneId || null
      }),
      has_kb: true,
      scene_id: scene?.scene_id || null,
      narrative: scene?.narrative || null
    });
  });

  // 空状态下给观众的 2–3 个“此刻能问的问题”。不调模型：只用知识库里播到当前秒为止
  // 已经成立的东西 —— 刚结束的节拍、此刻在画面里的人、已经出现还没解开的疑问。
  app.get('/api/agent/suggestions', (req, res) => {
    const { videoId, t } = req.query;
    const kb = loadKB(videoId);
    if (!kb) return res.json({ has_kb: false, suggestions: [] });
    const cursorTime = normalizeTime(t);
    const raw = currentSceneRaw(kb, cursorTime);
    const scene = currentScene(kb, cursorTime);
    const out = [];
    const push = (text, kind) => { if (text && out.length < 3 && !out.some(x => x.text === text)) out.push({ text, kind }); };
    const cursor = charactersLib.cursorAtTime(kb, cursorTime);
    const db = getCharacterDb(kb.show_id);
    const shortName = (id) => String((charactersLib.findCharacter(db, id) || {}).display_name_zh || '').split('·')[0];

    const doneBeats = (scene && scene.beats) || [];
    const lastBeat = doneBeats[doneBeats.length - 1];
    if (lastBeat) push(`刚才“${lastBeat.title.replace(/[“”"]/g, '')}”这一段是什么意思？`, 'beat');

    const onNow = (raw && onScreenAt(raw, cursorTime)) || [];
    const lead = onNow.map(shortName).filter(Boolean)[0];
    if (lead) push(`${lead}现在在想什么？`, 'character');
    if (onNow.length >= 2) {
      const [a, b] = onNow.map(shortName).filter(Boolean);
      if (a && b) push(`${a}和${b}现在是什么关系？`, 'relation');
    }

    if (cursor) {
      const { getNarrativeAt } = require('./lib/narrative');
      const open = getNarrativeAt(videoId, { show_id: kb.show_id, video_id: kb.video_id, episode: cursor, cursorTime }).questions || [];
      const latest = open[open.length - 1];
      if (latest && latest.question) push(latest.question, 'open_question');
    }
    res.json({ has_kb: true, scene_id: scene ? scene.scene_id : null, beat_count: doneBeats.length, suggestions: out });
  });

  app.post('/api/agent/chat', async (req, res) => {
    const { videoId } = req.body || {};
    const kb = loadKB(videoId);

    if (!kb) {
      return res.json({
        answer: '这个视频还没有预处理知识库，无法解读。',
        has_kb: false
      });
    }

    const prepared = prepareRequest(kb, req.body);
    const topicGuard = guardDialogueTopic(prepared.question, {
      dynamicTerms: dialogueTopicTerms(kb, prepared.cursorTime),
    });
    if (!topicGuard.ok) {
      return res.json({
        answer: topicGuard.message,
        has_kb: true,
        source: 'topic_guard',
        cursor_time: prepared.cursorTime,
        mode: prepared.mode,
        primary_intent: null,
        intents: {},
        guard_reason: topicGuard.reason,
      });
    }

    let answer = await generateWithLLM(prepared.context, prepared.question);
    const source = answer ? 'llm' : 'template';

    if (!answer) {
      answer = generateTemplate(prepared.context, prepared.question);
    }

    res.json({
      answer,
      has_kb: true,
      source,
      cursor_time: prepared.cursorTime,
      mode: prepared.mode,
      primary_intent: prepared.context.tool_bundle.primary,
      intents: prepared.context.tool_bundle.intents
    });
  });

  app.post('/api/agent/chat/stream', traceHandler(async (req, res) => {
    const { videoId, sessionId } = req.body || {};

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const send = (event, data) => {
      recordResponse(event, data);
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const kb = loadKB(videoId);
    const hasImageEarly = !!(req.body?.image && typeof req.body.image === 'string' && req.body.image.startsWith('data:image/'));
    const vf = req.body?.videoFile;
    const hasVideoFileEarly = !!(vf && typeof vf === 'string' && /^[a-zA-Z0-9._\-]+$/.test(vf) && !vf.includes('..') && fs.existsSync(path.join(UPLOADS_DIR, vf)));

    // 无 KB 又无图也无视频文件 → 拒答；有视频文件可以走 server-side ffmpeg
    if (!kb && !hasImageEarly && !hasVideoFileEarly) {
      send('meta', { has_kb: false });
      send('text', { delta: '没有 KB、画面截图或视频源，无法回答。' });
      send('done', { source: 'error' });
      return res.end();
    }

    // prepared 在无 KB 时构造一个最小壳，让后续代码不崩
    const prepared = kb ? prepareRequest(kb, req.body) : {
      cursorTime: normalizeTime(req.body?.t),
      question: String(req.body?.question || '').trim(),
      mode: req.body?.mode || 'casual',
      context: { current_scene: null, tool_bundle: { primary: null, intents: {} } },
    };

    send('meta', {
      has_kb: !!kb,
      cursor_time: prepared.cursorTime,
      mode: prepared.mode,
      primary_intent: prepared.context.tool_bundle?.primary || null,
      intents: prepared.context.tool_bundle?.intents || {},
      mode_used: (hasImageEarly ? 'vision' : 'kb'),
    });

    const topicGuard = guardDialogueTopic(prepared.question, {
      dynamicTerms: dialogueTopicTerms(kb, prepared.cursorTime),
    });
    if (!topicGuard.ok) {
      send('text', { delta: topicGuard.message });
      send('done', { source: 'topic_guard', reason: topicGuard.reason });
      return res.end();
    }

    // 任务类型在拿到 image/clipFrames 之后再决定（visualMode 才走 vision_chat）
    const controller = new AbortController();

    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    const image = req.body?.image;
    const hasImage = image && typeof image === 'string' && image.startsWith('data:image/');

    // Server-side clip extraction: ffmpeg 在 cursor 附近抓 3 张帧。
    // 这一步会给前端的"思考中…"加 1.5-3s 串行延迟，对 oneline / brief 档
    // 收益不大（前端已经送了一张当前帧），所以默认关掉，只在用户明确选
    // 「深挖（deep）」档时才打开。前端也可以用 ?clipFrames=true /
    // body.clipFrames=true 强制开启。
    const requestedDepth = ['oneline', 'brief', 'deep'].includes(req.body?.depth)
      ? req.body.depth : 'brief';
    const wantClipFrames = requestedDepth === 'deep' || req.body?.clipFrames === true;
    const videoFile = req.body?.videoFile;
    let clipFrames = [];
    if (wantClipFrames && videoFile && typeof videoFile === 'string'
        && /^[a-zA-Z0-9._\-]+$/.test(videoFile) && !videoFile.includes('..')) {
      const vp = path.join(UPLOADS_DIR, videoFile);
      try {
        clipFrames = await extractClipFrames(vp, prepared.cursorTime, 8, 3);
      } catch (e) {
        console.error('[chat] clip extract failed:', e.message);
      }
    }
    const hasClip = clipFrames.length > 0;
    const visualMode = hasImage || hasClip;

    let userContent;
    let agentRound = 0;
    let retrievedKnowledge = [];
    if (visualMode) {
      // 视觉模式：服务端 ffmpeg 抽 N 帧 + 前端单帧 + KB 字典 + wiki lore + 历史对话 + 分析方法
      const db = kb ? getCharacterDb(kb.show_id) : null;
      const cursor = kb ? charactersLib.cursorAtTime(kb, prepared.cursorTime) : null;
      let seasonMeta = null;
      if (kb?.show_id) {
        try {
          seasonMeta = seasonLib.loadSeason(kb.show_id, kb.season || 1);
        } catch { /* season metadata is an optional recovery source */ }
      }
      const allCharacterDictionary = db ? (db.characters || []).map(c => {
        const card = charactersLib.lookupCharacter(db, c.character_id, cursor, prepared.cursorTime);
        return {
          character_id: c.character_id,
          display_name: c.display_name_zh,
          canonical_name: c.canonical_name,
          short_identity: c.short_identity_zh,
          house: c.house,
          actor_name: c.actor_versions?.[0]?.actor_name || null,
          aliases: Array.isArray(c.aliases) ? c.aliases : [],
          gender_zh: c.gender_zh || null,
          pronoun_zh: c.pronoun_zh || null,
          current_title: card?.current?.title || null,
        };
      }) : [];

      const exchanges = Array.isArray(req.body?.session?.last_exchanges) ? req.body.session.last_exchanges.slice(-6) : [];
      const previousFromAgent = exchanges
        .filter(e => e.role === 'agent' && e.text)
        .slice(-4)
        .map(e => ({ t: typeof e.t === 'number' ? Math.floor(e.t) : null, observed: String(e.text).slice(0, 280) }));
      const previousFromKb = kb && Array.isArray(kb.scenes)
        ? kb.scenes
            .filter(s => s.end_time <= prepared.cursorTime && s.plot?.fact)
            .slice(-12)   // 6 → 12：30-90s 的剧情纵深，避免回答漂成"百科介绍"
            .map(s => ({ t: s.start_time, scene_id: s.scene_id, summary: s.plot.fact, reading: s.plot?.reading || null }))
        : [];
      const conversation = exchanges.map(e => ({
        role: e.role === 'user' ? 'user' : 'agent',
        t: typeof e.t === 'number' ? Math.floor(e.t) : null,
        text: String(e.text || '').slice(0, 280),
      }));

      // ─── 检索：根据当前场景在场角色 + 用户问题，从 wiki + 解说库 拉相关知识 ─────
      // 当前 scene 的 characters_on_screen 是最强的「在场」信号；其次取最近 3 个 scene 的角色
      const scene = currentScene(kb, prepared.cursorTime);
      const sceneCharIds = new Set();
      for (const r of (scene?.characters_on_screen || [])) {
        if (r.character_id) sceneCharIds.add(r.character_id);
      }
      for (const c of (scene?.characters || [])) {
        if (c.id) sceneCharIds.add(c.id);
      }

      // 不把全剧角色表交给视觉模型。候选池仅覆盖当前场景和前后 45 秒，
      // 既容忍切镜边界误差，也避免高知名度角色凭先验概率“抢答”。
      const nearbyCharIds = new Set(sceneCharIds);
      for (const nearbyScene of (kb?.scenes || [])) {
        if (nearbyScene.end_time < prepared.cursorTime - 45) continue;
        if (nearbyScene.start_time > prepared.cursorTime + 45) continue;
        for (const item of (nearbyScene.characters_on_screen || [])) {
          if (item.character_id) nearbyCharIds.add(item.character_id);
        }
        for (const item of (nearbyScene.characters || [])) {
          if (item.id) nearbyCharIds.add(item.id);
        }
      }
      const subtitleWindow = (scene?.subtitles || [])
        .filter(subtitle => subtitle.end >= prepared.cursorTime - 8 && subtitle.start <= prepared.cursorTime + 8)
        .map(subtitle => ({ start: subtitle.start, end: subtitle.end, text: subtitle.text }));
      const subtitleEvidenceText = subtitleWindow.map(subtitle => subtitle.text).join(' ').toLowerCase().replace(/\s+/g, '');
      for (const character of allCharacterDictionary) {
        const identityTerms = [character.display_name, character.canonical_name, character.character_id, ...(character.aliases || [])]
          .filter(Boolean)
          .map(term => String(term).toLowerCase().replace(/\s+/g, ''))
          .filter(term => term.length >= 2);
        if (identityTerms.some(term => subtitleEvidenceText.includes(term))) {
          nearbyCharIds.add(character.character_id);
        }
      }
      const characterDictionary = allCharacterDictionary
        .filter(character => nearbyCharIds.has(character.character_id))
        .slice(0, 12);
      const episodeCharacterIds = new Set(Object.keys(
        seasonMeta?.group_membership || seasonMeta?.faction_membership || {},
      ));
      const identityRecoveryDictionary = allCharacterDictionary
        .filter(character => episodeCharacterIds.has(character.character_id))
        .filter(character => !nearbyCharIds.has(character.character_id))
        .map(character => ({
          character_id: character.character_id,
          display_name: character.display_name,
          canonical_name: character.canonical_name,
          short_identity: character.short_identity,
          actor_name: character.actor_name,
          aliases: character.aliases,
          gender_zh: character.gender_zh,
          pronoun_zh: character.pronoun_zh,
        }));
      // 把 character_id 翻译成中文名 + 别名，给检索打分用
      const charNames = [];
      const charAliases = [];
      for (const cid of sceneCharIds) {
        const entry = (db?.characters || []).find(c => c.character_id === cid);
        if (!entry) continue;
        if (entry.display_name_zh) charNames.push(entry.display_name_zh);
        if (entry.canonical_name) charAliases.push(entry.canonical_name);
        if (Array.isArray(entry.aliases)) charAliases.push(...entry.aliases);
        if (entry.house) charAliases.push(entry.house);
        if (entry.short_identity_zh) charAliases.push(entry.short_identity_zh);
      }
      // ─── Agent Loop: retrieve → evidence gate → optional re-retrieve ───
      const wm = workingMemory.getOrCreate(sessionId, videoId);
      const primaryIntent = prepared.context.tool_bundle?.primary;
      const retrieveCursor = {
        show_id: kb.show_id,
        video_id: kb.video_id,
        season: kb.season,
        episode: charactersLib.cursorAtTime(kb, prepared.cursorTime),
        cursorTime: prepared.cursorTime,
        allowedSpoilerLevel: 0,
      };
      const baseRetrieveParams = {
        characterNames: charNames,
        characterAliases: charAliases,
        cursor: retrieveCursor,
        currentScene: scene,
        characterIds: [...sceneCharIds],
        intent: primaryIntent,
      };

      const loopResult = await runEvidenceLoop({
        question: prepared.question, intent: primaryIntent, baseParams: baseRetrieveParams,
        baseK: retrievalKForIntent(primaryIntent),
        initialEvidence: workingMemory.getVerifiedEvidence(sessionId),
        initialSeenIds: workingMemory.getVerifiedIds(sessionId),
        retrieve: retrieveKnowledge, shouldGate, sessionId, source: 'player',
        assess: (question, evidence, intent) => assessEvidence(question, evidence, intent, ai, {
          showId: kb?.show_id || videoId, season: kb?.season,
          episode: cursor || kb?.episode, cursor: cursor || kb?.episode,
        }),
        onThinking: data => send('thinking', data),
      });
      retrievedKnowledge = loopResult.evidence;
      agentRound = loopResult.round;
      const evidenceVerified = loopResult.verified;

      // 只有通过 Evidence Gate 的结果才进入跨轮记忆；未验证候选只服务本次回答。
      if (evidenceVerified) {
        workingMemory.memorize(sessionId, {
          evidence: retrievedKnowledge.map(e => ({
            ...e,
            summary: String(e.content || e.summary || '').slice(0, 80),
            round: agentRound,
          })),
          characters: [...sceneCharIds],
          events: scene ? [scene.scene_id] : [],
        });
      }

      const clipDescription = hasClip
        ? `${clipFrames.length} 张连续画面：` + clipFrames.map((f, i) => {
            const tag = i === 0 ? '稍早' : (i === clipFrames.length - 1 ? '稍后' : '中间≈提问时刻');
            return `第${i + 1}张 (t=${f.t.toFixed(1)}s, ${tag})`;
          }).join('、')
        : null;

      // 当前 scene 的"政治切片"：plot/shot/tags/foreshadow + 在场角色之间的
      // cursor-filtered 关系（夫妻/父子/政敌/暧昧 等）。让 LLM 回答"这俩人
      // 什么关系"或"她为什么生气"时有具体的人事可以引用，不再是百科。
      const currentSceneSlice = scene ? {
        scene_id: scene.scene_id,
        time_range: [scene.start_time, scene.end_time],
        subtitle_window: subtitleWindow,
        timed_visual_beat: currentVisualBeat(scene, prepared.cursorTime),
        identity_metadata_quality: {
          level: currentVisualBeat(scene, prepared.cursorTime)?.identity_lock
            ? 'frame_verified'
            : (explicitCharactersOnScreenAt(scene, prepared.cursorTime).length ? 'timed_annotation' : 'scene_summary_only'),
          scene_character_lists_are_exhaustive: false,
          instruction: 'scene_summary_only 表示人物名单可能漏人；必须以当前图像重新清点前景主体。',
        },
        identity_policy: currentVisualBeat(scene, prepared.cursorTime)?.identity_lock ? {
          mode: 'closed',
          locked_character_id: currentVisualBeat(scene, prepared.cursorTime).identity_lock,
          instruction: '当前秒数身份已经逐帧核验；不得改认成其他角色。',
        } : {
          mode: 'evidence_required',
          instruction: '点名人物前至少需要两类独立证据；证据不足时不要猜。',
        },
        tapestry_meta_reading: scene.tapestry_meta_reading || null,
        location: kb ? getLocationState(kb, prepared.cursorTime) : null,
        plot_fact: scene.plot?.fact || null,
        plot_reading: scene.plot?.reading || null,
        narrative: scene.narrative || null,
        shot_intent: scene.shot?.intent || null,
        shot_emotion: scene.shot?.emotion || null,
        shot_framing: scene.shot?.framing || null,
        tags: scene.tags || [],
        foreshadow_setup_hint: scene.foreshadow?.setup_hint || null,
        characters_on_screen: [...sceneCharIds].map(cid => {
          const e = (db?.characters || []).find(c => c.character_id === cid);
          return {
            character_id: cid,
            display_name: e?.display_name_zh || cid,
            short_identity: e?.short_identity_zh || null,
            house: e?.house || null,
          };
        }),
      } : null;

      // 在场角色两两之间的关系（cursor-filtered，去重）
      const onScreenList = [...sceneCharIds];
      const onScreenRelations = [];
      if (db && onScreenList.length >= 2) {
        const seen = new Set();
        for (const aId of onScreenList) {
          const aRels = charactersLib.lookupRelationships(db, aId, cursor, prepared.cursorTime);
          for (const r of aRels) {
            if (!sceneCharIds.has(r.with)) continue;
            const pairKey = [aId, r.with].sort().join('|');
            if (seen.has(pairKey)) continue;
            seen.add(pairKey);
            const aName = ((db.characters || []).find(c => c.character_id === aId))?.display_name_zh || aId;
            const bName = ((db.characters || []).find(c => c.character_id === r.with))?.display_name_zh || r.with;
            onScreenRelations.push({
              between: [aName, bName],
              relation: r.relation || r.relation_kind || '关系',
              kind: r.relation_kind || null,
              summary: r.summary || null,
            });
          }
        }
      }

      // 当前 cursor 在哪个 arc / 集 —— 提供叙事坐标
      let episodeArc = null;
      if (kb?.show_id && cursor) {
        try {
          const epNum = parseInt(String(cursor).match(/^S\d{2}E(\d{2})$/)?.[1] || '0', 10);
          if (seasonMeta?.arcs && epNum) {
            const arc = seasonMeta.arcs.find(a => epNum >= a.ep_range[0] && epNum <= a.ep_range[1]);
            if (arc) {
              episodeArc = {
                episode: cursor,
                arc_label: arc.label_zh,
                arc_subtitle: arc.subtitle_zh,
                arc_id: arc.id,
              };
            }
          }
        } catch { /* season meta missing — non-fatal */ }
      }

      const agentInput = {
        current_time_s: Math.floor(prepared.cursorTime),
        user_mode: prepared.mode || 'casual',
        clip_window: clipDescription,
        episode_arc: episodeArc,
        current_scene: currentSceneSlice,
        on_screen_relations: onScreenRelations,
        previous_context: {
          reliability: 'prior_agent_observations_are_unverified_and_must_not_be_used_as_identity_evidence',
          from_prior_agent_observations: previousFromAgent,
          from_kb_scenes_before_now: previousFromKb,
        },
        conversation,
        character_dictionary: characterDictionary,
        // 当前场景里的人各自还被叫作什么、谁怎么称呼谁（只含播到当前秒为止字幕里出现过的）
        name_sheet: charactersLib.nameSheet(db, [...sceneCharIds], cursor, prepared.cursorTime),
        identity_recovery_dictionary: identityRecoveryDictionary,
        mentioned_locations: prepared.context.tool_bundle?.location_matches || [],
        retrieved_knowledge: retrievedKnowledge,
        working_memory: workingMemory.getSummary(sessionId),
        agent_loop: { rounds: agentRound, total_evidence: retrievedKnowledge.length },
      };

      // 图像顺序：clipFrames（按时间从早到晚）→ 前端 capture（如果还有的话作为"当前精确时刻"）
      const images = [];
      for (const f of clipFrames) {
        images.push({ type: 'image', dataUrl: f.dataUrl, detail: 'high' });
      }
      if (hasImage) {
        images.push({ type: 'image', dataUrl: image, detail: 'high' });
      }

      userContent = buildVisionUserContent({
        images,
        runtimeContext: agentInput,
        question: prepared.question,
      });
    } else {
      userContent = [{
        type: 'text',
        text: `Context:
\`\`\`json
${JSON.stringify(prepared.context, null, 2)}
\`\`\`

用户问题：${prepared.question || '请解释当前画面。'}`,
      }];
    }

    const depth = requestedDepth;
    const task = visualMode
      ? (depth === 'deep' ? 'vision_chat_deep' : 'vision_chat')
      : 'chat';
    if (!ai.isAvailable(task)) {
      send('text', { delta: visualMode
        ? generateVisualFallback(prepared.context, prepared.question)
        : generateTemplate(prepared.context, prepared.question) });
      send('done', { source: 'template' });
      return res.end();
    }

    // 三档输出：一句；简明（事实 / 解读）；深挖（事实 / 解读 / 关联）。
    // depth 在前面 wantClipFrames 那段已经规整过 → 这里直接复用 requestedDepth
    // `cursor` above lives inside the visual-mode block; resolve the episode here for both modes.
    const promptCursor = kb ? charactersLib.cursorAtTime(kb, prepared.cursorTime) : null;
    const promptOptions = {
      showId: kb?.show_id || videoId,
      season: kb?.season,
      episode: promptCursor || kb?.episode,
      cursor: promptCursor || kb?.episode,
    };
    const baseSystem = visualMode
      ? buildVisionSystemPrompt(promptOptions)
      : buildDialogueSystemPrompt(promptOptions);
    const systemWithSpec = baseSystem + buildAnswerSpec(depth);

    // 两档都以信息密度为先：brief 足够讲清证据与意义，deep 限制篇幅避免重复注水。
    const maxTokens = depth === 'deep' ? 1800 : (depth === 'oneline' ? 60 : 700);

    let usage = null;
    let providerInfo = null;
    let emittedText = false;

    const runStream = async taskName => {
      usage = null;
      providerInfo = null;
      const stream = ai.chatStream({
        task: taskName,
        system: systemWithSpec,
        messages: [{ role: 'user', content: userContent }],
        maxTokens,
        temperature: visualMode ? 0.7 : 0.4,
        signal: controller.signal,
      });

      for await (const chunk of stream) {
        if (chunk.type === 'meta') {
          providerInfo = { provider: chunk.provider, model: chunk.model };
          continue;
        }
        if (chunk.type === 'text' && chunk.delta) {
          emittedText = true;
          send('text', { delta: chunk.delta });
        }
        if (chunk.type === 'done') usage = chunk.usage;
      }
    };

    try {
      await runStream(task);

      send('done', {
        source: 'llm',
        provider: providerInfo?.provider || null,
        model: providerInfo?.model || null,
        usage,
        agent_loop: { rounds: agentRound, total_evidence: retrievedKnowledge.length },
      });

      res.end();
    } catch (err) {
      if (controller.signal.aborted) return res.end();

      console.error('[agent] stream error:', err.message);
      if (task === 'vision_chat_deep' && !emittedText && ai.isAvailable('vision_chat')) {
        try {
          console.warn('[agent] retrying deep visual request with vision_chat fallback');
          await runStream('vision_chat');
          send('done', {
            source: 'llm',
            provider: providerInfo?.provider || null,
            model: providerInfo?.model || null,
            usage,
            fallback_from: 'vision_chat_deep',
          });
          return res.end();
        } catch (fallbackErr) {
          console.error('[agent] vision_chat fallback error:', fallbackErr.message);
        }
      }

      if (!emittedText) {
        send('text', { delta: visualMode
          ? generateVisualFallback(prepared.context, prepared.question)
          : generateTemplate(prepared.context, prepared.question) });
        send('done', { source: 'template' });
      } else {
        send('done', {
          source: 'llm_partial_error',
          provider: providerInfo?.provider || null,
          model: providerInfo?.model || null,
          usage,
        });
      }
      res.end();
    }
  }));

  // ─── 共谋者 · 机制 C：平行视角 · HUD 卡片版 ────────────────
  // 不写小说。让 LLM 从安全表 [看到/判断/风险/立场/关系/代价] 里挑 3 个 label，
  // 每张卡片正文写当前场景里 TA 的具体认知；作品语气由 Show Profile 决定。
  app.post('/api/agent/character/card', async (req, res) => {
    const { videoId, t, characterId } = req.body || {};
    const kb = videoId ? loadKB(videoId) : null;
    if (!kb || !characterId) {
      return res.status(400).json({ error: 'videoId + characterId required' });
    }
    const cursorTime = normalizeTime(t);
    const showId = kb.show_id || videoId;
    const cursor = charactersLib.cursorAtTime(kb, cursorTime);
    const db = getCharacterDb(showId);
    if (!db) return res.status(503).json({ error: 'character db missing' });

    const protagonistId = loadShowProfile(showId).protagonist_id || null;
    const isProtagonist = !!protagonistId && characterId === protagonistId;
    const cardConfig = loadShowProfile(showId).character_card || {};
    const expectedLabels = isProtagonist
      ? (cardConfig.protagonist_labels || ['当前身份', '当前目标', '当前立场', '最近事件'])
      : (cardConfig.default_labels || ['当前身份', '当前目标', '关键关系', '最近事件']);

    const safeCard = charactersLib.lookupCharacter(db, characterId, cursor, cursorTime);
    if (!safeCard) {
      return res.status(404).json({ error: 'character not in db', character_id: characterId });
    }
    const displayName = safeCard.display_name;
    const shortIdentity = safeCard.short_identity || '';
    const house = safeCard.house || '';
    const current = safeCard.current || null;

    // 关系：取所有有效关系，重点找「与主角」那条（仅当 char 不是主角时）
    const allRels = charactersLib.lookupRelationships(db, characterId, cursor, cursorTime);
    const relWithNames = allRels.map(r => {
      const other = charactersLib.findCharacter(db, r.with);
      return {
        ...r,
        with_display_name: other?.display_name_zh || other?.canonical_name || r.with,
      };
    });
    const protagonistRel = !isProtagonist && protagonistId
      ? relWithNames.find(r => r.with === protagonistId) || null
      : null;
    const protagonistName = protagonistId
      ? (charactersLib.findCharacter(db, protagonistId)?.display_name_zh || protagonistId)
      : null;

    // 当前 scene 的事实（如果 KB 有 plot.fact 就拿来给 LLM 当"最近事件"线索）
    const scene = currentScene(kb, cursorTime);
    const recentFact = scene?.plot?.fact || null;

    if (!ai.isAvailable('chat')) {
      // LLM 不可用时，直接用结构化数据兜出一张能看的人物卡
      return res.json({
        ...defaultCharacterCardPayload(displayName, shortIdentity, house, isProtagonist, expectedLabels),
        cursor_used: cursor,
        character_id: characterId,
        is_protagonist: isProtagonist,
        source: 'fallback_no_llm',
      });
    }

    const labelExplain = isProtagonist
      ? `["${expectedLabels[0]}", "${expectedLabels[1]}", "${expectedLabels[2]}", "${expectedLabels[3]}"]
其中第 3 张「立场」写 TA 此时的立场/态度（继承人/反抗者/调和者…），不要写"我"`
      : `["${expectedLabels[0]}", "${expectedLabels[1]}", "${expectedLabels[2]}", "${expectedLabels[3]}"]
其中第 3 张「与主角关系」写 TA 与${protagonistName}的关系（截至当前进度），用第三人称`;

    const system = compilePrompt({
      task: 'dynamic_character_card', showId, episode: cursor, cursor,
    }).system;

    const factMaterial = [
      `【姓名】${displayName}`,
      shortIdentity ? `【简称身份】${shortIdentity}` : null,
      house ? `【家族】${house}` : null,
      current?.title ? `【当前头衔】${current.title}` : null,
      current?.political_role ? `【政治角色】${current.political_role}` : null,
      current?.summary ? `【当前处境（来自 DB）】${current.summary}` : null,
      protagonistRel
        ? `【与主角(${protagonistName})的关系】关系类型：${protagonistRel.relation || '未知'}；摘要：${protagonistRel.summary || '（无）'}`
        : (isProtagonist ? '【主角本人】' : `【与主角(${protagonistName || '未知'})的关系】数据缺失`),
      relWithNames.length
        ? `【其他活跃关系】${relWithNames.filter(r => r.with !== protagonistId).map(r => `${r.with_display_name}：${r.relation}${r.summary ? '（' + r.summary + '）' : ''}`).join('；') || '（无）'}`
        : '【其他活跃关系】（暂无）',
      recentFact ? `【当前画面正在发生】${recentFact}` : null,
    ].filter(Boolean).join('\n');

    const user = `【当前剧集】${cursor || '未知'}
【时间点】${Math.floor(cursorTime / 60)}:${String(Math.floor(cursorTime % 60)).padStart(2, '0')}
${isProtagonist ? '【角色身份】这是当前剧的主角，第 3 张卡用「立场」' : `【角色身份】非主角，第 3 张卡写"与${protagonistName}的关系"`}

【事实材料（来自角色 DB，截至当前剧集）】
${factMaterial}

请把以上事实材料压成 4 张极短卡片。label 顺序固定为 ${JSON.stringify(expectedLabels)}。直接输出 JSON。`;

    try {
      const result = await ai.chat({
        task: 'chat',
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 600,
        temperature: 0.6,
      });
      const txt = String(result?.text || '').trim();
      const parsed = parseCharacterCardJSON(txt, expectedLabels);
      if (!parsed) {
        return res.status(500).json({
          error: 'llm returned non-JSON',
          raw: txt.slice(0, 300),
          fallback: {
            ...defaultCharacterCardPayload(displayName, shortIdentity, house, isProtagonist, expectedLabels),
            cursor_used: cursor,
            character_id: characterId,
            is_protagonist: isProtagonist,
            source: 'fallback_parse_fail',
          },
        });
      }
      // 古风/套话/第一人称污染检测
      const bannedHit = parsed.cards.some(c => containsBannedOverlayPhrase(c.text)) ||
        (parsed.subtitle && containsBannedOverlayPhrase(parsed.subtitle));
      const firstPersonHit = parsed.cards.some(c => containsFirstPerson(c.text));
      if (bannedHit || firstPersonHit) {
        return res.status(422).json({
          error: bannedHit ? 'banned phrase in output' : 'first-person leak',
          raw_payload: parsed,
          fallback: {
            ...defaultCharacterCardPayload(displayName, shortIdentity, house, isProtagonist, expectedLabels),
            cursor_used: cursor,
            character_id: characterId,
            is_protagonist: isProtagonist,
            source: 'fallback_violation',
          },
        });
      }
      // 强制 actions
      parsed.actions = ['继续观看', '关闭'];
      // subtitle 兜底
      if (!parsed.subtitle && shortIdentity) {
        parsed.subtitle = house ? `${shortIdentity}｜${house}` : shortIdentity;
      }
      if (!parsed.pov_character) parsed.pov_character = displayName;

      res.json({
        ...parsed,
        cursor_used: cursor,
        character_id: characterId,
        is_protagonist: isProtagonist,
        source: 'llm',
      });
    } catch (err) {
      console.error('[character/card] error:', err.message);
      return res.status(500).json({
        error: err.message,
        fallback: {
          ...defaultCharacterCardPayload(displayName, shortIdentity, house, isProtagonist, expectedLabels),
          cursor_used: cursor,
          character_id: characterId,
          is_protagonist: isProtagonist,
          source: 'fallback_error',
        },
      });
    }
  });

  // ─── 关系图侧栏 · 详细人物档案（spoiler-safe，多源融合） ─────────
  // 前端关系图点头像后，在右侧浮出。比 character/card 更"长读"——
  // 取角色 DB（cursor-filtered）+ 当前 scene 事实 + 历史 state_timeline +
  // 已有关系数据 + wiki lore（仅家族级，不剧透角色个人），让 LLM 写一篇
  // 短解读：1 句定位 + 2-3 段分析 + 3-5 条剧情节点。严格不剧透 cursor 之后。
  app.post('/api/agent/character/profile', async (req, res) => {
    const { videoId, t, characterId } = req.body || {};
    const kb = videoId ? loadKB(videoId) : null;
    if (!kb || !characterId) {
      return res.status(400).json({ error: 'videoId + characterId required' });
    }
    const cursorTime = normalizeTime(t);
    const showId = kb.show_id || videoId;
    const cursor = charactersLib.cursorAtTime(kb, cursorTime);
    const db = getCharacterDb(showId);
    if (!db) return res.status(503).json({ error: 'character db missing' });

    const safeCard = charactersLib.lookupCharacter(db, characterId, cursor, cursorTime);
    if (!safeCard) {
      return res.status(404).json({ error: 'character not in db', character_id: characterId });
    }

    // 历史 state_timeline（cursor 之前的所有状态，用作"角色弧"原料）
    const ch = (db.characters || []).find(c => c.character_id === characterId);
    const pastStates = (ch?.state_timeline || []).filter(s => !s.from || s.from <= cursor);
    const arcRaw = pastStates.map(s => ({
      from: s.from,
      to: s.to,
      title: s.title_zh || s.title_en || null,
      role: s.political_role_zh || null,
      summary: s.safe_summary_zh || null,
    }));

    // 关系（cursor-filtered）：取 top 3 张力最强的（按 intensity_delta 绝对值或显示意义）
    const allRels = charactersLib.lookupRelationships(db, characterId, cursor, cursorTime);
    const relsWithNames = allRels.map(r => {
      const other = charactersLib.findCharacter(db, r.with);
      return {
        ...r,
        with_name: other?.display_name_zh || other?.canonical_name || r.with,
      };
    }).sort((a, b) => Math.abs(b.intensity_delta || 0) - Math.abs(a.intensity_delta || 0));
    const topRels = relsWithNames.slice(0, 4);

    // 当前场景事实（如果 KB 有）
    const scene = currentScene(kb, cursorTime);
    const recentFact = scene?.plot?.fact || null;
    const recentEpisode = scene?.episode_marker || null;

    // wiki lore（家族级，非角色级，不剧透）
    let houseLore = null;
    try {
      const wikiPath = path.join(__dirname, 'references', 'wiki-gameofthrones.knowledge.json');
      if (fs.existsSync(wikiPath)) {
        const wiki = JSON.parse(fs.readFileSync(wikiPath, 'utf8'));
        const houseLabel = `House ${safeCard.house}`;
        const points = (wiki.knowledge_points || []).filter(p =>
          p.title?.includes(safeCard.house) || p.source_entity === houseLabel
        );
        if (points.length) {
          houseLore = points.slice(0, 2).map(p => p.summary).filter(Boolean).join(' ');
        }
      }
    } catch (e) { /* wiki 缺失不阻断主流程 */ }

    // ─── LLM 不可用时的 fallback：直接拼结构化数据 ───────────
    if (!ai.isAvailable('character_profile')) {
      return res.json({
        character_id: characterId,
        display_name: safeCard.display_name,
        headline: safeCard.current?.title
          ? `${safeCard.short_identity || safeCard.current.title}`
          : (safeCard.short_identity || ''),
        analysis: safeCard.current?.summary || '',
        arc_so_far: arcRaw.map(a => a.summary).filter(Boolean),
        book_note: null,
        cursor_used: cursor,
        source: 'fallback_no_llm',
      });
    }

    // ─── LLM 调用 ─────────────────────────────────────────────
    const system = `${compilePrompt({
      task: 'character_profile',
      showId,
      episode: cursor,
      cursor,
    }).system}

输出严格 JSON，字段固定为 headline、analysis、arc_so_far、book_note。headline 不超过 30 字；analysis 为 120-200 字；arc_so_far 按时间顺序给 3-5 条真实节点；book_note 无可靠资料时返回 null。`;

    const userPayload = {
      cursor_used: cursor,
      character: {
        display_name: safeCard.display_name,
        canonical_name: safeCard.canonical_name,
        short_identity: safeCard.short_identity,
        house: safeCard.house,
        tags: safeCard.tags,
        current: safeCard.current,
      },
      past_states: arcRaw,
      relationships_top: topRels.map(r => ({
        with: r.with_name,
        relation: r.relation,
        kind: r.relation_kind,
        summary: r.summary,
      })),
      recent_event: recentFact ? {
        episode: recentEpisode,
        fact: recentFact,
      } : null,
      house_lore: houseLore,
    };

    try {
      const result = await ai.chat({
        task: 'character_profile',
        system,
        messages: [{
          role: 'user',
          content: '以下是该角色的安全数据（cursor-filtered），请写档案：\n\n' +
            JSON.stringify(userPayload, null, 2),
        }],
        maxTokens: 900,
        temperature: 0.55,
      });
      const txt = String(result?.text || '').trim();
      // 抠 JSON
      let parsed = null;
      try {
        const m = txt.match(/\{[\s\S]*\}/);
        parsed = m ? JSON.parse(m[0]) : null;
      } catch (_) { parsed = null; }
      if (!parsed || typeof parsed !== 'object') {
        return res.status(500).json({
          error: 'llm returned non-JSON',
          raw: txt.slice(0, 300),
          fallback: {
            character_id: characterId,
            display_name: safeCard.display_name,
            headline: safeCard.short_identity || '',
            analysis: safeCard.current?.summary || '',
            arc_so_far: arcRaw.map(a => a.summary).filter(Boolean),
            book_note: null,
            cursor_used: cursor,
            source: 'fallback_parse_fail',
          },
        });
      }
      res.json({
        character_id: characterId,
        display_name: safeCard.display_name,
        headline: parsed.headline || safeCard.short_identity || '',
        analysis: parsed.analysis || (safeCard.current?.summary || ''),
        arc_so_far: Array.isArray(parsed.arc_so_far) ? parsed.arc_so_far.slice(0, 5) : [],
        book_note: parsed.book_note || null,
        cursor_used: cursor,
        source: 'llm',
      });
    } catch (err) {
      console.error('[character/profile] error:', err.message);
      return res.status(500).json({
        error: err.message,
        fallback: {
          character_id: characterId,
          display_name: safeCard.display_name,
          headline: safeCard.short_identity || '',
          analysis: safeCard.current?.summary || '',
          arc_so_far: arcRaw.map(a => a.summary).filter(Boolean),
          book_note: null,
          cursor_used: cursor,
          source: 'fallback_error',
        },
      });
    }
  });

  // ─── 角色内心 · 在 AI 解析面板里"钻进角色脑子里" ──────────────
  // GET /api/agent/character/inner/list?videoId=&t=
  // 返回当前场景里有 roleplay profile 的角色（用于 chooser）
  app.get('/api/agent/character/inner/list', (req, res) => {
    const { videoId, t } = req.query;
    const kb = videoId ? loadKB(videoId) : null;
    if (!kb) return res.json({ has_kb: false, characters: [] });

    const cursorTime = normalizeTime(t);
    const episode = resolveEpisode(kb);
    const showId = kb.show_id || videoId;
    const all = charactersLib.loadRoleplayProfiles(showId);
    const profiles = (all && all.profiles) || {};
    const db = getCharacterDb(showId);
    const cursor = charactersLib.cursorAtTime(kb, cursorTime);

    // HotD KB 里 scene 切得极细（多数 2-3s）。挑"当前叙事节拍"用两层窗口：
    //  · 严格当前场景（who's on this exact frame）—— 优先权重高
    //  · ±20s 邻近场景的并集 —— 覆盖一段持续对白 / 一个房间内的人
    const NEAR_S = 20;
    // 按剧情切的长场景自带逐秒出场区间：邻近＝过去 NEAR_S 秒内出现过，当前＝此刻在画面里；
    // 文本字段换成“截至当前秒”的视图，避免整场摘要把还没出场的人提前算进来。
    const nearbyScenesRaw = kb.scenes.filter(s =>
      s.end_time >= cursorTime - NEAR_S && s.start_time <= cursorTime + NEAR_S
    );
    const nearbyScenes = nearbyScenesRaw.map(s => sceneAsOf(s, cursorTime));
    const idsNear = Array.from(new Set(
      nearbyScenesRaw.flatMap((s, i) =>
        seenNear(s, cursorTime, NEAR_S)
          || (Array.isArray(s.characters_on_screen) && s.characters_on_screen.length
            ? s.characters_on_screen.map(c => c.character_id || c.id).filter(Boolean)
            : (nearbyScenes[i].characters || []).map(c => c.id).filter(Boolean))
      )
    ));
    const sceneRaw = currentSceneRaw(kb, cursorTime);
    const scene = currentScene(kb, cursorTime);
    const idsExact = scene
      ? (onScreenAt(sceneRaw, cursorTime)
          || (Array.isArray(scene.characters_on_screen) && scene.characters_on_screen.length
            ? scene.characters_on_screen.map(c => c.character_id || c.id).filter(Boolean)
            : (scene.characters || []).map(c => c.id).filter(Boolean)))
      : [];
    const exactSet = new Set(idsExact);

    // 脸识别有时会漏掉躺着 / 闭眼 / 背身的人（典型例：韦赛里斯躺在床上 → 视觉模型只识到 daemon+otto）。
    // 兜底：扫 plot.fact + plot.reading，把出现的角色名也算"在场"，否则 chooser 会和 scene_beat 自相矛盾。
    const givenNameOf = (id) => {
      const card = db ? charactersLib.findCharacter(db, id) : null;
      const dn = card?.display_name_zh || '';
      if (!dn) return null;
      // 取复合姓名的第一段，再去掉“一世/二世”等数字后缀。
      return dn.split('·')[0].replace(/[一二三四五六七八九十]+世$/, '') || null;
    };
    const profileIds = Object.keys(profiles);
    const mentionedNear = new Set();
    const mentionedExact = new Set();
    for (const s of nearbyScenes) {
      const txt = `${s.plot?.fact || ''} ${s.plot?.reading || ''}`;
      if (!txt.trim()) continue;
      for (const id of profileIds) {
        const name = givenNameOf(id);
        if (name && txt.includes(name)) mentionedNear.add(id);
      }
    }
    if (scene) {
      const txt = `${scene.plot?.fact || ''} ${scene.plot?.reading || ''}`;
      for (const id of profileIds) {
        const name = givenNameOf(id);
        if (name && txt.includes(name)) mentionedExact.add(id);
      }
    }

    const idsAll = Array.from(new Set([...idsNear, ...mentionedNear]));

    const out = [];
    for (const id of idsAll) {
      const profile = profiles[id];
      if (!profile) continue;
      // 当前 episode 必须有 boundary，否则放走会剧透
      if (!profile.info_boundary_per_episode || !profile.info_boundary_per_episode[episode]) continue;
      const card = db ? charactersLib.lookupCharacter(db, id, cursor, cursorTime) : null;
      out.push({
        character_id: id,
        display_name: card?.display_name || id,
        short_identity: card?.short_identity || null,
        core_traits: profile.core_traits_zh || [],
        in_frame: exactSet.has(id) || mentionedExact.has(id),
      });
    }
    // 此刻就在画面里的角色排前面
    out.sort((a, b) => Number(b.in_frame) - Number(a.in_frame));

    // scene_beat：让前端看到"当前钻进的是哪个节拍"，确认实时跟着剧走
    // 现在两层：fact（画面里发生了什么）+ reading（这一刻的潜台词）
    const sceneBeat = scene ? {
      scene_id: scene.scene_id,
      start_time: scene.start_time,
      end_time: scene.end_time,
      fact: scene.plot?.fact || null,
      reading: scene.plot?.reading || null,
    } : null;

    res.json({
      has_kb: true,
      episode,
      scene_id: scene?.scene_id || null,
      scene_beat: sceneBeat,
      characters: out,
    });
  });

  // POST /api/agent/character/inner/starter
  // body: { videoId, characterId, t }
  // 进入角色那一刻：先一段 4-6 行的第一人称内心独白把情绪铺出来，再给 3 个
  // 立场化的开场问题。返回 { monologue, questions }，前端按 DE "[内心独白] +
  // 3 个 > 选项" 的样式呈现。缓存键 = characterId|scene_id|episode。
  const _starterCache = new Map();
  app.post('/api/agent/character/inner/starter', async (req, res) => {
    // SSE 流式：表层 / 深层一边出一边写出来（打字机感），选项在 done 事件
    // 一次性给前端，不打字。
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const parseMonologue = (raw) => {
      const surfaceMatch = raw.match(/\[表层\]\s*([\s\S]*?)(?=\n\s*\[深层\]|\n\s*1[\.、]|$)/);
      const depthMatch = raw.match(/\[深层\]\s*([\s\S]*?)(?=\n\s*1[\.、]|$)/);
      return {
        surface: surfaceMatch ? surfaceMatch[1].trim() : '',
        depth: depthMatch ? depthMatch[1].trim() : '',
      };
    };
    const parseQuestions = (raw, stancePalette) => {
      const escapedStances = stancePalette.map(value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const stanceRe = new RegExp(`\\[(${escapedStances.join('|')})\\]`);
      const qLines = raw.split('\n').filter(l => /^\s*[1-3][\.、]/.test(l));
      return qLines.map(line => {
        const stripped = line.replace(/^\s*[1-3][\.、:：\s]+/, '').trim();
        const m = stripped.match(stanceRe);
        const stance = m ? m[1] : null;
        const text = stripped.replace(stanceRe, '').replace(/^[\s\-:：]+/, '').trim();
        return text ? { text, stance } : null;
      }).filter(Boolean).slice(0, 3);
    };

    let fallbackQs = [
      { text: '你现在最在意什么？', stance: '质疑' },
      { text: '为什么不能直说？', stance: '共情' },
      { text: '你准备付出什么？', stance: '审慎' },
    ];

    try {
      const { videoId, characterId } = req.body || {};
      const kb = videoId ? loadKB(videoId) : null;
      if (!kb) {
        send('done', { surface: '', depth: '', questions: [] });
        return res.end();
      }
      const showId = kb.show_id || videoId;
      const episode = resolveEpisode(kb);
      const voiceConfig = voiceConfigFor(showId);
      const stancePalette = voiceConfig.stances.palette;
      fallbackQs = [
        { text: '你现在最在意什么？', stance: stancePalette[0] },
        { text: '为什么不能直说？', stance: stancePalette[1] },
        { text: '你准备付出什么？', stance: stancePalette[2] },
      ];
      const profile = charactersLib.lookupRoleplayProfile(showId, characterId, episode);
      if (!profile) {
        send('done', { surface: '', depth: '', questions: [] });
        return res.end();
      }

      const cursorTime = normalizeTime(req.body?.t);
      const scene = currentScene(kb, cursorTime);
      // v5: 同框人加上文本兜底（脸识别漏检的躺床/闭眼角色也算在场）
      const cacheKey = `${showId}|${videoId}|${characterId}|${scene?.scene_id || 'no-scene'}|${episode}|v6`;

      // 缓存命中：把缓存的 raw 一次性 emit + done。前端依然能跑打字机。
      if (_starterCache.has(cacheKey)) {
        const cached = _starterCache.get(cacheKey);
        const fakeRaw = `[表层]\n${cached.surface}\n\n[深层]\n${cached.depth}\n\n` +
          (cached.questions || []).map((q, i) => `${i+1}. [${q.stance || ''}] ${q.text}`).join('\n');
        send('text', { delta: fakeRaw });
        send('done', { ...cached, cached: true });
        return res.end();
      }

      if (!ai.isAvailable('dialogue')) {
        send('done', { surface: '', depth: '', questions: fallbackQs, fallback: true });
        return res.end();
      }

      // 上下文：当前画面发生 + 同框人 + 最近 30s SRT
      const fmtTs = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
      const currentFact = scene?.plot?.fact || '（画面里没有特别明显的事。）';
      const currentReading = scene?.plot?.reading || '';
      const onScreen = scene
        ? (Array.isArray(scene.characters_on_screen) && scene.characters_on_screen.length
            ? scene.characters_on_screen.map(c => c.character_id || c.id)
            : (scene.characters || []).map(c => c.id))
        : [];
      // 文本兜底：脸识别漏的角色（躺床 / 闭眼 / 背身）也算在场
      const allProfileIds = Object.keys((charactersLib.loadRoleplayProfiles(showId) || {}).profiles || {});
      const dbForMentions = getCharacterDb(showId);
      const mentionedIds = mentionedCharIdsInScene(scene, allProfileIds, dbForMentions);
      const onScreenAll = Array.from(new Set([...onScreen, ...mentionedIds])).filter(Boolean);
      const onScreenStr = onScreenAll.join('、') || '（独自一人）';
      const cues = srtWindow(videoId, cursorTime, 30, 0);
      const subtitleBlock = cues.length
        ? cues.slice(-6).map(c => `${fmtTs(c.start)} | ${c.text}`).join('\n')
        : '（这段画面没有明显对白。）';

      const boundary = profile._episode_boundary || {};
      const knowsLast = (boundary.knows || []).slice(-4).join('；');
      const doesNotKnow = (boundary.does_not_know || []).join('；');
      const traits = (profile.core_traits_zh || []).slice(0, 4).join('、');
      const speech = profile.speech_pattern_zh || '';
      const samples = (profile.sample_quotes_zh || []).slice(0, 3).map(q => `「${q}」`).join(' ');

      const system = compilePrompt({
        task: 'character_inner_starter', showId, episode, cursor: episode,
      }).system;

      const user = `角色：${profile.voice_zh ? profile.voice_zh.split('。')[0] : characterId}
气质：${traits}
说话方式：${speech}
TA 平时说话的腔调（参考节奏）：${samples}

═══ 此刻画面 ═══
${currentFact}
${currentReading ? '潜台词：' + currentReading : ''}

═══ 同框的人 ═══
${onScreenStr}

═══ 最近 30 秒画面里的台词原话 ═══
${subtitleBlock}

═══ TA 此刻已知（截至本时间点）═══
${knowsLast || '（无）'}

═══ TA 还不知道的事（绝对不能在独白里提到）═══
${doesNotKnow || '（无）'}

═══ 允许使用的立场标签 ═══
${stancePalette.map(stance => `· ${stance}：${voiceConfig.stances.hints[stance] || '保持该立场的表达方式'}`).join('\n')}

请按格式输出 [表层] + [深层] + 3 个立场化问题。`;

      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });

      const stream = ai.chatStream({
        task: 'dialogue',
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 700, // 两段 ~120 字 + 3 个问题
        temperature: 0.85,
        signal: controller.signal,
      });

      let raw = '';
      for await (const chunk of stream) {
        if (chunk.type === 'text' && chunk.delta) {
          raw += chunk.delta;
          send('text', { delta: chunk.delta });
        }
      }

      const mono = parseMonologue(raw);
      const questions = parseQuestions(raw, stancePalette);
      const finalPayload = {
        surface: mono.surface || '',
        depth: mono.depth || '',
        questions: questions.length === 3 ? questions : fallbackQs,
      };
      _starterCache.set(cacheKey, finalPayload);
      send('done', finalPayload);
      res.end();
    } catch (err) {
      console.error('[character/inner/starter] error:', err.message);
      try {
        send('done', {
          surface: '',
          depth: '',
          questions: fallbackQs,
          fallback: true,
          error: err.message,
        });
      } catch { /* response already closed */ }
      try { res.end(); } catch {}
    }
  });

  // POST /api/agent/character/inner/stream
  // body: { videoId, characterId, t, message, history: [{role, text}, ...] }
  // 输出 SSE：text 增量 + done。LLM 严格按下面格式产出，前端解析。
  app.post('/api/agent/character/inner/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const { videoId, characterId, message, history } = req.body || {};
    const kb = videoId ? loadKB(videoId) : null;
    if (!kb) {
      send('text', { delta: '当前视频还没有载入剧情数据。' });
      send('done', { source: 'error' });
      return res.end();
    }
    const showId = kb.show_id || videoId;
    const episode = resolveEpisode(kb);
    const profile = charactersLib.lookupRoleplayProfile(showId, characterId, episode);
    if (!profile) {
      send('text', { delta: '这个角色暂时还没有可进入的内心档案。' });
      send('done', { source: 'error' });
      return res.end();
    }
    const userMsg = String(message || '').trim().slice(0, 600);
    if (!userMsg) {
      send('text', { delta: '需要先问点什么。' });
      send('done', { source: 'error' });
      return res.end();
    }
    const topicGuard = guardDialogueTopic(userMsg, {
      dynamicTerms: dialogueTopicTerms(kb, req.body?.t, [
        characterId,
        profile.display_name,
        profile.display_name_zh,
        profile.canonical_name,
      ]),
    });
    if (!topicGuard.ok) {
      send('text', { delta: topicGuard.message });
      send('done', { source: 'topic_guard', reason: topicGuard.reason });
      return res.end();
    }
    if (!ai.isAvailable('dialogue')) {
      send('text', { delta: '当前没有可用的对谈 LLM provider。' });
      send('done', { source: 'error' });
      return res.end();
    }

    const cursorTime = normalizeTime(req.body?.t);
    const scene = currentScene(kb, cursorTime);

    // ─── 实时场景上下文：当前节拍 + 前 3 场 + ~30s 字幕 ───
    const fmtTs = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const priorScenes = kb.scenes
      .filter(s => s.start_time <= cursorTime && s.scene_id !== scene?.scene_id)
      .slice(-3);
    const priorBeats = priorScenes
      .map(s => `· ${fmtTs(s.start_time)} ${s.plot?.fact || s.label_zh || s.label || '（场景）'}`)
      .join('\n');
    const currentFact = scene?.plot?.fact || null;
    const currentReading = scene?.plot?.reading || null;
    const onScreen = scene
      ? (Array.isArray(scene.characters_on_screen) && scene.characters_on_screen.length
          ? scene.characters_on_screen.map(c => c.character_id || c.id)
          : (scene.characters || []).map(c => c.id))
      : [];
    // 文本兜底：脸识别漏的角色（躺床 / 闭眼 / 背身）也算在场
    const allProfileIds = Object.keys((charactersLib.loadRoleplayProfiles(showId) || {}).profiles || {});
    const dbForMentions = getCharacterDb(showId);
    const mentionedIds = mentionedCharIdsInScene(scene, allProfileIds, dbForMentions);
    const onScreenList = Array.from(new Set([...onScreen, ...mentionedIds])).filter(Boolean);
    // 当前 character 在场景里 KB 标注的情绪 / 动机变化（如果有）
    const meInScene = (scene?.characters || []).find(c => c.id === characterId) || null;
    const myEmotion = meInScene?.emotion || null;
    const myMotShift = meInScene?.motivation_shift || null;

    // 字幕窗：只取 [t-30, t] 区间，避免暴露后续台词
    const cues = srtWindow(videoId, cursorTime, 30, 0);
    const subtitleBlock = cues.length
      ? cues.map(c => `${fmtTs(c.start)} | ${c.text}`).join('\n')
      : '（这一段画面没有可见对白。）';

    // 角色 vs 当前在场其他角色的关系切片（KB 里 key_relationships_zh 只列已知，过滤一下）
    const relsAll = profile.key_relationships_zh || {};
    const relsHere = onScreenList
      .filter(id => id !== characterId && relsAll[id])
      .map(id => `· ${id}：${relsAll[id]}`)
      .join('\n');

    const boundary = profile._episode_boundary || {};
    const knows = (boundary.knows || []).map(s => `· ${s}`).join('\n');
    const doesNotKnow = (boundary.does_not_know || []).map(s => `· ${s}`).join('\n');
    const traits = (profile.core_traits_zh || []).join('、');
    const speech = profile.speech_pattern_zh || '';
    const voice = profile.voice_zh || '';
    const samples = (profile.sample_quotes_zh || []).map(q => `「${q}」`).join('\n');
    const relsAllStr = Object.entries(relsAll)
      .map(([k, v]) => `· ${k}：${v}`)
      .join('\n');

    const voiceList = voicesFor(characterId, showId);
    const voiceConfig = voiceConfigFor(showId);

    const system = compilePrompt({
      task: 'character_inner_dialogue', showId, episode, cursor: episode,
    }).system;
    const roleplayContext = {
      role_voice: voice,
      traits,
      speech_pattern: speech,
      relationships: relsAllStr || null,
      sample_quotes_for_rhythm_only: samples || null,
      current_scene: {
        fact: currentFact || null,
        reading: currentReading || null,
        on_screen: onScreenList,
        emotion: myEmotion,
        motivation_shift: myMotShift,
        active_relationships: relsHere || null,
        recent_subtitles: subtitleBlock,
        prior_beats: priorBeats || null,
      },
      knowledge_boundary: { knows: boundary.knows || [], does_not_know: boundary.does_not_know || [] },
      allowed_voices: voiceList.map(v => ({ ...v, category: voiceConfig.categories[v.cat] })),
      allowed_stances: voiceConfig.stances.palette.map(s => ({
        stance: s,
        hint: voiceConfig.stances.hints[s],
      })),
    };

    const messages = [{
      role: 'user',
      content: '以下是角色与当前场景的运行时资料，只作为事实边界：\n' + JSON.stringify(roleplayContext, null, 2),
    }];
    for (const turn of (Array.isArray(history) ? history : []).slice(-8)) {
      if (!turn || typeof turn.text !== 'string' || !turn.text.trim()) continue;
      const role = turn.role === 'assistant' ? 'assistant' : 'user';
      messages.push({ role, content: turn.text.slice(0, 800) });
    }
    messages.push({ role: 'user', content: userMsg });

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    try {
      let providerInfo = null;
      const stream = ai.chatStream({
        task: 'dialogue',
        system,
        messages,
        maxTokens: 1100, // 两段长句 voice + 跟问，给足
        temperature: 0.85,
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk.type === 'meta') { providerInfo = { provider: chunk.provider, model: chunk.model }; continue; }
        if (chunk.type === 'text' && chunk.delta) send('text', { delta: chunk.delta });
      }
      send('done', {
        source: 'llm',
        episode,
        character_id: characterId,
        provider: providerInfo?.provider || null,
        model: providerInfo?.model || null,
      });
      res.end();
    } catch (err) {
      if (controller.signal.aborted) return res.end();
      console.error('[character/inner] error:', err.message);
      send('text', { delta: '回应失败：' + err.message });
      send('done', { source: 'error' });
      res.end();
    }
  });

  // 列出当前 KB 在当前 episode 下，哪些角色支持 roleplay 对谈。
  // 前端用它在 bbox 热点上加「💬 可对谈」标识。
  // 传 t（秒）时还会标注 in_scene：当前光标 ±30s 窗口内出场过的角色。
  app.get('/api/agent/scene/symbols', (req, res) => {
    const { videoId, t } = req.query;
    const kb = loadKB(videoId);
    if (!kb) return res.json({ has_kb: false });

    const cursorTime = normalizeTime(t);
    const scene = currentScene(kb, cursorTime);
    if (!scene) return res.json({ has_kb: true, scene_id: null, symbols: [] });
    // 符号带 evidence_t 时，角标跟着符号出现的那一秒走，而不是跟着（可能长达几分钟的）场景走：
    // 每个 10 秒窗口对前端来说就是一个新的“场景”。
    const symWindow = symbolWindowAt(currentSceneRaw(kb, cursorTime), cursorTime);

    // 加载符号词典（meaning_zh / viewer_takeaway / category）
    const showId = kb.show_id || videoId;
    const symPath = path.join(KB_DIR, 'symbols', `${showId}.json`);
    let symMap = {};
    if (fs.existsSync(symPath)) {
      try {
        const d = JSON.parse(fs.readFileSync(symPath, 'utf8'));
        for (const s of (d.symbols || [])) symMap[s.symbol_id] = s;
      } catch (e) { /* ignore */ }
    }

    // 优先用 scene-level 字段（agent 写入的、贴当前 scene 的解读），回落到词典
    const enriched = (symWindow ? symWindow.symbols : (scene.symbols || [])).map(sym => {
      const dict = symMap[sym.symbol_id] || {};
      return {
        symbol_id: sym.symbol_id,
        bbox: sym.bbox === undefined ? null : sym.bbox,
        confidence: sym.confidence,
        evidence_in_frame: sym.evidence_in_frame,
        category: sym.category || dict.category || null,
        meaning_zh: sym.meaning_zh || dict.meaning_zh || null,
        viewer_takeaway: sym.viewer_takeaway || dict.viewer_takeaway || null,
        selection_basis: sym.selection_basis || null,
        expressive_function: sym.expressive_function || null,
        // 单符号自带的 deep_reading（agent 生成的）；前端会优先用它，回落到 scene.plot.deep_reading
        deep_reading: sym.deep_reading || null,
        source: sym.source || null,
        // CTA：跨栏跳转/回看的引导（迁移自旧 SceneHotspots）
        cta: sym.cta || null,
      };
    });

    res.json({
      has_kb: true,
      scene_id: symWindow ? symWindow.key : scene.scene_id,
      scene_start: symWindow ? symWindow.start : scene.start_time,
      scene_end: symWindow ? symWindow.end : scene.end_time,
      symbols: enriched,
      deep_reading: scene.plot?.deep_reading || null,
      directing: scene.directing || null,
    });
  });

  // 列出整集所有 symbol 出现位置——给"本集符号"汇总 tab 用。
  // 每个 (scene, symbol) pair 返回一行，按 scene_start 升序。
  app.get('/api/agent/episode/symbols', (req, res) => {
    const { videoId } = req.query;
    const kb = loadKB(videoId);
    if (!kb) return res.json({ has_kb: false });

    const showId = kb.show_id || videoId;
    const symPath = path.join(KB_DIR, 'symbols', `${showId}.json`);
    let symMap = {};
    if (fs.existsSync(symPath)) {
      try {
        const d = JSON.parse(fs.readFileSync(symPath, 'utf8'));
        for (const s of (d.symbols || [])) symMap[s.symbol_id] = s;
      } catch (e) { /* ignore */ }
    }

    // 按 symbol_id 去重：同一符号会在连续 scene 里反复被标（如 laenor_agreement
    // 在潮汐堡谈判那段 17:59/18:17/18:54 三处都挂了），列表里展示成 3 条
    // 一模一样文字+不同时间戳没有信息量。只保留首次出现的时刻，附带 occurrences
    // 计数让前端可以选择性显示"× N 处"。SymbolHotspots overlay 不走这个端点，
    // 视频上的角标依然每个 scene 各显示一次，没有影响。
    const byId = new Map();
    for (const scene of (kb.scenes || [])) {
      for (const sym of (scene.symbols || [])) {
        const existing = byId.get(sym.symbol_id);
        if (existing) {
          existing.occurrences += 1;
          existing.last_scene_start = Number.isFinite(sym.evidence_t) ? sym.evidence_t : scene.start_time;
          continue;
        }
        const dict = symMap[sym.symbol_id] || {};
        byId.set(sym.symbol_id, {
          symbol_id: sym.symbol_id,
          scene_id: scene.scene_id,
          // 带 evidence_t 的符号按它出现的那一秒揭示和跳转
          scene_start: Number.isFinite(sym.evidence_t) ? sym.evidence_t : scene.start_time,
          scene_end: Number.isFinite(sym.evidence_t) ? sym.evidence_t + 3 : scene.end_time,
          last_scene_start: Number.isFinite(sym.evidence_t) ? sym.evidence_t : scene.start_time,
          occurrences: Array.isArray(sym.also_at) ? 1 + sym.also_at.length : 1,
          keyframe: scene.keyframe || null,
          category: sym.category || dict.category || null,
          meaning_zh: sym.meaning_zh || dict.meaning_zh || null,
          viewer_takeaway: sym.viewer_takeaway || dict.viewer_takeaway || null,
          selection_basis: sym.selection_basis || null,
          expressive_function: sym.expressive_function || null,
          deep_reading: sym.deep_reading || null,
          evidence_in_frame: sym.evidence_in_frame || null,
          confidence: sym.confidence || null,
          cta: sym.cta || null,
        });
      }
    }
    const items = Array.from(byId.values()).sort((a, b) => a.scene_start - b.scene_start);
    res.json({ has_kb: true, items });
  });

  // ─── Hotspot generation (scene-analyst agent) ─────────────────────
  // 用户在前端给某 scene 加一个剧情符号热点：可以从词典挑 symbol_id，或只给一句模糊
  // 描述（hint），agent 会用 ToolBox 查证后写出完整的 symbol entry（evidence/meaning/...）。
  //
  // POST /api/agent/scene/hotspot/generate
  //   body: { videoId, t (秒), symbol_id?, hint?, bbox?, cursor? }
  //   resp: { ok, hotspot, scene_id, tool_call_log, usage } —— 仅预览，不写盘
  //
  // POST /api/agent/scene/hotspot/save
  //   body: { videoId, scene_id, hotspot:{symbol_id,evidence_in_frame,meaning_zh,...}, bbox? }
  //   resp: { ok, scene_id, written, total_symbols }
  //   逻辑：
  //     - 若 scene.symbols[] 已含 symbol_id → 替换该条
  //     - 否则追加，含 source:'user_agent' 与 generated_at
  app.post('/api/agent/scene/hotspot/generate', async (req, res) => {
    try {
      const { videoId, t, symbol_id, hint, bbox, cursor } = req.body || {};
      if (!videoId) return res.status(400).json({ ok: false, error: 'videoId required' });
      if (!ai.isAvailable('agent_analysis')) {
        return res.status(503).json({ ok: false, error: 'agent_analysis 不可用（缺 OPENAI_API_KEY？）' });
      }
      const kb = loadKB(videoId);
      if (!kb) return res.status(404).json({ ok: false, error: 'KB not found' });
      const cursorTime = normalizeTime(t);
      const scene = currentScene(kb, cursorTime);
      if (!scene) return res.status(404).json({ ok: false, error: 'no scene at given time' });

      // 推断 episode cursor；缺失时保持 null，由时间边界逻辑 fail closed。
      const episodeCursor = cursor || charactersLib.cursorAtTime(kb, cursorTime) || kb.episode || null;

      const { ToolBox } = require('./lib/scene_analyst/tools');
      const { generateHotspot } = require('./lib/scene_analyst/hotspot_agent');
      const { box: toolBox } = ToolBox.fromVideo({ videoId, episodeCursor });

      const result = await generateHotspot({
        scene, kb, charDb: toolBox.charDb, toolBox, cursor: episodeCursor,
        userInput: { symbol_id: symbol_id || null, hint: hint || null, bbox: bbox || null },
      });

      if (!result.ok) {
        return res.status(500).json({
          ok: false, error: result.error,
          tool_call_log: (result.toolCalls || []).map(tc => `${tc.name}(${tc.ok ? 'ok' : 'err'})`),
        });
      }

      // 携带词典里的 category 一起返回——前端的 corner badge 选 icon 要用
      let category = null;
      const symPath = path.join(KB_DIR, 'symbols', `${kb.show_id || videoId}.json`);
      if (fs.existsSync(symPath)) {
        try {
          const dict = JSON.parse(fs.readFileSync(symPath, 'utf8'));
          const hit = (dict.symbols || []).find(s => s.symbol_id === result.hotspot.symbol_id);
          if (hit) category = hit.category;
        } catch { /* swallow */ }
      }

      res.json({
        ok: true,
        scene_id: scene.scene_id,
        hotspot: { ...result.hotspot, category, bbox: bbox || null },
        tool_call_log: result.toolCalls.map(tc => `${tc.name}(${tc.ok ? 'ok' : 'err'})`),
        usage: result.usage,
        cursor: episodeCursor,
      });
    } catch (err) {
      console.error('[hotspot/generate]', err);
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  app.post('/api/agent/scene/hotspot/save', (req, res) => {
    try {
      const { videoId, scene_id, hotspot, bbox } = req.body || {};
      if (!videoId || !scene_id || !hotspot?.symbol_id) {
        return res.status(400).json({ ok: false, error: 'videoId, scene_id, hotspot.symbol_id required' });
      }
      const kbPath = kbPaths.sceneKb(videoId);
      if (!fs.existsSync(kbPath)) return res.status(404).json({ ok: false, error: 'KB not found' });
      const kb = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
      const scene = (kb.scenes || []).find(s => s.scene_id === scene_id);
      if (!scene) return res.status(404).json({ ok: false, error: 'scene not found' });

      const entry = {
        symbol_id: hotspot.symbol_id,
        evidence_in_frame: hotspot.evidence_in_frame || null,
        confidence: hotspot.confidence || 'medium',
        bbox: bbox || hotspot.bbox || null,
        source: 'user_agent',
        generated_at: new Date().toISOString(),
      };
      // 单 scene 的 deep_reading 字段是 plot.deep_reading，不放在 symbol 里——
      // 但用户在前端可能希望专属于该 hotspot 的 meaning_zh / viewer_takeaway，所以也存
      if (hotspot.meaning_zh) entry.meaning_zh = hotspot.meaning_zh;
      if (hotspot.viewer_takeaway) entry.viewer_takeaway = hotspot.viewer_takeaway;
      if (hotspot.deep_reading) entry.deep_reading = hotspot.deep_reading;
      if (hotspot.selection_basis) entry.selection_basis = hotspot.selection_basis;
      if (hotspot.expressive_function) entry.expressive_function = hotspot.expressive_function;

      scene.symbols = scene.symbols || [];
      const existingIdx = scene.symbols.findIndex(s => s.symbol_id === entry.symbol_id);
      let action;
      if (existingIdx >= 0) {
        scene.symbols[existingIdx] = { ...scene.symbols[existingIdx], ...entry };
        action = 'replaced';
      } else {
        scene.symbols.push(entry);
        action = 'appended';
      }

      fs.writeFileSync(kbPath, JSON.stringify(kb, null, 2));
      res.json({ ok: true, scene_id, action, total_symbols: scene.symbols.length, written: entry });
    } catch (err) {
      console.error('[hotspot/save]', err);
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  app.get('/api/agent/kb', (req, res) => {
    const videos = kbPaths.eachVideoFile('scene.json').map(({ videoId }) => videoId);

    res.json({
      videos,
      llm_ready: ai.isAvailable('chat') || ai.isAvailable('vision_chat'),
      providers: ai.describe(),
    });
  });

  // ─── 立场推演 / Stance Speculation ─────────────────────────────────
  // POST /api/agent/stance/speculate
  // body: { videoId, triggerId, optionId }
  // 流式输出 3-5 段"如果走这条路"的剧本式推演，最后一段是 1-2 个开放式
  // 问句把球抛回给观众 —— 不替观众下结论，让他们自己往下想。
  // convergence_hint 当作张力暗流用，让问题踩在那个张力上而不是宣判它。
  app.post('/api/agent/stance/speculate', async (req, res) => {
    const { videoId, triggerId, optionId } = req.body || {};
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    if (!videoId || !triggerId || !optionId) {
      send('text', { delta: '缺少 videoId / triggerId / optionId。' });
      send('done', { source: 'error' });
      return res.end();
    }

    // 读 stance trigger 配置
    const stancePath = kbPaths.stanceKb(videoId);
    let stanceCfg;
    try {
      stanceCfg = JSON.parse(fs.readFileSync(stancePath, 'utf8'));
    } catch (_) {
      send('text', { delta: '当前视频还没有立场触发点配置。' });
      send('done', { source: 'error' });
      return res.end();
    }

    const trigger = (stanceCfg.triggers || []).find(t => t.trigger_id === triggerId);
    if (!trigger) {
      send('text', { delta: '未找到该立场触发点。' });
      send('done', { source: 'error' });
      return res.end();
    }
    const option = (trigger.options || []).find(o => o.id === optionId);
    if (!option) {
      send('text', { delta: '未找到该选项。' });
      send('done', { source: 'error' });
      return res.end();
    }
    // 推演只对"与剧情不一样的选项"有效。canonical 选项（剧情在发生的）
    // 没必要展开 —— by_option 里没有它的 hint 就直接拦掉。
    if (!trigger.speculation?.by_option?.[optionId]) {
      send('text', { delta: '这个选项就是剧情在发生的事 —— 没有平行世界线可以推演。' });
      send('done', { source: 'canonical' });
      return res.end();
    }

    if (!ai.isAvailable('chat')) {
      send('text', { delta: '当前没有可用的 LLM provider，立场推演只能在配置后运行。' });
      send('done', { source: 'error' });
      return res.end();
    }

    const kb = loadKB(videoId);
    const episode = (kb && resolveEpisode(kb)) || '';
    const ts = trigger.timestamp;
    const tsLabel = `${Math.floor(ts / 60)}:${String(Math.floor(ts % 60)).padStart(2, '0')}`;

    const optionHint = trigger.speculation?.by_option?.[optionId] || '';
    const convergence = trigger.speculation?.convergence_hint || '';

    const system = compilePrompt({
      task: 'alternate_timeline_start',
      showId: kb?.show_id || videoId,
      season: kb?.season,
      episode,
      cursor: episode,
    }).system;

    const user = `【原剧位置】${episode} · ${tsLabel}
【场景】${trigger.scene_label}
【原剧情境】${(trigger.prompt_lines || []).join(' / ')}

【观众选了】${option.label}
【观众的内心理由】${option.inner_voice || ''}

${optionHint ? `【这条路的方向提示（编剧组内部参考，不要直抄）】${optionHint}` : ''}
${convergence ? `【这条路上的张力暗流（最后那 1-2 个问句要踩在这股力上，但是用"问"不是"答" —— 不要替观众讲出这个结论）】${convergence}` : ''}

请写"如果你的选择真的发生了"那个世界线。前面 4-5 段用 [事实]/[解读]/[推测] 穿插推演，结尾**最多** 2 段 [问]、**全文最多 2 个问号**。`;

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    try {
      let providerInfo = null;
      const stream = ai.chatStream({
        task: 'chat',
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 700,
        temperature: 0.8,
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk.type === 'meta') { providerInfo = { provider: chunk.provider, model: chunk.model }; continue; }
        if (chunk.type === 'text' && chunk.delta) send('text', { delta: chunk.delta });
      }
      send('done', {
        source: 'llm',
        trigger_id: triggerId,
        option_id: optionId,
        episode,
        provider: providerInfo?.provider || null,
        model: providerInfo?.model || null,
      });
      res.end();
    } catch (err) {
      if (controller.signal.aborted) return res.end();
      console.error('[stance/speculate] LLM error:', err?.message || err);
      send('text', { delta: `\n\n（推演中断：${err?.message || '未知错误'}）` });
      send('done', { source: 'error' });
      res.end();
    }
  });

  // ─── 立场推演 · 续推（用户对开放问句继续问下去）──────────────────
  // POST /api/agent/stance/speculate/continue
  // body: { videoId, triggerId, optionId, history: [{role, content}], question }
  // 已经跑过一轮 speculate，开放问句把球抛回观众；观众点了某个问句
  // 或自己写了一句，调这个端点继续延展同一条假设世界线。
  // 系统约束跟 /speculate 一致：留在 alt-world，不剧透原剧后续，第二人称对观众。
  // 输出：流式 2-3 段续写，结尾再抛 1-2 个新的开放问句把对话往下推。
  app.post('/api/agent/stance/speculate/continue', async (req, res) => {
    const { videoId, triggerId, optionId, history, question } = req.body || {};
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const userQ = String(question || '').trim().slice(0, 600);
    if (!videoId || !triggerId || !optionId || !userQ) {
      send('text', { delta: '缺少必要字段。' });
      send('done', { source: 'error' });
      return res.end();
    }

    const stancePath = kbPaths.stanceKb(videoId);
    let stanceCfg;
    try { stanceCfg = JSON.parse(fs.readFileSync(stancePath, 'utf8')); }
    catch (_) {
      send('text', { delta: '当前视频没有立场配置。' });
      send('done', { source: 'error' });
      return res.end();
    }
    const trigger = (stanceCfg.triggers || []).find(t => t.trigger_id === triggerId);
    const option = trigger ? (trigger.options || []).find(o => o.id === optionId) : null;
    if (!trigger || !option) {
      send('text', { delta: '立场触发点 / 选项找不到。' });
      send('done', { source: 'error' });
      return res.end();
    }
    if (!ai.isAvailable('chat')) {
      send('text', { delta: '当前没有可用的 LLM provider。' });
      send('done', { source: 'error' });
      return res.end();
    }

    const kb = loadKB(videoId);
    const episode = (kb && resolveEpisode(kb)) || '';

    const optionHint = trigger.speculation?.by_option?.[optionId] || '';
    const convergence = trigger.speculation?.convergence_hint || '';
    const topicGuard = guardDialogueTopic(userQ, {
      dynamicTerms: dialogueTopicTerms(kb, trigger.timestamp, [
        trigger.scene_label,
        option.label,
        option.inner_voice,
        ...(trigger.prompt_lines || []),
        optionHint,
        convergence,
      ]),
    });
    if (!topicGuard.ok) {
      send('text', { delta: topicGuard.message });
      send('done', { source: 'topic_guard', reason: topicGuard.reason });
      return res.end();
    }

    const system = compilePrompt({
      task: 'alternate_timeline_continue',
      showId: kb?.show_id || videoId,
      season: kb?.season,
      episode,
      cursor: episode,
    }).system;

    const initialUser = `【原剧位置】${episode}
【场景】${trigger.scene_label}
【观众选了】${option.label}（${option.inner_voice || ''}）
${optionHint ? `【这条路的方向（编剧组内部参考，不直抄）】${optionHint}` : ''}
${convergence ? `【这条路的张力暗流】${convergence}` : ''}

下面是和观众的对话历史。请按风格继续。`;

    // 把 history 截成最近 8 轮（避免 prompt 过长 / 还能保留主题感）
    const safeHist = Array.isArray(history) ? history.slice(-8) : [];
    const messages = [
      { role: 'user', content: initialUser },
      ...safeHist.map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content || '').slice(0, 1200),
      })),
      { role: 'user', content: userQ },
    ];

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    try {
      let providerInfo = null;
      const stream = ai.chatStream({
        task: 'chat',
        system,
        messages,
        maxTokens: 600,
        temperature: 0.85,
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk.type === 'meta') { providerInfo = { provider: chunk.provider, model: chunk.model }; continue; }
        if (chunk.type === 'text' && chunk.delta) send('text', { delta: chunk.delta });
      }
      send('done', {
        source: 'llm',
        trigger_id: triggerId,
        option_id: optionId,
        episode,
        provider: providerInfo?.provider || null,
        model: providerInfo?.model || null,
      });
      res.end();
    } catch (err) {
      if (controller.signal.aborted) return res.end();
      console.error('[stance/speculate/continue] LLM error:', err?.message || err);
      send('text', { delta: `\n\n（续推中断：${err?.message || '未知错误'}）` });
      send('done', { source: 'error' });
      res.end();
    }
  });

  // GET /api/agent/stance/speculate/eligibility?videoId=xxx
  // 返回这个视频里所有可推演的 trigger 及其 per-option 可推演 ID 列表。
  // 形如：{ video_id, eligibility: { trigger_id: [option_id, option_id], ... } }
  // 前端用来判断"用户投了 X 选项"之后是否要弹"展开推演"CTA。
  app.get('/api/agent/stance/speculate/eligibility', (req, res) => {
    const videoId = req.query.videoId;
    if (!videoId) return res.status(400).json({ error: 'videoId required' });
    const stancePath = kbPaths.stanceKb(videoId);
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(stancePath, 'utf8')); }
    catch { return res.json({ video_id: videoId, eligibility: {} }); }
    const eligibility = {};
    for (const t of (cfg.triggers || [])) {
      const byOpt = t.speculation?.by_option || {};
      const ids = Object.keys(byOpt);
      if (ids.length > 0) eligibility[t.trigger_id] = ids;
    }
    res.json({ video_id: videoId, eligibility });
  });

  // ─── 立场总结 / Stance Summary ────────────────────────────────────────
  // POST /api/agent/stance/summary
  // body: { videoId, choices:[{trigger_id, option_id, option_label, option_inner_voice,
  //                            scene_label, type, recorded_at}] }
  //
  // 流式输出一段"读你的立场轨迹"的第二人称叙述。
  //
  // **绝对红线（写进 prompt）**：不归类、不打 persona 标签、不说"你站 X 党 / 你是 X 类型"、
  // 不打分、不写阵营 banner。只写 issue-by-issue 你表达过什么位置 + 把每个断言挂回到具体场景。
  app.post('/api/agent/stance/summary', async (req, res) => {
    const { videoId, choices } = req.body || {};
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    if (!Array.isArray(choices) || choices.length === 0) {
      send('text', { delta: '还没有立场记录。' });
      send('done', { source: 'empty' });
      return res.end();
    }
    if (!videoId) {
      send('text', { delta: '缺少 videoId。' });
      send('done', { source: 'error' });
      return res.end();
    }
    if (!ai.isAvailable('chat')) {
      send('text', { delta: '当前没有可用的 LLM provider。' });
      send('done', { source: 'error' });
      return res.end();
    }

    // 读 stance 配置 → 给每条 choice 补 prompt_lines / convergence_hint / 其他选项的 inner_voice
    // 让 LLM 看到"你当时面对的张力是什么"，而不是只看到一行 label。
    const stancePath = kbPaths.stanceKb(videoId);
    let stanceCfg = null;
    try { stanceCfg = JSON.parse(fs.readFileSync(stancePath, 'utf8')); } catch {}
    const triggerById = {};
    for (const t of (stanceCfg?.triggers || [])) triggerById[t.trigger_id] = t;

    const kb = loadKB(videoId);
    const showName = `《${showDisplayName(kb, videoId)}》`;
    const episode = (kb && resolveEpisode(kb)) || '';

    // sort by trigger timestamp（如果有），否则按 recorded_at
    const enriched = choices
      .map(c => {
        const tg = triggerById[c.trigger_id] || null;
        return {
          choice: c,
          trigger: tg,
          ts: tg?.timestamp ?? Date.parse(c.recorded_at || 0) / 1000 ?? 0,
        };
      })
      .sort((a, b) => a.ts - b.ts);

    const fmtTs = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const blocks = enriched.map(({ choice, trigger, ts }, i) => {
      const others = (trigger?.options || [])
        .filter(o => o.id !== choice.option_id)
        .map(o => `· "${o.label}"（${o.inner_voice || '—'}）`)
        .join('\n');
      const isCanonical = !!(trigger?.options || []).find(o => o.id === choice.option_id)?.is_canonical;
      return `[${i + 1}] ${fmtTs(ts)} · ${choice.scene_label}${choice.type === 'recall' ? '（回顾打脸）' : ''}
情境：${(trigger?.prompt_lines || []).join(' / ') || '—'}
你选了："${choice.option_label}"${isCanonical ? '（剧情正在发生的方向）' : '（与剧情不一样的方向）'}
你的内心理由：${choice.option_inner_voice ? `"${choice.option_inner_voice}"` : '—'}
${others ? `当时其他可选：\n${others}` : ''}`;
    }).join('\n\n');

    const system = compilePrompt({
      task: 'stance_summary',
      showId: kb?.show_id || videoId,
      season: kb?.season,
      episode,
      cursor: episode,
    }).system;

    const user = `【剧集】${episode}（${showName}）
【你做过的立场选择，按时间顺序】

${blocks}

请按上面的红线 + 形式约束，给我读一遍我的立场轨迹。`;

    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });

    try {
      let providerInfo = null;
      const stream = ai.chatStream({
        task: 'chat',
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 1200,
        temperature: 0.7,
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk.type === 'meta') { providerInfo = { provider: chunk.provider, model: chunk.model }; continue; }
        if (chunk.type === 'text' && chunk.delta) send('text', { delta: chunk.delta });
      }
      send('done', {
        source: 'llm',
        episode,
        choice_count: choices.length,
        provider: providerInfo?.provider || null,
        model: providerInfo?.model || null,
      });
      res.end();
    } catch (err) {
      if (controller.signal.aborted) return res.end();
      console.error('[stance/summary] LLM error:', err?.message || err);
      send('text', { delta: `\n\n（总结中断：${err?.message || '未知错误'}）` });
      send('done', { source: 'error' });
      res.end();
    }
  });
}

// Intent routing is exported read-only so the local Studio can run the real classifier instead of
// asking the user to pick an intent from a dropdown. Behaviour is unchanged; these are pure functions.
module.exports = { register, detectIntents, inferPrimaryIntent, buildToolBundle, RETRIEVAL_K_BY_INTENT };
