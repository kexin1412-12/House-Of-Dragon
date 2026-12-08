// AI 编排层 facade。业务代码只通过这里调用 AI，不直接 import 任何厂商 SDK。
//
// 使用示例：
//   const ai = require('./lib/ai');
//
//   // 流式多模态对话
//   for await (const chunk of ai.chatStream({
//     task: 'vision_chat',
//     system: '...',
//     messages: [{ role: 'user', content: [
//       { type: 'image', dataUrl: 'data:image/jpeg;base64,...' },
//       { type: 'text', text: '画面里发生了什么？' },
//     ]}],
//   })) {
//     if (chunk.type === 'text') process.stdout.write(chunk.delta);
//     if (chunk.type === 'done') console.log('usage:', chunk.usage);
//   }
//
//   // 结构化 JSON 输出
//   const data = await ai.generateStructured({
//     task: 'vision',
//     system: '...',
//     messages: [...],
//     schema: { type: 'object', properties: {...} },
//   });

const TASK_CONFIG = require('./router');
const OpenAIProvider = require('./providers/openai');
const GeminiProvider = require('./providers/gemini');
const ArkProvider = require('./providers/ark');

const PROVIDERS = {
  openai: new OpenAIProvider(),
  gemini: new GeminiProvider(),
  ark: new ArkProvider(),
};

function _resolve(task) {
  const cfg = TASK_CONFIG[task];
  if (!cfg) throw new Error(`Unknown AI task: ${task}`);

  let providerName = cfg.provider;
  let model = cfg.model;
  let provider = PROVIDERS[providerName];

  // 主 provider 没配 key → 降级到 fallback
  if (!provider || !provider.isAvailable()) {
    if (cfg.fallback && PROVIDERS[cfg.fallback]?.isAvailable()) {
      providerName = cfg.fallback;
      model = cfg.fallbackModel || model;
      provider = PROVIDERS[providerName];
    }
  }

  if (!provider) throw new Error(`Unknown provider for task ${task}: ${cfg.provider}`);
  return { provider, providerName, model };
}

function _resolveRuntimeFallback(task, activeProviderName) {
  const cfg = TASK_CONFIG[task];
  if (!cfg?.fallback || cfg.fallback === activeProviderName) return null;
  const provider = PROVIDERS[cfg.fallback];
  if (!provider?.isAvailable()) return null;
  return {
    provider,
    providerName: cfg.fallback,
    model: cfg.fallbackModel || cfg.model,
  };
}

function isAvailable(task) {
  try {
    const { provider } = _resolve(task);
    return provider.isAvailable();
  } catch {
    return false;
  }
}

function describe() {
  const out = {};
  for (const [task, cfg] of Object.entries(TASK_CONFIG)) {
    let resolved = null;
    try {
      const r = _resolve(task);
      resolved = { provider: r.providerName, model: r.model, ready: r.provider.isAvailable() };
    } catch (e) {
      resolved = { error: e.message };
    }
    out[task] = {
      configured: { provider: cfg.provider, model: cfg.model },
      fallback: cfg.fallback ? { provider: cfg.fallback, model: cfg.fallbackModel } : null,
      active: resolved,
    };
  }
  return out;
}

async function* chatStream({ task, system, messages, maxTokens, temperature, signal }) {
  const primary = _resolve(task);
  const { provider, model, providerName } = primary;
  let emittedText = false;
  yield { type: 'meta', provider: providerName, model };
  try {
    for await (const chunk of provider.chatStream({ system, messages, model, maxTokens, temperature, signal })) {
      if (chunk.type === 'text' && chunk.delta) emittedText = true;
      yield chunk;
    }
  } catch (error) {
    const fallback = !emittedText && !signal?.aborted
      ? _resolveRuntimeFallback(task, providerName)
      : null;
    if (!fallback) throw error;
    yield { type: 'meta', provider: fallback.providerName, model: fallback.model, fallbackFrom: providerName };
    yield* fallback.provider.chatStream({ system, messages, model: fallback.model, maxTokens, temperature, signal });
  }
}

async function chat({ task, system, messages, maxTokens, temperature }) {
  const primary = _resolve(task);
  try {
    const result = await primary.provider.chat({ system, messages, model: primary.model, maxTokens, temperature });
    return { ...result, provider: primary.providerName, model: primary.model };
  } catch (error) {
    const fallback = _resolveRuntimeFallback(task, primary.providerName);
    if (!fallback) throw error;
    const result = await fallback.provider.chat({ system, messages, model: fallback.model, maxTokens, temperature });
    return { ...result, provider: fallback.providerName, model: fallback.model, fallbackFrom: primary.providerName };
  }
}

async function generateStructured({ task, system, messages, schema, schemaName, temperature, maxTokens }) {
  const primary = _resolve(task);
  const args = { system, messages, schema, schemaName, temperature, maxTokens };
  try {
    const data = await primary.provider.generateStructured({ ...args, model: primary.model });
    return { data, provider: primary.providerName, model: primary.model };
  } catch (error) {
    const fallback = _resolveRuntimeFallback(task, primary.providerName);
    if (!fallback) throw error;
    const data = await fallback.provider.generateStructured({ ...args, model: fallback.model });
    return { data, provider: fallback.providerName, model: fallback.model, fallbackFrom: primary.providerName };
  }
}

// 单轮工具调用。需要 provider 实现 chatWithTools（目前只有 OpenAI）。
// Agent loop 由调用方驱动：append tool 结果到 messages，重调本函数直到 finalize。
async function chatWithTools({ task, system, messages, tools, maxTokens, temperature, toolChoice }) {
  const { provider, model, providerName } = _resolve(task);
  if (typeof provider.chatWithTools !== 'function') {
    throw new Error(`Provider ${providerName} does not support tool calling (task=${task}).`);
  }
  const result = await provider.chatWithTools({
    system, messages, tools, model, maxTokens, temperature, toolChoice,
  });
  return { ...result, provider: providerName, model };
}

const { traceFunction, traceStream } = require('../trace');
// Provider-specific calls (Seed Files API, raw structured output) resolve through the router.
function providerFor(task) {
  return _resolve(task);
}

module.exports = {
  providerFor,
  chat: traceFunction('LLM', chat),
  chatStream: traceStream(chatStream),
  generateStructured: traceFunction('LLM', generateStructured),
  chatWithTools: traceFunction('LLM', chatWithTools),
  isAvailable,
  describe,
  // 暴露原始 provider 供脚本直接使用（如 Whisper）
  _providers: PROVIDERS,
};
