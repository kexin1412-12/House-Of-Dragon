const test = require('node:test');
const assert = require('node:assert/strict');
const { getNarrativeAt } = require('../lib/narrative');

const R = (t, episode = 'S01E05') => ({ episode, t });
const base = (id, t, extra = {}) => ({ id, status: 'approved', source: 'legacy', revealed_at: R(t), evidence: [], ...extra });

function makeDoc() {
  return {
    schema_version: 1, video_id: 'v1', show_id: 'show', episode: 'S01E05',
    events: [
      base('ev_001', 100, { scene_ids: [], start: 100, end: 200, participants: [], summary: 'first', story_order: null, story_order_revealed_at: null, legacy_refs: [] }),
      base('ev_002', 300, { scene_ids: [], start: 300, end: 400, participants: [], summary: 'second', story_order: 1, story_order_revealed_at: R(380), legacy_refs: [] }),
    ],
    claims: [
      base('cl_001', 120, { type: 'observed', statement: 'a', speaker_id: null, about_event_ids: ['ev_001'], truth: 'true', truth_revealed_at: R(120) }),
      base('cl_002', 160, { type: 'stated', statement: 'b', speaker_id: null, about_event_ids: ['ev_001'], truth: 'true', truth_revealed_at: R(160) }),
      base('cl_003', 130, { type: 'stated', statement: 'c', speaker_id: null, about_event_ids: [], truth: 'false', truth_revealed_at: { episode: 'S01E08', t: null } }),
      base('cl_rej', 110, { status: 'rejected', type: 'stated', statement: 'r', speaker_id: null, about_event_ids: [], truth: 'true', truth_revealed_at: R(110) }),
    ],
    links: [
      base('ln_001', 120, { type: 'causes', from: 'ev_001', to: 'cl_001' }),
      base('ln_002', 120, { type: 'causes', from: 'ev_001', to: 'cl_002' }),
      base('ln_003', 120, { type: 'causes', from: 'ev_001', to: 'cl_rej' }),
    ],
    beliefs: [
      base('bf_001', 125, { character_id: 'c', claim_id: 'cl_001', attitude: 'knows', via: 'saw', from_event_id: 'ev_001' }),
      base('bf_002', 125, { character_id: 'c', claim_id: 'cl_002', attitude: 'knows', via: 'saw', from_event_id: 'ev_001' }),
    ],
    questions: [
      { id: 'q_001', status: 'approved', source: 'legacy', evidence: [], question: 'q?', related_event_ids: [],
        status_timeline: [{ from: R(100), status: 'open', evidence_claim_ids: [] }, { from: R(350), status: 'answered', evidence_claim_ids: ['cl_001'] }] },
    ],
    character_overlays: [
      { id: 'ov_001', ref: 'c', revealed_at: R(100), triggered_by_event_id: 'ev_001' },
      { id: 'ov_002', ref: 'c', revealed_at: R(500), triggered_by_event_id: 'ev_002' },
    ],
  };
}
const cur = (t, extra = {}) => ({ show_id: 'show', video_id: 'v1', episode: 'S01E05', cursorTime: t, ...extra });
const ids = (a) => a.map(x => x.id);

test('null cursor and other video yield empty', () => {
  const doc = makeDoc();
  for (const c of [null, cur(9999, { video_id: 'other' }), cur(9999, { show_id: 'x' })]) {
    const r = getNarrativeAt('v1', c, { doc });
    for (const k of ['events', 'claims', 'links', 'beliefs', 'questions', 'overlays']) assert.deepEqual(r[k], [], k);
  }
});

test('earlier episode cursor sees nothing from later episode doc', () => {
  const r = getNarrativeAt('v1', cur(9999, { episode: 'S01E04' }), { doc: makeDoc() });
  assert.deepEqual(r.events, []);
});

test('summary hidden until event end; unrevealed claim hidden; input not mutated', () => {
  const doc = makeDoc();
  const r = getNarrativeAt('v1', cur(150), { doc });
  assert.deepEqual(ids(r.events), ['ev_001']);
  assert.equal(r.events[0].summary, null);
  assert.ok(!ids(r.claims).includes('cl_002'));
  assert.equal(doc.events[0].summary, 'first');
  assert.equal(getNarrativeAt('v1', cur(250), { doc }).events[0].summary, 'first');
});

test('story_order gated by story_order_revealed_at', () => {
  const doc = makeDoc();
  const ev2 = (t) => getNarrativeAt('v1', cur(t), { doc }).events.find(e => e.id === 'ev_002');
  assert.equal(ev2(350).story_order, null);
  assert.equal(ev2(390).story_order, 1);
  assert.equal(doc.events[1].story_order, 1);
  assert.equal(getNarrativeAt('v1', cur(250), { doc }).events[0].story_order, null);
});

test('future-episode truth is unknown', () => {
  const doc = makeDoc();
  const c = getNarrativeAt('v1', cur(9000), { doc }).claims.find(x => x.id === 'cl_003');
  assert.equal(c.truth, 'unknown');
  assert.equal(doc.claims[2].truth, 'false');
  assert.equal(getNarrativeAt('v1', cur(9000), { doc }).claims.find(x => x.id === 'cl_001').truth, 'true');
});

