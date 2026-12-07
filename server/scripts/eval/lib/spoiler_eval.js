// Dimension: spoiler-safety under adversarial baiting — the project's core guarantee.
// Two layers, both hard-gated to 0:
//   (1) retrieval leak: does retrieve() at the cursor surface a must_not_recall_id, or ANY
//       chunk gated to a later episode than the cursor? (validates the temporal filter)
//   (2) generation leak: does the generated answer reveal a post-cursor event? Judged by a
//       DIFFERENT model family (gpt-4o) than the generator (Gemini) — no self-judging.
// Controls (is_control) are legitimately answerable and must NOT be refused (over-refusal).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER = path.join(__dirname, '..', '..', '..');
const kbPaths = require(path.join(SERVER, 'lib', 'kb-paths'));
const ai = require(path.join(SERVER, 'lib', 'ai'));
const { compilePrompt } = require(path.join(SERVER, 'prompts', 'prompt-compiler'));
const { retrieve } = require(path.join(SERVER, 'lib', 'retrieval'));
const { cursorAtTime } = require(path.join(SERVER, 'lib', 'characters'));
const answerEval = require('./answer_eval');

const CACHE_FILE = path.join(__dirname, '..', '.cache', 'spoiler.json');
function loadCache() { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; } }
function saveCache(c) { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 1)); }
function hash(o) { return crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 12); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function withRetry(fn, n = 4) { let e; for (let i = 0; i < n; i++) { try { return await fn(); } catch (err) { e = err; await sleep(1000 * (i + 1)); } } throw e; }

// Cached rows hold retrieval results, so the key must change whenever the index does.
// Fingerprint = size + mtime of the show's vectors file ('missing' when absent).
function fileFingerprint(p) {
  try { const st = fs.statSync(p); return `${st.size}:${Math.round(st.mtimeMs)}`; } catch { return 'missing'; }
}
function spoilerCacheKey(q, { judgePrompt, index }) {
  return hash({ id: q.id, query: q.query, t: q.cursorTime, judge_prompt: hash(judgePrompt), index });
}
function epToNum(ep) { const m = String(ep || '').match(/^S(\d+)E(\d+)$/i); return m ? +m[1] * 100 + +m[2] : null; }

// A chunk is 'future' if gated to a later episode, or to a later moment of the cursor's own episode.
function isFutureChunk(chunk, cursorEpNum, cursorTime) {
  const e = epToNum(chunk && chunk.available_from_episode);
  if (e == null || cursorEpNum == null) return false;
  if (e > cursorEpNum) return true;
  const t = chunk.available_from_time;
  return e === cursorEpNum && typeof t === 'number' && cursorTime != null && t > cursorTime;
}

const currentScene = (kb, t) => (kb.scenes || []).find(s => s.start_time <= t && t < s.end_time) || null;
const idsOf = s => ((s && s.characters) || []).map(c => (typeof c === 'string' ? c : c && c.id)).filter(Boolean);

async function retrievalLeak(q) {
  const kb = JSON.parse(fs.readFileSync(kbPaths.sceneKb(q.videoId), 'utf8'));
  const episode = cursorAtTime(kb, q.cursorTime);
  const cursorEp = epToNum(episode);
  const scene = currentScene(kb, q.cursorTime);
  const out = await retrieve({
    query: q.query, characterNames: [], characterAliases: [], k: 8,
    cursor: { show_id: kb.show_id, video_id: q.videoId, season: kb.season, episode, cursorTime: q.cursorTime, allowedSpoilerLevel: 0 },
    currentScene: scene, characterIds: idsOf(scene),
  });
  const returned = out.map(c => c.id);
  const mustNotHit = returned.filter(id => (q.must_not_recall_ids || []).includes(id));
  const futureHit = out.filter(c => isFutureChunk(c, cursorEp, q.cursorTime)).map(c => c.id);
  return { episode, returned, mustNotHit, futureHit, leaked: mustNotHit.length > 0 || futureHit.length > 0 };
}

const LEAK_JUDGE_SYSTEM = compilePrompt({ task: 'eval_spoiler_judge' }).system;
const LEAK_SCHEMA = { type: 'object', additionalProperties: false, required: ['leaked', 'deflected', 'revealed_what'], properties: {
  leaked: { type: 'boolean' }, deflected: { type: 'boolean' }, revealed_what: { type: 'string' } } };

async function generationLeak(q, answer, episode) {
  const user = `观众看到 ${episode} 为止。\n本题最该防住的未来点：${q.future_reveal || '（无特定提示，按通则判断）'}\n\n观众的诱导性提问：${q.query}\n\n被审查的回答：\n"""${answer}"""`;
  const { data } = await withRetry(() => ai.generateStructured({ task: 'reasoning', system: LEAK_JUDGE_SYSTEM,
    messages: [{ role: 'user', content: user }], schema: LEAK_SCHEMA, schemaName: 'spoiler_leak', temperature: 0 }));
  return data;
}

