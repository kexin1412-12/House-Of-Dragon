// Volcengine Ark (火山方舟 / Seed) provider. The chat API is OpenAI-compatible, so this reuses
// OpenAIProvider for chat/stream and adds: a `video` content part, the Files API (upload a
// video with server-side frame sampling), Seed's `thinking` switch, and a structured call that
// also returns the raw response + usage (the Seed pipeline archives both).
//
// Env: ARK_API_KEY (required), ARK_BASE_URL (default Beijing), ARK_MODEL (default model id),
//      ARK_THINKING = enabled | disabled (default enabled), ARK_TIMEOUT_MS (default 15 min).

const fs = require('fs');
const path = require('path');
const OpenAIProvider = require('./openai');

const DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3';

function baseUrl() {
  return (process.env.ARK_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function stripJsonFence(text) {
  const t = String(text || '').trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(t);
  return m ? m[1] : t;
}

class ArkProvider extends OpenAIProvider {
  isAvailable() {
    return !!process.env.ARK_API_KEY;
  }

  _client() {
    if (this.client) return this.client;
    if (!this.isAvailable()) return null;
    const OpenAI = require('openai');
    // No proxy: Ark is a mainland endpoint; OPENAI_PROXY_URL is for OpenAI only.
    this.client = new OpenAI({
      apiKey: process.env.ARK_API_KEY,
      baseURL: baseUrl(),
      timeout: Number(process.env.ARK_TIMEOUT_MS) || 15 * 60 * 1000,
      // one retry at most: a timed-out video request may still be billed
      maxRetries: 1,
    });
    return this.client;
  }

  _convertMessages(system, messages) {
    const out = [];
    if (system) out.push({ role: 'system', content: system });
    for (const m of messages) {
      if (typeof m.content === 'string') {
        out.push({ role: m.role, content: m.content });
        continue;
      }
      out.push({
        role: m.role,
        content: m.content.map((part) => {
          if (part.type === 'text') return { type: 'text', text: part.text };
          if (part.type === 'image') return { type: 'image_url', image_url: { url: part.dataUrl } };
          if (part.type === 'video') {
            const video_url = part.fileId ? { file_id: part.fileId } : { url: part.url };
            if (!part.fileId && part.fps) video_url.fps = part.fps;
            return { type: 'video_url', video_url };
          }
          throw new Error(`ArkProvider: unsupported content part ${part.type}`);
        }),
      });
    }
    return out;
  }

  // Structured call returning { data, raw, usage, mode }. Tries strict json_schema first; if
  // Ark rejects the response_format (beta; may not accept video input), retries once with
  // json_object and the schema spelled out in the system prompt.
  async generateStructuredRaw({
    system, messages, model, schema, schemaName = 'response',
    temperature = 0.2, maxTokens = 32000, thinking,
  }) {
    const client = this._client();
    if (!client) throw new Error('Ark provider not configured (ARK_API_KEY missing)');
    const base = {
      model: model || process.env.ARK_MODEL,
      temperature,
      max_completion_tokens: maxTokens,
      thinking: { type: thinking || process.env.ARK_THINKING || 'enabled' },
    };
    const attempt = async (mode) => {
      const sys = mode === 'json_object'
        ? `${system || ''}\n\n只输出一个 JSON 对象，必须符合以下 JSON Schema：\n${JSON.stringify(schema)}`
        : system;
      // Streamed: a non-streamed call sends no headers until generation ends, and Node's fetch
      // aborts after 300 s without headers — long video segments always hit that.
      const stream = await client.chat.completions.create({
        ...base,
        stream: true,
        stream_options: { include_usage: true },
        messages: this._convertMessages(sys, messages),
        response_format: mode === 'json_schema'
          ? { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } }
          : { type: 'json_object' },
      });
      let content = '';
      let reasoning = '';
      let finishReason = null;
      let usage = null;
      let id = null;
      let respModel = null;
      for await (const chunk of stream) {
        id = id || chunk.id;
        respModel = respModel || chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const c = chunk.choices?.[0];
        if (!c) continue;
        if (c.delta?.content) content += c.delta.content;
        if (c.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
        if (c.finish_reason) finishReason = c.finish_reason;
      }
      const resp = {
        id, model: respModel, usage,
        choices: [{ index: 0, finish_reason: finishReason, message: { role: 'assistant', content, reasoning_content: reasoning || null } }],
      };
      const choice = resp.choices[0];
      if (choice?.finish_reason === 'length') {
        const err = new Error(`Ark output truncated (finish_reason=length, max_completion_tokens=${maxTokens})`);
        err.raw = resp;
        throw err;
      }
      let data;
      try {
        data = JSON.parse(stripJsonFence(choice?.message?.content));
      } catch (e) {
        const err = new Error(`Ark returned non-JSON content: ${e.message}`);
        err.raw = resp;
        throw err;
      }
      return { data, raw: resp, usage: resp.usage || null, mode };
    };
    try {
      return await attempt('json_schema');
    } catch (err) {
      const msg = String((err && (err.message || err.error?.message)) || '');
      if (err && err.status === 400 && /response_format|json_schema|schema/i.test(msg)) {
        return attempt('json_object');
      }
      throw err;
    }
  }

  async generateStructured(args) {
    const { data } = await this.generateStructuredRaw(args);
    return data;
  }

  // Files API: upload a local video with server-side frame sampling; resolves once `active`.
  async uploadVideo(filePath, { fps = 1, model, pollMs = 5000, timeoutMs = 30 * 60 * 1000 } = {}) {
    if (!this.isAvailable()) throw new Error('Ark provider not configured (ARK_API_KEY missing)');
    const form = new FormData();
    form.append('purpose', 'user_data');
    form.append('preprocess_configs[video][model]', model || process.env.ARK_MODEL);
    form.append('preprocess_configs[video][fps]', String(fps));
    form.append('file', new Blob([fs.readFileSync(filePath)], { type: 'video/mp4' }), path.basename(filePath));
    const res = await fetch(`${baseUrl()}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.ARK_API_KEY}` },
      body: form,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Ark file upload failed (${res.status}): ${JSON.stringify(body).slice(0, 500)}`);
    return this.waitFileActive(body.id, { pollMs, timeoutMs });
  }

  async getFile(fileId) {
    const res = await fetch(`${baseUrl()}/files/${encodeURIComponent(fileId)}`, {
      headers: { Authorization: `Bearer ${process.env.ARK_API_KEY}` },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(`Ark file lookup failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  async waitFileActive(fileId, { pollMs = 5000, timeoutMs = 30 * 60 * 1000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const file = await this.getFile(fileId);
      if (file.status === 'active') return file;
      if (file.status === 'failed' || file.status === 'error') {
        throw new Error(`Ark file ${fileId} preprocessing failed: ${JSON.stringify(file).slice(0, 300)}`);
      }
      if (Date.now() > deadline) throw new Error(`Ark file ${fileId} not active after ${timeoutMs} ms`);
      await new Promise(r => setTimeout(r, pollMs));
    }
  }
}

module.exports = ArkProvider;
