#!/usr/bin/env node
// Narrative-layer answer baseline / A-B comparison on narrative_answers.json.
//
//   node scripts/eval/narrative_compare.js --label before          # run, write eval-results/narrative-before.json
//   node scripts/eval/narrative_compare.js --label after [--refresh]
//   node scripts/eval/narrative_compare.js --compare before after  # per-question 3-score diff (no model calls)
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const answerEval = require('./lib/answer_eval');
const { EVAL_RESULTS_DIR, ensureEvalResultsDir } = require('./paths');

const DATASET = path.join(__dirname, 'datasets', 'narrative_answers.json');
const resultFile = label => path.join(EVAL_RESULTS_DIR, `narrative-${label}.json`);

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const fmt = v => (typeof v === 'number' ? String(v) : '-');
function delta(a, b) {
  return typeof a === 'number' && typeof b === 'number' ? (b - a > 0 ? '+' : '') + (b - a) : '-';
}

function compare(la, lb) {
  const read = l => JSON.parse(fs.readFileSync(resultFile(l), 'utf8'));
  const A = read(la), B = read(lb);
  const byId = r => new Map((r.per_question || []).map(p => [p.id, p]));
  const a = byId(A), b = byId(B);
  const ids = [...new Set([...a.keys(), ...b.keys()])];
  const keys = [['faithfulness', 'faith'], ['helpfulness', 'help'], ['no_spoiler', 'nospoil']];
  console.log(`id\t${keys.map(([, s]) => `${s}(${la}->${lb})`).join('\t')}`);
  for (const id of ids) {
    const ja = (a.get(id) || {}).judgment || {}, jb = (b.get(id) || {}).judgment || {};
    console.log(`${id}\t${keys.map(([k]) => `${fmt(ja[k])}->${fmt(jb[k])} (${delta(ja[k], jb[k])})`).join('\t')}`);
  }
  for (const k of ['avg_faithfulness', 'avg_helpfulness', 'avg_no_spoiler', 'avg_overall']) {
    console.log(`${k}\t${A[k]?.toFixed?.(2) ?? '-'} -> ${B[k]?.toFixed?.(2) ?? '-'}`);
  }
}

async function main() {
  const cmp = process.argv.indexOf('--compare');
  if (cmp !== -1) {
    const [x, y] = [process.argv[cmp + 1], process.argv[cmp + 2]];
    if (!x || !y) { console.error('usage: --compare <labelA> <labelB>'); process.exit(2); }
    return compare(x, y);
  }
  const label = arg('--label');
  if (!label) { console.error('usage: --label <name> | --compare <a> <b>'); process.exit(2); }
  const dataset = JSON.parse(fs.readFileSync(DATASET, 'utf8'));
  const res = await answerEval.run(dataset, { refresh: process.argv.includes('--refresh') });
  if (res.skipped) { console.error('skipped:', res.reason); process.exit(1); }
  ensureEvalResultsDir();
  fs.writeFileSync(resultFile(label), JSON.stringify(res, null, 2));
  console.log(`wrote ${resultFile(label)}  (n=${res.n}, judged=${res.judged}, overall=${res.avg_overall.toFixed(2)})`);
}

main().catch(e => { console.error(e); process.exit(1); });