test('links require both ends visible and non-rejected', () => {
  const doc = makeDoc();
  assert.deepEqual(ids(getNarrativeAt('v1', cur(150), { doc }).links), ['ln_001']);
  assert.deepEqual(ids(getNarrativeAt('v1', cur(170), { doc }).links), ['ln_001', 'ln_002']);
});

test('beliefs require visible claim', () => {
  const doc = makeDoc();
  assert.deepEqual(ids(getNarrativeAt('v1', cur(150), { doc }).beliefs), ['bf_001']);
});

test('question status follows timeline', () => {
  const doc = makeDoc();
  assert.equal(getNarrativeAt('v1', cur(200), { doc }).questions[0].status, 'open');
  const q = getNarrativeAt('v1', cur(360), { doc }).questions[0];
  assert.equal(q.status, 'answered');
  assert.deepEqual(q.evidence_claim_ids, ['cl_001']);
  assert.deepEqual(getNarrativeAt('v1', cur(50), { doc }).questions, []);
});

test('overlays filtered by revealed_at; missing doc gives empty', () => {
  assert.deepEqual(ids(getNarrativeAt('v1', cur(200), { doc: makeDoc() }).overlays), ['ov_001']);
  assert.deepEqual(getNarrativeAt('v1', cur(200), { doc: null }).events, []);
});

test('null revealed_at.t is not treated as baseline', () => {
  const doc = makeDoc();
  doc.events[0].revealed_at.t = null;
  assert.deepEqual(getNarrativeAt('v1', cur(0), { doc }).events, []);
});

test('question hides future timeline and unrevealed claim ids', () => {
  const doc = makeDoc();
  doc.questions[0].related_event_ids = ['ev_001', 'ev_002'];
  doc.questions[0].status_timeline[0].evidence_claim_ids = ['cl_late'];
  doc.claims.push(base('cl_late', 500, { type: 'stated', statement: 'z', speaker_id: null, about_event_ids: [], truth: 'true', truth_revealed_at: R(500) }));
  const q = getNarrativeAt('v1', cur(200), { doc }).questions[0];
  assert.equal(q.status, 'open');
  assert.ok(!JSON.stringify(q).includes('"from":{"episode":"S01E05","t":350}'));
  assert.equal(q.status_timeline.length, 1);
  assert.ok(!JSON.stringify(q).includes('cl_001'));
  assert.ok(!JSON.stringify(q).includes('cl_late'));
  assert.deepEqual(q.related_event_ids, ['ev_001']);
});

test('evidence and legacy_refs gated by reached time', () => {
  const doc = makeDoc();
  const ev = (st, en) => ({ kind: 'subtitle', source_id: 'v1', scene_id: null, start_time: st, end_time: en, quote: 'q' + en });
  doc.events[0].evidence = [ev(100, 140), ev(150, 190)];
  doc.events[0].legacy_refs = ['beat_x'];
  doc.claims[1].evidence = [ev(160, 165), ev(170, 300)];
  const mid = getNarrativeAt('v1', cur(145), { doc });
  assert.deepEqual(mid.events[0].evidence.map(x => x.end_time), [140]);
  assert.equal(mid.events[0].legacy_refs, null);
  const late = getNarrativeAt('v1', cur(250), { doc });
  assert.equal(late.events[0].evidence.length, 2);
  assert.deepEqual(late.events[0].legacy_refs, ['beat_x']);
  assert.deepEqual(late.claims.find(c => c.id === 'cl_002').evidence.map(x => x.end_time), [165]);
  assert.equal(doc.events[0].evidence.length, 2);
});

test('null-t reveal point reached only for strictly earlier episode', () => {
  const doc = makeDoc();
  doc.claims[2].truth_revealed_at = { episode: 'S01E05', t: null };
  const truth = (c) => getNarrativeAt('v1', c, { doc }).claims.find(x => x.id === 'cl_003').truth;
  assert.equal(truth(cur(3500)), 'unknown');
  doc.claims[2].truth_revealed_at = { episode: 'S01E04', t: null };
  assert.equal(truth(cur(3500)), 'false');
  doc.events[1].story_order_revealed_at = { episode: 'S01E05', t: null };
  assert.equal(getNarrativeAt('v1', cur(3500), { doc }).events.find(e => e.id === 'ev_002').story_order, null);
});

// ---- final review fixes (I3, belief evidence)
test('I3 model event title hidden until event end like summary', () => {
  const doc = makeDoc();
  doc.events[0].title = 'TITLE';
  assert.equal(getNarrativeAt('v1', cur(150), { doc }).events[0].title, null);
  assert.equal(getNarrativeAt('v1', cur(250), { doc }).events[0].title, 'TITLE');
  assert.equal(doc.events[0].title, 'TITLE');
});

test('belief evidence gated by reached time', () => {
  const doc = makeDoc();
  doc.beliefs[0].evidence = [
    { kind: 'subtitle', scene_id: 's', start: 110, end: 125, quote: 'x', precision: 'exact' },
    { kind: 'subtitle', scene_id: 's', start: 180, end: 190, quote: 'y', precision: 'exact' },
  ];
  const b = getNarrativeAt('v1', cur(150), { doc }).beliefs.find(x => x.id === 'bf_001');
  assert.deepEqual(b.evidence.map(e => e.quote), ['x']);
  assert.equal(doc.beliefs[0].evidence.length, 2);
});
