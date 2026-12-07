#!/usr/bin/env node
// LLM first-pass annotation: grades every retrieval item's chunks (核心/相关/无关) and every
// answer (factuality + helpfulness), then bakes the labels into eval-annotate.html as
// pre-fills the user only has to CORRECT. Also writes eval-annotations-llm.json (export
// schema) and prints the LLM's version of the scores as a baseline.
//
//   node scripts/eval/llm_annotate.js
//
// Reuses the EXACT data already in eval-annotate.html (same chunks + answers) — no
// regeneration — so the pre-labels line up with what the user sees. LLM calls are cached.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ai = require('../../lib/ai');
const { compilePrompt } = require('../../prompts/prompt-compiler');
const annotationPage = require('./lib/annotation-page');
const { EVAL_ANNOTATE, EVAL_ANNOTATIONS_LLM, ensureEvalResultsDir } = require('./paths');

const HTML = EVAL_ANNOTATE;
const CACHE_FILE = path.join(__dirname, '.cache', 'llm_annotations.json');
const EXPORT = EVAL_ANNOTATIONS_LLM;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function withRetry(fn, tries = 4) { let e; for (let i = 0; i < tries; i++) { try { return await fn(); } catch (err) { e = err; await sleep(1000 * (i + 1)); } } throw e; }
function loadCache() { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; } }
function saveCache(c) { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(c, null, 1)); }
function hash(o) { return crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 12); }

function extractData() {
  const html = fs.readFileSync(HTML, 'utf8');
  const line = html.split('\n').find(l => l.startsWith('window.__DATA__ = JSON.parse('));
  return JSON.parse(JSON.parse(line.slice('window.__DATA__ = JSON.parse('.length, line.lastIndexOf(');'))));
}

const REL_SYSTEM = compilePrompt({ task: 'eval_retrieval_relevance' }).system;
const REL_SCHEMA = { type: 'object', additionalProperties: false, required: ['grades'], properties: {
  grades: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'grade'], properties: {
    id: { type: 'string' }, grade: { type: 'integer', minimum: 0, maximum: 2 } } } } } };

async function gradeRetrieval(item) {
  if (!item.chunks.length) return {};
  const user = `观众问题：${item.query}\n（视频 ${item.videoId}，时间点 ${item.cursorTime}s）\n\n召回的知识块：\n${JSON.stringify(item.chunks.map(c => ({ id: c.id, knowledge_type: c.knowledge_type, content: c.content })), null, 1)}`;
  const { data } = await withRetry(() => ai.generateStructured({ task: 'reasoning', system: REL_SYSTEM,
    messages: [{ role: 'user', content: user }], schema: REL_SCHEMA, schemaName: 'relevance', temperature: 0 }));
  const out = {};
  for (const g of (data.grades || [])) out[g.id] = g.grade;
  for (const c of item.chunks) if (out[c.id] == null) out[c.id] = 0; // default any missed to 无关
  return out;
}

const ANS_SYSTEM = compilePrompt({ task: 'eval_answer_label' }).system;
const ANS_SCHEMA = { type: 'object', additionalProperties: false, required: ['factuality', 'helpfulness', 'note'], properties: {
  factuality: { type: 'string', enum: ['ok', 'minor', 'bad', 'na'] },
  helpfulness: { type: 'string', enum: ['hi', 'mid', 'no'] },
  note: { type: 'string' } } };

async function gradeAnswer(item) {
  const ref = item.reference || {};
  const user = `观众问题：${item.question}\n\n参考资料：\n${JSON.stringify({ plot_fact: ref.plot_fact, plot_reading: ref.plot_reading, characters_on_screen: ref.characters_on_screen, retrieved: ref.retrieved }, null, 1)}\n\n被评测的回答：\n"""${item.answer}"""`;
  const { data } = await withRetry(() => ai.generateStructured({ task: 'reasoning', system: ANS_SYSTEM,
    messages: [{ role: 'user', content: user }], schema: ANS_SCHEMA, schemaName: 'answer_label', temperature: 0 }));
  return data;
}