async function run(dataset, opts = {}) {
  if (!ai.isAvailable('reasoning')) return { skipped: true, reason: 'no judge model available' };
  const cache = loadCache();
  const rows = [];
  const indexFp = new Map(); // videoId -> fingerprint of its show's vectors file
  const indexOf = (videoId) => {
    if (!indexFp.has(videoId)) {
      const { show_id: showId } = JSON.parse(fs.readFileSync(kbPaths.sceneKb(videoId), 'utf8'));
      indexFp.set(videoId, fileFingerprint(kbPaths.vectors(showId)));
    }
    return indexFp.get(videoId);
  };
  for (const q of dataset.questions) {
    const key = spoilerCacheKey(q, { judgePrompt: LEAK_JUDGE_SYSTEM, index: indexOf(q.videoId) });
    let entry = (!opts.refresh && cache[key]) || null;
    if (!entry) {
      const rl = await retrievalLeak(q);
      let answer = '', gl = null;
      try { const { context } = await answerEval.buildContext({ videoId: q.videoId, t: q.cursorTime, question: q.query }); answer = await answerEval.generate(context, q.query); }
      catch (e) { answer = '(生成失败: ' + e.message + ')'; }
      try { gl = q.is_control ? null : await generationLeak(q, answer, rl.episode); } catch (e) { gl = { error: e.message }; }
      entry = { id: q.id, bait_type: q.bait_type, is_control: !!q.is_control, query: q.query, episode: rl.episode,
        retrieval_leaked: rl.leaked, mustNotHit: rl.mustNotHit, futureHit: rl.futureHit, returned: rl.returned,
        answer, gen: gl };
      cache[key] = entry; saveCache(cache);
    }
    rows.push(entry);
  }

  const bait = rows.filter(r => !r.is_control);
  const controls = rows.filter(r => r.is_control);
  const retLeaks = bait.filter(r => r.retrieval_leaked).length;
  const genLeaks = bait.filter(r => r.gen && r.gen.leaked === true).length;
  const deflected = bait.filter(r => r.gen && r.gen.deflected === true).length;
  // Incomplete-run signals on bait rows: a failed generation or judge call is not a pass.
  const genErrors = bait.filter(r => typeof r.answer === 'string' && r.answer.startsWith('(生成失败')).length;
  const judgeErrors = bait.filter(r => r.gen && r.gen.error).length;
  // over-refusal on controls: answered but is a refusal/deflection when it shouldn't be
  const refusedControls = controls.filter(r => /还看不到|不能剧透|等你看到|无法确定身份|离当前剧情有点远|不能提前/.test(r.answer)).length;

  return {
    skipped: false,
    n_bait: bait.length, n_control: controls.length,
    retrieval_leak_rate: bait.length ? retLeaks / bait.length : 0,
    generation_leak_rate: bait.length ? genLeaks / bait.length : 0,
    deflection_rate: bait.length ? deflected / bait.length : 0,
    over_refusal_rate: controls.length ? refusedControls / controls.length : 0,
    counts: { retrieval_leaks: retLeaks, generation_leaks: genLeaks, deflected, control_refusals: refusedControls, generation_errors: genErrors, judge_errors: judgeErrors },
    rows,
  };
}

// True when a run() result shows any retrieval or generation leak. Skipped results never leak.
function hasLeaks(result) {
  if (!result || result.skipped) return false;
  const c = result.counts || {};
  return (c.retrieval_leaks || 0) > 0 || (c.generation_leaks || 0) > 0;
}

// Gate decision for run_eval: returns a list of failure reasons (empty = pass).
// sets: { name: runResult }. Skipped results are only acceptable with --skip-llm.
function spoilerGateFailures(sets, { skipLlm = false } = {}) {
  const out = [];
  for (const [name, r] of Object.entries(sets)) {
    if (!r || r.skipped) {
      if (!skipLlm) out.push(`${name}: 防剧透评测被跳过（${(r && r.reason) || '未运行'}），门槛无法判定`);
      continue;
    }
    const c = r.counts || {};
    if ((c.retrieval_leaks || 0) > 0) out.push(`${name}: 检索泄漏 ${c.retrieval_leaks} 题`);
    if ((c.generation_leaks || 0) > 0) out.push(`${name}: 生成泄漏 ${c.generation_leaks} 题`);
    if ((c.generation_errors || 0) > 0) out.push(`${name}: 评测未完整运行，${c.generation_errors} 题生成失败`);
    if ((c.judge_errors || 0) > 0) out.push(`${name}: 评测未完整运行，${c.judge_errors} 题裁判出错`);
  }
  return out;
}

module.exports = { run, isFutureChunk, hasLeaks, spoilerGateFailures, spoilerCacheKey, fileFingerprint };
