// Shared production/Studio evidence loop. Defaults preserve the existing loop.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { traceCall, currentTraceId } = require('./trace');
const DATA = path.join(__dirname, '..', 'studio', '.data');
const DEFAULT_POLICY = Object.freeze({ maxRounds: 3, retryRatio: 0.5, kOverride: null, recordTraces: true });
function validatePolicy(value) {
  if (!value || !Number.isInteger(value.maxRounds) || value.maxRounds < 1 || value.maxRounds > 3) throw new Error('循环轮数须为 1–3');
  if (!Number.isFinite(value.retryRatio) || value.retryRatio < 0.1 || value.retryRatio > 1) throw new Error('补检索比例须为 0.1–1');
  if (value.kOverride !== null && (!Number.isInteger(value.kOverride) || value.kOverride < 1 || value.kOverride > 20)) throw new Error('首轮 Top K 须为 1–20，或留空沿用意图策略');
  if (typeof value.recordTraces !== 'boolean') throw new Error('记录开关无效');
  return { maxRounds: value.maxRounds, retryRatio: value.retryRatio, kOverride: value.kOverride, recordTraces: value.recordTraces };
}
function readPolicy(dataDir = DATA) {
  try { return validatePolicy(JSON.parse(fs.readFileSync(path.join(dataDir, 'loop-policy.json'), 'utf8'))); }
  catch { return { ...DEFAULT_POLICY }; }
}
function recordTrace(trace, dataDir = DATA) {
  try {
    const dir = path.join(dataDir, 'loop-traces'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${trace.id}.json`);
    const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(trace)); fs.renameSync(tmp, file);
    const files = fs.readdirSync(dir).filter(name => /^\d+-[\w-]+\.json$/.test(name)).sort();
    for (const name of files.slice(0, Math.max(0, files.length - 100))) fs.unlinkSync(path.join(dir, name));
  } catch (error) { console.warn('[agent-loop] trace unavailable:', error.code || 'write error'); }
}
async function runEvidenceLoop({ question, intent, baseParams, baseK, initialEvidence = [], initialSeenIds = new Set(), retrieve, shouldGate, assess, onThinking = () => {}, policy = readPolicy(), source = 'player', sessionId = null, persist = recordTrace }) {
  policy = validatePolicy(policy);
  const trace = { id: crypto.randomUUID(), traceId: currentTraceId(), date: new Date().toISOString(), source, sessionId, question, intent, cursor: baseParams.cursor, policy, rounds: [], status: 'running' };
  const evidence = [...initialEvidence], seen = new Set(initialSeenIds);
  let verified = !shouldGate(intent, 0), supplementaryQuery = null, round = 0, exitReason = 'max_rounds';
  try {
    while (round < policy.maxRounds) {
      round++;
      const query = supplementaryQuery || question || '';
      const firstK = policy.kOverride ?? baseK;
      const k = round === 1 ? firstK : Math.ceil(firstK * policy.retryRatio);
      const entry = { round, input: { query, k, excludeIds: [...seen], evidenceCount: evidence.length }, stages: [] };
      trace.rounds.push(entry);
      const action = await traceCall('STEP', `Evidence Loop / round ${round}`, entry.input, async () => {
      const start = Date.now();
      const added = await retrieve({ ...baseParams, query, k, excludeIds: seen });
      const fresh = [];
      for (const item of added) if (!seen.has(item.id)) { evidence.push(item); seen.add(item.id); fresh.push(item); }
      entry.stages.push({ node: 'retrieve', duration: Date.now() - start, output: { newEvidence: fresh, evidenceCount: evidence.length } });
      if (!shouldGate(intent, round)) { exitReason = 'intent_bypass'; entry.branch = exitReason; return 'stop'; }
      const gateStart = Date.now();
      try {
        const gate = await traceCall('CONDITION', `Evidence Gate / round ${round}`, { question, intent, round, evidence }, () => assess(question, evidence, intent));
        entry.stages.push({ node: 'gate', duration: Date.now() - gateStart, output: gate });
        if (gate.sufficient) { verified = true; exitReason = 'sufficient'; }
        else if (round >= policy.maxRounds) exitReason = 'max_rounds';
        else if (!gate.supplementary_query) exitReason = gate.gate_unavailable ? 'gate_unavailable' : 'no_supplementary_query';
        else { supplementaryQuery = gate.supplementary_query; entry.branch = 'retry'; onThinking({ round, missing: gate.missing, supplementary_query: supplementaryQuery }); return 'retry'; }
        entry.branch = exitReason; return 'stop';
      } catch (error) {
        exitReason = 'gate_error'; entry.branch = exitReason;
        entry.stages.push({ node: 'gate', duration: Date.now() - gateStart, error: error.message }); return 'stop';
      }
      });
      if (action === 'stop') break;
    }
    trace.status = 'completed';
    trace.output = { rounds: round, evidenceCount: evidence.length, verified, memoryEligible: verified, exitReason };
    return { evidence, round, verified, trace };
  } catch (error) { trace.status = 'failed'; trace.error = error.message; throw error; }
  finally { if (policy.recordTraces) { try { persist(trace); } catch {} } }
}
module.exports = { runEvidenceLoop: require('./trace').traceFunction('LOOP', runEvidenceLoop), readPolicy, validatePolicy, DEFAULT_POLICY, recordTrace };
