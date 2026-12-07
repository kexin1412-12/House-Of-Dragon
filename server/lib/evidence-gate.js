// Evidence Gate — 判断当前检索到的证据是否足够回答用户问题。
// 不足时返回补充检索的 query，让 agent loop 继续检索。
// 用 GPT-4o-mini（快、便宜），maxTokens=200，temperature=0。

const MAX_ROUNDS = 3;
const { compilePrompt } = require('../prompts/prompt-compiler');

const GATE_ELIGIBLE_INTENTS = new Set(['character', 'plot', 'foreshadow']);
const EVIDENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'sufficient', 'character_identified', 'event_identified',
    'causal_evidence', 'temporal_grounded', 'missing', 'supplementary_query',
  ],
  properties: {
    sufficient: { type: 'boolean' },
    character_identified: { type: 'boolean' },
    event_identified: { type: 'boolean' },
    causal_evidence: { type: 'boolean' },
    temporal_grounded: { type: 'boolean' },
    missing: { type: 'string' },
    supplementary_query: { type: 'string' },
  },
};

function shouldGate(intent, round) {
  if (round > MAX_ROUNDS) return false;
  return GATE_ELIGIBLE_INTENTS.has(intent);
}

async function assessEvidence(question, retrievedKnowledge, intent, ai, promptContext = {}) {
  const evidenceSummary = (retrievedKnowledge || [])
    .slice(0, 12)
    .map((e, i) => `[${i + 1}] (${e.knowledge_type || 'unknown'}) ${String(e.content || '').slice(0, 150)}`)
    .join('\n');

  const user = `用户问题：${question}\n意图类型：${intent}\n\n已检索到的证据：\n${evidenceSummary || '（无）'}`;

  try {
    const result = await ai.generateStructured({
      task: 'evidence_gate',
      system: compilePrompt({ task: 'evidence_assessment', ...promptContext }).system,
      messages: [{ role: 'user', content: user }],
      schema: EVIDENCE_SCHEMA,
      schemaName: 'evidence_assessment',
      maxTokens: 200,
      temperature: 0,
    });

    const parsed = result.data || {};

    return {
      sufficient: !!parsed.sufficient,
      character_identified: parsed.character_identified !== false,
      event_identified: parsed.event_identified !== false,
      causal_evidence: parsed.causal_evidence !== false,
      temporal_grounded: parsed.temporal_grounded !== false,
      missing: String(parsed.missing || '').trim() || null,
      supplementary_query: String(parsed.supplementary_query || '').trim() || null,
    };
  } catch (err) {
    console.error('[evidence-gate] assess failed:', err.message);
    return { sufficient: false, gate_unavailable: true, missing: '证据评估暂不可用', supplementary_query: null };
  }
}

module.exports = { shouldGate, assessEvidence, MAX_ROUNDS, EVIDENCE_SCHEMA };
