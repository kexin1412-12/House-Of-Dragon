const test = require('node:test');
const assert = require('node:assert/strict');
const { validateNarrative } = require('../lib/narrative-validate');

const R = (t, episode = 'S01E05') => ({ episode, t });
const ev = (scene_id, start, end, quote = 'q') => ({ kind: 'subtitle', scene_id, start, end, quote, precision: 'exact' });
const base = (id, t, extra = {}) => ({ id, status: 'approved', source: 'legacy', revealed_at: R(t), evidence: [], ...extra });

const sceneKb = () => ({ scenes: [
  { scene_id: 's1', start_time: 100, end_time: 200 },
  { scene_id: 's2', start_time: 200, end_time: 300 },
  { scene_id: 's3', start_time: 300, end_time: 400 },
] });
const charDb = () => ({
  characters: [
    { character_id: 'rhaenyra', state_timeline: [{}, {}] },
    { character_id: 'alicent', state_timeline: [{}] },
  ],
  relationships: [{ source: 'rhaenyra', target: 'alicent', timeline: [{}, {}] }],
});

function makeDoc() {
  return {
    schema_version: 1, video_id: 'v1', show_id: 'show', episode: 'S01E05',
    events: [
      base('ev_001', 100, { scene_ids: ['s1', 's2'], start: 100, end: 300, participants: [{ character_id: 'rhaenyra', role: 'actor' }],
        summary: 'one', story_order: null, story_order_revealed_at: null, legacy_refs: [], evidence: [ev('s1', 100, 120)] }),
      base('ev_002', 300, { scene_ids: ['s3'], start: 300, end: 400, participants: [{ character_id: 'alicent', role: 'witness' }],
        summary: 'two', story_order: 2, story_order_revealed_at: R(350), legacy_refs: [] }),
    ],
    claims: [
      base('cl_001', 120, { type: 'observed', statement: 'a', speaker_id: 'alicent', about_event_ids: ['ev_001'], truth: 'true',
        truth_revealed_at: R(120), unconfirmed: false, evidence: [ev('s1', 110, 120)] }),
      base('cl_002', 310, { type: 'stated', statement: 'b', speaker_id: null, about_event_ids: ['ev_002'], truth: 'false',
        truth_revealed_at: { episode: 'S01E08', t: null }, unconfirmed: false, evidence: [ev('s3', 305, 310)] }),
    ],
    links: [
      base('ln_001', 300, { type: 'causes', from: 'ev_001', to: 'ev_002' }),
      base('ln_002', 310, { type: 'contradicts', from: 'cl_001', to: 'cl_002' }),
    ],
    beliefs: [
      base('bf_001', 125, { character_id: 'rhaenyra', claim_id: 'cl_001', attitude: 'knows', via: 'saw', from_event_id: 'ev_001', evidence: [ev('s1', 115, 125)] }),
    ],
    questions: [
      { id: 'q_001', status: 'approved', source: 'legacy', evidence: [], question: 'q?', related_event_ids: ['ev_001'],
        status_timeline: [{ from: R(100), status: 'open', evidence_claim_ids: [] }, { from: R(350), status: 'answered', evidence_claim_ids: ['cl_001'] }] },
    ],
    character_overlays: [
      { id: 'ov_001', ref: { character_id: 'rhaenyra', state_index: 1 }, revealed_at: R(120), triggered_by_event_id: 'ev_001', valence: 'positive' },
      { id: 'ov_002', ref: { relationship_source: 'rhaenyra', relationship_target: 'alicent', timeline_index: 0 }, revealed_at: R(310), triggered_by_event_id: 'ev_002' },
    ],
  };
}

const run = (doc) => validateNarrative(doc, { sceneKb: sceneKb(), charDb: charDb() });
const has = (doc, prefix) => run(doc).errors.some(e => e.startsWith(prefix));

test('valid fixture has no errors', () => {
  const r = run(makeDoc());
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some(w => /40/.test(w)), 'event count warning');
});

