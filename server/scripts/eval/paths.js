const fs = require('fs');
const path = require('path');

const SERVER_DIR = path.join(__dirname, '..', '..');
const EVAL_RESULTS_DIR = path.join(SERVER_DIR, 'eval-results');

function ensureEvalResultsDir() {
  fs.mkdirSync(EVAL_RESULTS_DIR, { recursive: true });
  return EVAL_RESULTS_DIR;
}

module.exports = {
  EVAL_RESULTS_DIR,
  EVAL_REPORT: path.join(EVAL_RESULTS_DIR, 'eval-report.html'),
  EVAL_ANNOTATE: path.join(EVAL_RESULTS_DIR, 'eval-annotate.html'),
  EVAL_ANNOTATIONS_LLM: path.join(EVAL_RESULTS_DIR, 'eval-annotations-llm.json'),
  ensureEvalResultsDir,
};