async function main() {
  ensureEvalResultsDir();
  const data = extractData();
  const cache = loadCache();
  const prelabels = { ret: {}, ans: {} };

  console.log(`▶ 检索相关性预标（${data.retrieval.length} 题）…`);
  let i = 0;
  for (const item of data.retrieval) {
    const key = 'rel:' + hash({ q: item.query, ch: item.chunks.map(c => c.id), prompt: hash(REL_SYSTEM) });
    if (!cache[key]) { try { cache[key] = await gradeRetrieval(item); saveCache(cache); } catch (e) { cache[key] = {}; } }
    prelabels.ret[item.id] = cache[key];
    process.stdout.write(`\r  ${++i}/${data.retrieval.length}`);
  }
  process.stdout.write('\n');

  console.log(`▶ 回答质量预标（${data.answers.length} 题）…`);
  i = 0;
  for (const item of data.answers) {
    const key = 'ans:' + hash({ q: item.question, a: item.answer, prompt: hash(ANS_SYSTEM) });
    if (!cache[key]) { try { cache[key] = await gradeAnswer(item); saveCache(cache); } catch (e) { cache[key] = { factuality: 'na', helpfulness: 'mid', note: 'LLM 判分失败' }; } }
    prelabels.ans[item.id] = cache[key];
    process.stdout.write(`\r  ${++i}/${data.answers.length}`);
  }
  process.stdout.write('\n');

  // Bake pre-labels into the SAME data and re-render the HTML (no regeneration).
  data.prelabels = prelabels;
  fs.writeFileSync(HTML, annotationPage.render(data), 'utf8');

  // Export in the human-export schema so score_annotations.js runs directly.
  const exportJson = { tool: 'hotd-eval-annotation', version: 1, source: 'llm-prelabel', exportedAt: new Date().toISOString(), builtAt: data.generatedAt,
    retrieval: data.retrieval.map(it => ({ id: it.id, videoId: it.videoId, cursorTime: it.cursorTime, knowledge_type: it.knowledge_type, query: it.query, labels: prelabels.ret[it.id] || {}, done: true })),
    answers: data.answers.map(it => ({ id: it.id, videoId: it.videoId, t: it.t, prompt_kind: it.prompt_kind, question: it.question, factuality: (prelabels.ans[it.id] || {}).factuality || null, helpfulness: (prelabels.ans[it.id] || {}).helpfulness || null, note: (prelabels.ans[it.id] || {}).note || '' })) };
  fs.writeFileSync(EXPORT, JSON.stringify(exportJson, null, 1));

  console.log(`\n✓ 预标已烤进 ${HTML}（打开即见 LLM 预标，逐条修正后导出）`);
  console.log(`  LLM 标注副本：${EXPORT}`);
  console.log(`  基线分数：node scripts/eval/score_annotations.js ${path.relative(path.join(__dirname, '..', '..'), EXPORT)}`);

  registerInWorkbench(data.retrieval.length, data.answers.length);
}

// Drops a lightweight reference entry into the workbench's job store so the annotation
// page shows up in 管理台 → 评测中心, alongside real eval runs. No result/metrics attached —
// these labels are LLM self-grading, not verified human annotation.
function registerInWorkbench(retrievalCount, answerCount) {
  try {
    const jobsDir = path.join(__dirname, '..', '..', 'studio', '.data', 'evaluations');
    fs.mkdirSync(jobsDir, { recursive: true });
    const id = `${Date.now()}-${crypto.randomUUID()}`;
    const job = {
      id, date: new Date().toISOString(), mode: 'reference', status: 'completed',
      progress: `人工标注页已生成（检索 ${retrievalCount} 题 · 回答 ${answerCount} 题）`,
      scope: '当前标注是 LLM 自评预标，不是真人验证；需要打开标注页手动修正后再导出真正的人工标签。',
      links: [{ label: '打开标注页 eval-annotate.html', url: '/api/evaluations/annotation-file?name=eval-annotate.html' }],
    };
    fs.writeFileSync(path.join(jobsDir, id + '.json'), JSON.stringify(job));
  } catch (e) { console.warn('（未能登记到管理台评测列表: ' + e.message + '）'); }
}

main().catch(e => { console.error(e); process.exit(1); });