test('1a duplicate id', () => {
  const d = makeDoc(); d.claims[1].id = 'cl_001';
  assert.ok(has(d, 'cl_001:'));
});
test('1b dangling event / claim / scene / character refs', () => {
  let d = makeDoc(); d.claims[0].about_event_ids = ['ev_999'];
  assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.links[0].to = 'ev_999';
  assert.ok(has(d, 'ln_001:'));
  d = makeDoc(); d.questions[0].status_timeline[1].evidence_claim_ids = ['cl_999'];
  assert.ok(has(d, 'q_001:'));
  d = makeDoc(); d.events[0].scene_ids = ['s1', 's9'];
  assert.ok(has(d, 'ev_001:'));
  d = makeDoc(); d.beliefs[0].character_id = 'nobody';
  assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.claims[0].speaker_id = 'nobody';
  assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.events[0].participants[0].character_id = 'nobody';
  assert.ok(has(d, 'ev_001:'));
});
test('2 illegal enums', () => {
  let d = makeDoc(); d.claims[0].type = 'bogus'; assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.links[0].type = 'bogus'; assert.ok(has(d, 'ln_001:'));
  d = makeDoc(); d.beliefs[0].attitude = 'bogus'; assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.beliefs[0].via = 'bogus'; assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.events[0].status = 'bogus'; assert.ok(has(d, 'ev_001:'));
  d = makeDoc(); d.events[0].source = 'bogus'; assert.ok(has(d, 'ev_001:'));
  d = makeDoc(); d.character_overlays[0].valence = 'bogus'; assert.ok(has(d, 'ov_001:'));
  d = makeDoc(); d.claims[0].evidence[0].precision = 'bogus'; assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.questions[0].status_timeline[0].status = 'bogus'; assert.ok(has(d, 'q_001:'));
  d = makeDoc(); d.events[0].participants[0].role = 'bogus'; assert.ok(has(d, 'ev_001:'));
});
test('3 non-numeric revealed_at.t (truth_revealed_at exempt)', () => {
  let d = makeDoc(); d.claims[0].revealed_at.t = null; assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.beliefs[0].revealed_at.t = '125'; assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.questions[0].status_timeline[0].from.t = null; assert.ok(has(d, 'q_001:'));
  d = makeDoc(); d.character_overlays[0].revealed_at.t = null; assert.ok(has(d, 'ov_001:'));
  assert.deepEqual(run(makeDoc()).errors, []); // cl_002 truth t null is fine
});
test('4 reveal earlier than evidence / event start / story order', () => {
  let d = makeDoc(); d.claims[0].revealed_at.t = 105; assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.beliefs[0].revealed_at.t = 110; assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.events[1].revealed_at.t = 250; assert.ok(has(d, 'ev_002:'));
  d = makeDoc(); d.events[1].story_order_revealed_at = R(290); assert.ok(has(d, 'ev_002:'));
});
test('5 link signature and link reveal vs endpoints', () => {
  let d = makeDoc(); d.links[0].to = 'cl_002'; assert.ok(has(d, 'ln_001:'));
  d = makeDoc(); d.links[1].from = 'ev_001'; assert.ok(has(d, 'ln_002:'));
  d = makeDoc(); d.links[0].revealed_at.t = 150; assert.ok(has(d, 'ln_001:'));
});
test('6 truth_revealed_at earlier than revealed_at', () => {
  const d = makeDoc(); d.claims[0].truth_revealed_at = R(100); assert.ok(has(d, 'cl_001:'));
});
test('7 inferred claim without evidence', () => {
  const d = makeDoc(); d.claims[0].type = 'inferred'; d.claims[0].evidence = [];
  assert.ok(has(d, 'cl_001:'));
});
test('8 evidence scene outside referenced events scenes', () => {
  let d = makeDoc(); d.claims[0].evidence = [ev('s3', 310, 320)]; d.claims[0].revealed_at.t = 330; d.claims[0].truth_revealed_at = R(330);
  assert.ok(has(d, 'cl_001:'));
  d = makeDoc(); d.beliefs[0].evidence = [ev('s3', 310, 320)]; d.beliefs[0].revealed_at.t = 330;
  assert.ok(has(d, 'bf_001:'));
  d = makeDoc(); d.events[0].evidence = [ev('s3', 310, 320)];
  assert.ok(has(d, 'ev_001:'));
});
test('9 overlay index out of range', () => {
  let d = makeDoc(); d.character_overlays[0].ref.state_index = 5; assert.ok(has(d, 'ov_001:'));
  d = makeDoc(); d.character_overlays[1].ref.timeline_index = 9; assert.ok(has(d, 'ov_002:'));
  d = makeDoc(); d.character_overlays[1].ref.relationship_target = 'nobody'; assert.ok(has(d, 'ov_002:'));
});
test('10 event start/end mismatch with scenes', () => {
  let d = makeDoc(); d.events[0].start = 101; assert.ok(has(d, 'ev_001:'));
  d = makeDoc(); d.events[0].end = 250; assert.ok(has(d, 'ev_001:'));
});
test('warning: event without claims', () => {
  const d = makeDoc(); d.claims = []; d.links = []; d.beliefs = []; d.questions[0].status_timeline[1].evidence_claim_ids = [];
  const r = run(d);
  assert.ok(r.warnings.some(w => w.startsWith('ev_001:')));
});
test('rejected records are still validated', () => {
  const d = makeDoc(); d.claims[0].status = 'rejected'; d.claims[0].type = 'bogus';
  assert.ok(has(d, 'cl_001:'));
});

// ---- fix round 1: assert on message content so another rule can't satisfy a test
const hasMsg = (doc, prefix, re) => run(doc).errors.some(e => e.startsWith(prefix) && re.test(e));

