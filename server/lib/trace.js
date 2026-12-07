// Lightweight local Trace/Span capture. No remote telemetry or model reasoning capture.
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const storage = new AsyncLocalStorage();
const TRACE_DIR = path.join(__dirname, '../studio/.data/traces');
function clean(value, depth = 0, seen = new WeakSet()) {
  if (depth > 8) return '[depth limit]';
  if (typeof value === 'string') return value.startsWith('data:') ? '[media omitted]' : value.slice(0, 24000);
  if (!value || typeof value !== 'object') return typeof value === 'function' ? '[function]' : value;
  if (seen.has(value)) return '[circular]'; seen.add(value);
  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;
  if (value instanceof Set) return [...value].slice(0, 100);
  if (Array.isArray(value)) return value.slice(0, 100).map(v => clean(v, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/api.?key|authorization|password|secret|dataurl|image|^signal$|^_deps$|reasoning_content|reasoningContent/i.test(key)).map(([key, item]) => [key, clean(item, depth + 1, seen)]));
}
function persist(trace, directory = TRACE_DIR) {
  try {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `${trace.startedAt}-${trace.id}.json`), tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(trace)); fs.renameSync(tmp, file);
    const names = fs.readdirSync(directory).filter(n => /^\d+-[\w-]+\.json$/.test(n)).sort();
    for (const name of names.slice(0, Math.max(0, names.length - 100))) fs.unlinkSync(path.join(directory, name));
  } catch (error) { console.warn('[trace] capture unavailable:', error.code || 'write error'); }
}
function createTrace(name, input, { source = 'project', sink = persist } = {}) {
  const id = crypto.randomUUID(), now = Date.now();
  const trace = { id, name, source, startedAt: now, date: new Date(now).toISOString(), status: 'running', spans: [], input: clean(input) };
  const root = { id: crypto.randomUUID(), parentId: null, name, type: 'AGENT', startedAt: now, status: 'running', input: trace.input };
  trace.spans.push(root);
  let ended = false;
  return {
    trace, context: { trace, span: root },
    finish(output, error) {
      if (ended) return trace; ended = true;
      if (!error && output?.ok === false) error = output.error || '执行返回失败';
      root.duration = Date.now() - now; root.status = error ? 'error' : 'ok'; root.output = clean(output); if (error) root.error = String(error.message || error);
      for (const span of trace.spans) if (span.status === 'running') { span.status = 'interrupted'; span.duration = Date.now() - span.startedAt; }
      trace.duration = root.duration; trace.status = root.status; trace.output = root.output; trace.error = root.error;
      trace.tokens = trace.spans.filter(s => s.type === 'LLM').reduce((sum, s) => sum + (s.usage?.input || s.usage?.prompt_tokens || 0) + (s.usage?.output || s.usage?.completion_tokens || 0), 0);
      try { sink(trace); } catch {} return trace;
    },
  };
}
async function runTrace(name, input, fn, options = {}) {
  const active = storage.getStore();
  if (active) return traceCall('AGENT', name, input, fn);
  const root = createTrace(name, input, options);
  return storage.run(root.context, async () => { try { const result = await fn(); root.finish(result); return result; } catch (error) { root.finish(null, error); throw error; } });
}
async function traceCall(type, name, input, fn) {
  const parent = storage.getStore(); if (!parent) return fn();
  const span = { id: crypto.randomUUID(), parentId: parent.span.id, type, name, startedAt: Date.now(), status: 'running', input: clean(input) };
  parent.trace.spans.push(span);
  return storage.run({ trace: parent.trace, span }, async () => {
    try { const result = await fn(); span.output = clean(result); span.usage = result?.usage; span.model = result?.model; span.provider = result?.provider; span.status = result?.skipped || result?.status === 'skipped' ? 'skipped' : result?.ok === false || result?.gate_unavailable ? 'error' : 'ok'; return result; }
    catch (error) { span.status = 'error'; span.error = error.message; throw error; }
    finally { span.duration = Date.now() - span.startedAt; }
  });
}
const traceFunction = (type, fn) => function (...args) { return traceCall(type, fn.name, args[0], () => fn.apply(this, args)); };
// Synchronous stage wrapper for the retrieval pipeline. traceFunction cannot be used there:
// it is async, and callers chain on the result (`rankLexical(...).slice(0, 40)`), so returning a
// promise would break them. `describe` also keeps spans small — these stages pass the whole
// candidate pool around, and recording it verbatim would put ~100 KB of chunk bodies in each span.
function traceStage(type, name, fn, describe) {
  return function (...args) {
    const parent = storage.getStore();
    if (!parent) return fn.apply(this, args);
    const span = { id: crypto.randomUUID(), parentId: parent.span.id, type, name, startedAt: Date.now(), status: 'running' };
    try { span.input = clean(describe.input(...args)); } catch { span.input = '[input summary failed]'; }
    parent.trace.spans.push(span);
    try {
      const result = fn.apply(this, args);
      try { span.output = clean(describe.output(result, ...args)); } catch { span.output = '[output summary failed]'; }
      span.status = 'ok';
      return result;
    } catch (error) { span.status = 'error'; span.error = error.message; throw error; }
    finally { span.duration = Date.now() - span.startedAt; }
  };
}
function traceStream(fn) {
  return async function* (...args) {
    const parent = storage.getStore(); if (!parent) { yield* fn.apply(this, args); return; }
    const span = { id: crypto.randomUUID(), parentId: parent.span.id, name: args[0]?.task || fn.name, type: 'LLM', startedAt: Date.now(), status: 'running', input: clean(args[0]) };
    parent.trace.spans.push(span); let text = '';
    try {
      for await (const event of fn.apply(this, args)) {
        if (event.type === 'meta') { span.model = event.model; span.provider = event.provider; if (event.fallbackFrom) span.fallbackFrom = event.fallbackFrom; }
        if (event.type === 'text') { if (span.firstTokenMs == null) span.firstTokenMs = Date.now() - span.startedAt; text = (text + (event.delta || '')).slice(0, 24000); }
        if (event.usage) span.usage = clean(event.usage);
        yield event;
      }
      span.status = 'ok';
    } catch (error) { span.status = 'error'; span.error = error.message; throw error; }
    finally { span.duration = Date.now() - span.startedAt; span.output = { text }; if (span.status === 'running') span.status = 'interrupted'; }
  };
}
function traceHandler(handler) {
  return (req, res, next) => {
    const policy = require('./agent-loop').readPolicy();
    if (!policy.recordTraces) return Promise.resolve(handler(req, res)).catch(next);
    const root = createTrace('player.chat.stream', req.body, { source: 'player' });
    res.setHeader('X-Trace-Id', root.trace.id);
    res.once('finish', () => root.finish(root.trace.response, root.trace.response?.source?.includes('error') ? '请求返回错误状态' : null));
    res.once('close', () => { if (!res.writableEnded) root.finish(root.trace.response, '客户端断开连接'); });
    return storage.run(root.context, () => Promise.resolve(handler(req, res)).catch(error => { root.finish(null, error); next(error); }));
  };
}
function recordResponse(event, data) {
  const current = storage.getStore(); if (!current) return;
  if (event === 'text') current.trace.answer = ((current.trace.answer || '') + (data.delta || '')).slice(0, 24000);
  if (event === 'done') current.trace.response = { ...clean(data), answer: current.trace.answer || '' };
}
function currentTraceId() { return storage.getStore()?.trace.id || null; }
module.exports = { createTrace, runTrace, traceCall, traceFunction, traceStage, traceStream, traceHandler, recordResponse, currentTraceId, clean, persist };
