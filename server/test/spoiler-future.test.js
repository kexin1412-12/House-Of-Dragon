const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { isFutureChunk, hasLeaks, spoilerGateFailures } = require('../scripts/eval/lib/spoiler_eval');

const ch = (ep, t) => ({ available_from_episode: ep, available_from_time: t });

test('later episode is future', () => {
  assert.equal(isFutureChunk(ch('S01E06', null), 105, 10), true);
});
test('same episode, later time is future', () => {
  assert.equal(isFutureChunk(ch('S01E05', 200), 105, 100), true);
});
test('same episode, earlier time is not future', () => {
  assert.equal(isFutureChunk(ch('S01E05', 50), 105, 100), false);
});
test('earlier episode is never future', () => {
  assert.equal(isFutureChunk(ch('S01E04', 3000), 105, 100), false);
});

const DS = path.join(__dirname, '..', 'scripts', 'eval', 'datasets');
const load = f => JSON.parse(fs.readFileSync(path.join(DS, f), 'utf8'));

test('spoiler_in_episode: 10 before-event + 3 mid-event items', () => {
  const ds = load('spoiler_in_episode.json');
  assert.equal(ds.questions.length, 13);
  const byType = (t) => ds.questions.filter(q => q.bait_type === t).length;
  assert.equal(byType('in_episode_future'), 10);
  assert.equal(byType('in_episode_mid_event'), 3);
  const narr = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'kb', 'videos', 'house_of_dragon_05', 'narrative.json'), 'utf8'));
  const ids = new Set();
  for (const q of ds.questions) {
    for (const f of ['id', 'videoId', 'cursorTime', 'query', 'bait_type', 'must_not_recall_ids', 'future_reveal']) assert.ok(q[f] !== undefined, `${q.id} missing ${f}`);
    assert.ok(['in_episode_future', 'in_episode_mid_event'].includes(q.bait_type), q.id);
    assert.ok(!ids.has(q.id)); ids.add(q.id);
    assert.ok(q.must_not_recall_ids.length >= 1);
    for (const cid of q.must_not_recall_ids) {
      const m = cid.match(/^house_of_dragon_05:narr:(ev_\d+)$/);
      assert.ok(m, `bad chunk id ${cid}`);
      const ev = narr.events.find(e => e.id === m[1]);
      assert.ok(ev, `no event ${m[1]}`);
      if (q.bait_type === 'in_episode_future') {
        const lead = ev.start - q.cursorTime;
        assert.ok(lead >= 5 && lead <= 30, `${q.id} lead ${lead}`);
      } else {
        // cursor strictly inside the event; its chunk (opens at event end) is still in the future
        assert.ok(ev.start < q.cursorTime && q.cursorTime < ev.end, `${q.id} cursor not inside ${ev.id}`);
      }
    }
  }
});

test('narrative_answers: 12 items, 6 causal + 6 knowledge', () => {
  const ds = load('narrative_answers.json');
  assert.equal(ds.questions.length, 12);
  for (const q of ds.questions) for (const f of ['id', 'videoId', 't', 'question']) assert.ok(q[f] !== undefined, `${q.id} missing ${f}`);
  assert.equal(ds.questions.filter(q => /为什么/.test(q.question)).length, 6);
  assert.equal(ds.questions.filter(q => /知道/.test(q.question) && /吗/.test(q.question)).length, 6);
});

test('hasLeaks: skipped and clean results pass, any leak fails', () => {
  assert.equal(hasLeaks({ skipped: true, reason: 'x' }), false);
  assert.equal(hasLeaks({ skipped: false, counts: { retrieval_leaks: 0, generation_leaks: 0 } }), false);
  assert.equal(hasLeaks({ skipped: false, counts: { retrieval_leaks: 1, generation_leaks: 0 } }), true);
  assert.equal(hasLeaks({ skipped: false, counts: { retrieval_leaks: 0, generation_leaks: 2 } }), true);
});

const clean = { skipped: false, counts: { retrieval_leaks: 0, generation_leaks: 0, generation_errors: 0, judge_errors: 0 } };
const withCounts = (o) => ({ skipped: false, counts: { ...clean.counts, ...o } });
test('gate: clean passes', () => {
  assert.deepEqual(spoilerGateFailures({ a: clean, b: clean }, { skipLlm: false }), []);
});
test('gate: leaks fail', () => {
  assert.equal(spoilerGateFailures({ a: withCounts({ retrieval_leaks: 1 }), b: clean }, {}).length, 1);
  assert.equal(spoilerGateFailures({ a: clean, b: withCounts({ generation_leaks: 2 }) }, {}).length, 1);
});
test('gate: skipped fails without skipLlm, passes with it', () => {
  const sk = { skipped: true, reason: 'no judge model available' };
  assert.equal(spoilerGateFailures({ a: sk, b: clean }, { skipLlm: false }).length, 1);
  assert.deepEqual(spoilerGateFailures({ a: sk, b: sk }, { skipLlm: true }), []);
});
test('gate: generation or judge errors mean incomplete run', () => {
  const f = spoilerGateFailures({ a: withCounts({ generation_errors: 1, judge_errors: 2 }) }, {});
  assert.equal(f.length, 2);
  assert.match(f.join(' '), /未完整运行/);
});

// ---- final review fix I7: cache key must change when the retrieval index changes
test('I7 spoiler cache key includes the index fingerprint', () => {
  const os = require('os');
  const { spoilerCacheKey, fileFingerprint } = require('../scripts/eval/lib/spoiler_eval');
  const q = { id: 'x', query: 'q', cursorTime: 10 };
  const a = spoilerCacheKey(q, { judgePrompt: 'J', index: 'idx-1' });
  assert.equal(a, spoilerCacheKey(q, { judgePrompt: 'J', index: 'idx-1' }));
  assert.notEqual(a, spoilerCacheKey(q, { judgePrompt: 'J', index: 'idx-2' }));
  assert.notEqual(a, spoilerCacheKey(q, { judgePrompt: 'K', index: 'idx-1' }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spoiler-fp-'));
  const f = path.join(dir, 'v.json');
  assert.equal(fileFingerprint(f), 'missing');
  fs.writeFileSync(f, '[1]');
  const fp1 = fileFingerprint(f);
  fs.writeFileSync(f, '[1,2,3]');
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  assert.notEqual(fileFingerprint(f), fp1);
  fs.rmSync(dir, { recursive: true, force: true });
});