test('R1 story_order_revealed_at must have numeric t', () => {
  for (const bad of [null, undefined, '350']) {
    const d = makeDoc(); d.events[1].story_order_revealed_at = { episode: 'S01E05', t: bad };
    assert.ok(hasMsg(d, 'ev_002:', /story_order_revealed_at\.t must be a number/), String(bad));
  }
  const d = makeDoc(); d.events[1].story_order_revealed_at = null;
  assert.deepEqual(run(d).errors, []);
});
test('R2 earlier-episode reveal is rejected (evidence and event start)', () => {
  let d = makeDoc(); d.claims[0].revealed_at = { episode: 'S01E04', t: 500 };
  assert.ok(hasMsg(d, 'cl_001:', /earlier than earliest evidence start/));
  d = makeDoc(); d.events[1].revealed_at = { episode: 'S01E04', t: 500 };
  assert.ok(hasMsg(d, 'ev_002:', /earlier than event start/));
});
test('R2 doc-level episode / video_id / show_id', () => {
  let d = makeDoc(); delete d.episode;
  assert.ok(hasMsg(d, 'doc:', /episode/));
  d = makeDoc(); d.episode = 'bogus';
  assert.ok(hasMsg(d, 'doc:', /episode/));
  d = makeDoc(); delete d.video_id;
  assert.ok(hasMsg(d, 'doc:', /video_id/));
  d = makeDoc(); delete d.show_id;
  assert.ok(hasMsg(d, 'doc:', /show_id/));
});
test('R3 missing / non-numeric event start/end is an explicit error', () => {
  let d = makeDoc(); delete d.events[0].start;
  assert.ok(hasMsg(d, 'ev_001:', /start must be a number/));
  d = makeDoc(); d.events[0].end = 'x';
  assert.ok(hasMsg(d, 'ev_001:', /end must be a number/));
});
test('R4 grossly malformed doc reports errors without throwing', () => {
  const bad = {
    episode: 'S01E05', video_id: 'v1', show_id: 'show',
    events: { not: 'array' },
    claims: [null, { id: 'cl_x', evidence: [null], about_event_ids: 'nope' }],
    links: [42], beliefs: 'x',
    questions: [{ id: 'q_x', status_timeline: [null] }],
    character_overlays: [{ id: 'ov_x', ref: null }],
  };
  let r;
  assert.doesNotThrow(() => { r = run(bad); });
  assert.ok(r.errors.some(e => /^doc: events must be an array/.test(e)));
  assert.ok(r.errors.some(e => /^doc: claims\[0\] is not an object/.test(e)));
  assert.ok(r.errors.some(e => /^cl_x: evidence\[0\] is not an object/.test(e)));
  assert.ok(r.errors.some(e => /^q_x: status_timeline\[0\] is not an object/.test(e)));
  assert.ok(r.errors.some(e => /^ov_x: ref must have/.test(e)));
  assert.doesNotThrow(() => validateNarrative(null, {}));
  assert.doesNotThrow(() => validateNarrative({}, {}));
  assert.doesNotThrow(() => validateNarrative(makeDoc(), {}));
});
test('R5 claim with empty or missing about_event_ids is an error', () => {
  let d = makeDoc(); d.claims[0].about_event_ids = [];
  assert.ok(hasMsg(d, 'cl_001:', /about_event_ids is empty/));
  d = makeDoc(); delete d.claims[0].about_event_ids;
  assert.ok(hasMsg(d, 'cl_001:', /about_event_ids must be an array/));
});

// ---- final review fixes (C1, I5)
test('C1 link revealed_at must not precede the end of any link evidence', () => {
  const d = makeDoc();
  d.links[0].evidence = [{ kind: 'knowledge_base', scene_id: 's1', start: 100, end: 200, quote: null, precision: 'exact' },
    { kind: 'knowledge_base', scene_id: 's3', start: 300, end: 400, quote: null, precision: 'exact' }];
  assert.ok(hasMsg(d, 'ln_001:', /earlier than evidence\[1\] end 400/));
  d.links[0].revealed_at.t = 400;
  assert.deepEqual(run(d).errors, []);
});
test('I5 question timeline: from >= evidence claim reveal', () => {
  const d = makeDoc(); d.questions[0].status_timeline[1].evidence_claim_ids = ['cl_002']; d.questions[0].status_timeline[1].from = R(305);
  assert.ok(hasMsg(d, 'q_001:', /status_timeline\[1\]\.from .* earlier than evidence claim "cl_002"/));
  d.questions[0].status_timeline[1].from = R(310);
  assert.deepEqual(run(d).errors, []);
});
test('I5 question timeline: from >= every related event reveal', () => {
  const d = makeDoc(); d.questions[0].related_event_ids = ['ev_001', 'ev_002'];
  assert.ok(hasMsg(d, 'q_001:', /status_timeline\[0\]\.from .* earlier than related event "ev_002"/));
});
test('I5 question timeline must be non-decreasing', () => {
  const d = makeDoc(); d.questions[0].status_timeline = [
    { from: R(350), status: 'open', evidence_claim_ids: [] },
    { from: R(200), status: 'answered', evidence_claim_ids: ['cl_001'] }];
  assert.ok(hasMsg(d, 'q_001:', /status_timeline\[1\]\.from .* earlier than the previous timeline entry/));
});
test('I5 belief revealed_at must not precede its claim', () => {
  const d = makeDoc(); d.claims[0].revealed_at = R(130); d.claims[0].truth_revealed_at = R(130);
  // belief at 125 with evidence 115-125 is otherwise valid
  assert.ok(hasMsg(d, 'bf_001:', /earlier than its claim "cl_001"/));
});
