const test = require('node:test');
const assert = require('node:assert/strict');
const {
  proposeGapEvents, buildExtractionInput, acceptExtraction, extractionSystemPrompt,
} = require('../lib/narrative-extract');

const scene = (id, start, end, chars = [], extra = {}) => ({
  scene_id: id, start_time: start, end_time: end,
  characters: chars.map(c => ({ id: c })),
  plot: { fact: `fact ${id}` }, tags: [], ...extra,
});

// ---- proposeGapEvents

function gapFixture() {
  const scenes = [
    scene('s01', 0, 10, ['a'], { tags: ['片头', '字幕'] }), // title card: skipped
    scene('s02', 10, 60, ['a']),
    scene('s03', 60, 110, ['a', 'b']),
    scene('s04', 110, 170, ['b']), // would push s02..s04 past 120s
    scene('s05', 170, 200, ['c']), // covered by ev_001
    scene('s06', 200, 230, ['c']),
    scene('s07', 230, 240, ['d']), // no overlap with s06 -> new segment
    scene('s08', 240, 300, ['d']), // covered by ev_002
    scene('s09', 300, 320, []),
    scene('s10', 320, 330, []), // character-less scenes merge with their neighbour
    scene('s11', 330, 400, ['e']), // covered by ev_003
    scene('s12', 400, 420, ['e']),
  ];
  const events = [
    { id: 'ev_001', scene_ids: ['s05'], start: 170, end: 200 },
    { id: 'ev_002', scene_ids: ['s08'], start: 240, end: 300 },
    { id: 'ev_003', scene_ids: ['s11'], start: 330, end: 400 },
  ];
  return { sceneKb: { scenes }, events };
}

test('proposeGapEvents: segments disjoint, avoid existing events, <=120s, skip title cards', () => {
  const { sceneKb, events } = gapFixture();
  const gaps = proposeGapEvents(sceneKb, events);
  assert.ok(gaps.length > 0);
  const covered = new Set(events.flatMap(e => e.scene_ids));
  const seen = new Set();
  for (const g of gaps) {
    assert.ok(g.end - g.start <= 120, `segment too long: ${g.start}-${g.end}`);
    for (const s of g.scene_ids) {
      assert.ok(!covered.has(s), `${s} is already covered`);
      assert.ok(!seen.has(s), `${s} appears twice`);
      seen.add(s);
    }
    for (const e of events) assert.ok(g.end <= e.start || g.start >= e.end, 'overlaps existing event');
  }
  const sorted = [...gaps].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].start >= sorted[i - 1].end, 'segments overlap');
  assert.ok(!seen.has('s01'), 'title card scene must be skipped');
  // s02+s03 merge (share a), s04 starts a new segment because of the 120s cap
  assert.deepEqual(gaps.map(g => g.scene_ids), [['s02', 's03'], ['s04'], ['s06'], ['s07'], ['s09', 's10'], ['s12']]);
  assert.deepEqual(gaps[0], { scene_ids: ['s02', 's03'], start: 10, end: 110 });
});

// ---- buildExtractionInput

test('buildExtractionInput: only in-window subtitles, only earlier prior claims', () => {
  const sceneKb = { scenes: [scene('s1', 300, 350, ['a']), scene('s2', 350, 400, ['x_unknown']), scene('s3', 400, 500, ['b'])] };
  const event = { id: 'ev_005', scene_ids: ['s1', 's2'], start: 300, end: 400, participants: [{ character_id: 'b', role: 'actor' }] };
  const srtLines = [
    { start: 290, end: 295, text: 'LINE BEFORE' },
    { start: 350, end: 352, text: 'LINE INSIDE' },
    { start: 410, end: 412, text: 'LINE AFTER' },
  ];
  const charDb = { characters: [{ character_id: 'a', display_name_zh: '甲' }, { character_id: 'b', display_name_zh: '乙' }] };
  const priorClaims = [
    { statement: 'EARLY CLAIM', event_start: 100, revealed_t: 120 },
    { statement: 'LATE CLAIM', event_start: 500, revealed_t: 510 },
  ];
  const { user, sceneIds, castIds } = buildExtractionInput({ event, sceneKb, srtLines, charDb, priorClaims });
  assert.match(user, /LINE INSIDE/);
  assert.doesNotMatch(user, /LINE BEFORE/);
  assert.doesNotMatch(user, /LINE AFTER/);
  assert.match(user, /EARLY CLAIM/);
  assert.doesNotMatch(user, /LATE CLAIM/);
  assert.match(user, /fact s1/);
  assert.doesNotMatch(user, /fact s3/);
  assert.match(user, /甲/);
  assert.deepEqual(sceneIds, ['s1', 's2']);
  assert.deepEqual(castIds.sort(), ['a', 'b']); // unknown id filtered, participant included
});

test('buildExtractionInput: prior claim revealed after this event start is excluded', () => {
  const sceneKb = { scenes: [scene('s1', 300, 400, ['a'])] };
  const event = { id: 'ev_006', scene_ids: ['s1'], start: 300, end: 400, participants: [] };
  const priorClaims = [{ statement: 'FROM OVERLAPPING PARENT', event_start: 200, revealed_t: 350 }];
  const { user } = buildExtractionInput({ event, sceneKb, srtLines: [], charDb: { characters: [] }, priorClaims });
  assert.doesNotMatch(user, /FROM OVERLAPPING PARENT/);
});

// ---- acceptExtraction

function counter() {
  const n = {};
  return (prefix) => { n[prefix] = (n[prefix] || 0) + 1; return `${prefix}_${String(n[prefix]).padStart(3, '0')}`; };
}
const ev = (sceneId, start, end, quote = 'q') => ({ scene_id: sceneId, start, end, quote, precision: 'exact' });

test('acceptExtraction: drops ungrounded entries, keeps the rest as proposed model records', () => {
  const event = { id: 'ev_020', scene_ids: ['s1', 's2'], start: 300, end: 400 };
  const raw = {
    claims: [
      { type: 'observed', statement: 'kept', speaker_id: null, evidence: [ev('s2', 360, 362, 'kept line here')], unconfirmed: null },
      { type: 'observed', statement: 'outside', speaker_id: null, evidence: [ev('s9', 500, 510)], unconfirmed: null },
      { type: 'inferred', statement: 'no evidence', speaker_id: null, evidence: [], unconfirmed: true },
    ],
    beliefs: [
      { character_id: 'stranger', claim_index: 0, attitude: 'knows', via: 'saw', evidence: [ev('s2', 360, 362)] },
      { character_id: 'a', claim_index: 0, attitude: 'suspects', via: 'saw', evidence: [ev('s2', 370, 371)] },
      { character_id: 'a', claim_index: 1, attitude: 'knows', via: 'saw', evidence: [ev('s2', 370, 371)] },
    ],
    questions: [{ question: 'why?', status: 'open', evidence_claim_indexes: [0, 1, 2, 7] }],
  };
  const srtLines = [{ start: 360, end: 362, text: 'Kept line here.' }];
  const out = acceptExtraction(raw, { event, castIds: ['a'], nextId: counter(), episode: 'S01E05', srtLines });
  assert.equal(out.claims.length, 1);
  assert.equal(out.beliefs.length, 1);
  assert.equal(out.questions.length, 1);
  const joined = out.dropped.join('\n');
  assert.match(joined, /stranger/);
  assert.match(joined, /s9/);
  assert.match(joined, /no evidence/i);
  assert.ok(out.dropped.length >= 4); // + belief pointing at dropped claim

  const [c] = out.claims;
  assert.equal(c.id, 'cl_001');
  assert.equal(c.status, 'proposed');
  assert.equal(c.source, 'model');
  assert.equal(c.truth, 'unknown');
  assert.equal(c.truth_revealed_at, null);
  assert.deepEqual(c.about_event_ids, ['ev_020']);
  assert.deepEqual(c.revealed_at, { episode: 'S01E05', t: 360 });
  assert.equal(c.evidence[0].scene_id, 's2');

  const [b] = out.beliefs;
  assert.equal(b.status, 'proposed');
  assert.equal(b.source, 'model');
  assert.equal(b.claim_id, 'cl_001');
  assert.equal(b.from_event_id, 'ev_020');
  assert.equal(b.revealed_at.t, 370);

  const [q] = out.questions;
  assert.equal(q.status, 'proposed');
  assert.equal(q.source, 'model');
  assert.deepEqual(q.related_event_ids, ['ev_020']);
  assert.deepEqual(q.status_timeline, [{ from: { episode: 'S01E05', t: 400 }, status: 'open', evidence_claim_ids: ['cl_001'] }]);
});

test('acceptExtraction: revealed_at never earlier than event start; times clamped into scene', () => {
  const event = { id: 'ev_021', scene_ids: ['s1', 's2'], start: 300, end: 400 };
  const scenes = [{ scene_id: 's1', start_time: 300, end_time: 350, plot: { fact: 'a man rides' } },
    { scene_id: 's2', start_time: 350, end_time: 400, plot: { fact: 'a woman speaks' } }];
  const raw = {
    claims: [
      { type: 'observed', statement: 'early time', speaker_id: null, evidence: [ev('s2', 100, 120, 'a woman speaks')], unconfirmed: null },
      { type: 'stated', statement: 'spoken', speaker_id: 'a', evidence: [ev('s1', 301, 302, 'Hello there')], unconfirmed: null },
      { type: 'stated', statement: 'unknown speaker', speaker_id: 'zz', evidence: [ev('s1', 301, 302)], unconfirmed: null },
    ],
    beliefs: [], questions: [],
  };
  const srtLines = [{ start: 380, end: 383, text: 'Hello there, cousin.' }];
  const out = acceptExtraction(raw, { event, castIds: ['a'], nextId: counter(), episode: 'S01E05', scenes, srtLines });
  assert.equal(out.claims.length, 2);
  const [c1, c2] = out.claims;
  assert.ok(c1.revealed_at.t >= 350, 'clamped to scene s2 start');
  assert.equal(c1.evidence[0].kind, 'knowledge_base');
  // subtitle match: time comes from the cue, scene follows the cue
  assert.equal(c2.evidence[0].kind, 'subtitle');
  assert.equal(c2.evidence[0].start, 380);
  assert.equal(c2.evidence[0].scene_id, 's2');
  assert.equal(c2.revealed_at.t, 380);
  assert.match(out.dropped.join('\n'), /zz/);
});

test('acceptExtraction: tolerates malformed raw output', () => {
  const event = { id: 'ev_022', scene_ids: ['s1'], start: 0, end: 10 };
  const out = acceptExtraction({ claims: 'nope', beliefs: null }, { event, castIds: [], nextId: counter(), episode: 'S01E05' });
  assert.deepEqual([out.claims, out.beliefs, out.questions], [[], [], []]);
});

// ---- fix round 1

test('proposeGapEvents: character-less scenes are absorbed into a neighbouring segment within maxSeconds', () => {
  const scenes = [
    scene('s1', 0, 10, ['a']),
    scene('s2', 10, 12, []), // absorbed into previous (s1)
    scene('s3', 12, 20, ['a']), // still shares 'a' with s1
    scene('s4', 20, 30, ['b']), // new segment
    scene('s5', 30, 200, []), // would exceed 120s with s4 -> own segment
    scene('s6', 200, 210, []), // s5 is already past the cap -> starts a new character-less segment
    scene('s7', 210, 212, []), // joins s6
    scene('s8', 212, 220, ['c']), // joins the character-less s6/s7 segment (next neighbour)
    scene('s9', 220, 230, ['d']), // no overlap with c -> new
  ];
  const gaps = proposeGapEvents({ scenes }, []);
  assert.deepEqual(gaps.map(g => g.scene_ids), [['s1', 's2', 's3'], ['s4'], ['s5'], ['s6', 's7', 's8'], ['s9']]);
  for (const g of gaps) assert.ok(g.end - g.start <= 120 || g.scene_ids.length === 1);
});

test('extraction system prompt carries no season-wide (later-episode) arc or group labels', () => {
  const system = extractionSystemPrompt({ showId: 'house-of-the-dragon', episode: 'S01E05' });
  assert.ok(system.length > 200);
  for (const label of ['时间跳跃后的家族裂痕', '继承争议转为战争', '阿莉森特与伊耿阵营']) {
    assert.ok(!system.includes(label), `prompt leaks later-arc label ${label}`);
  }
  assert.doesNotMatch(system, /"narrative_arcs"/);
});

test('R11: inferred claims and beliefs reveal at the latest evidence, observed at the earliest', () => {
  const event = { id: 'ev_030', scene_ids: ['s1', 's2'], start: 300, end: 400 };
  const scenes = [{ scene_id: 's1', start_time: 300, end_time: 320, plot: { fact: 'alpha scene' } },
    { scene_id: 's2', start_time: 380, end_time: 400, plot: { fact: 'beta scene' } }];
  const evid = [ev('s1', 300, 310, 'alpha scene'), ev('s2', 380, 390, 'beta scene')];
  const raw = {
    claims: [
      { type: 'inferred', statement: 'inf', speaker_id: null, evidence: evid, unconfirmed: true },
      { type: 'observed', statement: 'obs', speaker_id: null, evidence: evid, unconfirmed: null },
    ],
    beliefs: [{ character_id: 'a', claim_index: 1, attitude: 'knows', via: 'saw', evidence: evid }],
    questions: [],
  };
  const out = acceptExtraction(raw, { event, castIds: ['a'], nextId: counter(), episode: 'S01E05', scenes });
  const [inf, obs] = out.claims;
  assert.equal(inf.revealed_at.t, 380);
  assert.equal(obs.revealed_at.t, 300);
  assert.equal(out.beliefs[0].revealed_at.t, 380);
});

test('subtitle anchoring prefers a matching cue inside the cited scene', () => {
  const event = { id: 'ev_031', scene_ids: ['s1', 's2'], start: 300, end: 400 };
  const scenes = [{ scene_id: 's1', start_time: 300, end_time: 350, plot: { fact: 'x' } },
    { scene_id: 's2', start_time: 350, end_time: 400, plot: { fact: 'y' } }];
  const srtLines = [{ start: 305, end: 306, text: 'Cousin?' }, { start: 360, end: 361, text: 'Cousin?' }];
  const raw = {
    claims: [
      { type: 'stated', statement: 'late', speaker_id: null, evidence: [ev('s2', 360, 361, 'Cousin?')], unconfirmed: null },
      { type: 'stated', statement: 'early', speaker_id: null, evidence: [ev('s1', 305, 306, 'Cousin?')], unconfirmed: null },
    ],
    beliefs: [], questions: [],
  };
  const out = acceptExtraction(raw, { event, castIds: [], nextId: counter(), episode: 'S01E05', scenes, srtLines });
  assert.equal(out.claims[0].evidence[0].start, 360);
  assert.equal(out.claims[0].evidence[0].scene_id, 's2');
  assert.equal(out.claims[0].revealed_at.t, 360);
  assert.equal(out.claims[1].evidence[0].start, 305);
});

// ---- final review fix I4: quote grounding + <=120s extraction windows
const { splitEventWindows } = require('../lib/narrative-extract');

test('I4 observed/stated/inferred claims need a quote matching a cue or the cited scene fact', () => {
  const event = { id: 'ev_040', scene_ids: ['s1', 's2'], start: 300, end: 400 };
  const scenes = [{ scene_id: 's1', start_time: 300, end_time: 350, plot: { fact: '奥托在雨中与女儿告别' } },
    { scene_id: 's2', start_time: 350, end_time: 400, plot: { fact: '国王独坐窗前' } }];
  const srtLines = [{ start: 360, end: 362, text: 'You will be queen.' }];
  const raw = {
    claims: [
      { type: 'observed', statement: 'fact quote', speaker_id: null, evidence: [ev('s1', 300, 310, '在雨中与女儿告别')], unconfirmed: null },
      { type: 'stated', statement: 'cue quote', speaker_id: null, evidence: [ev('s2', 360, 362, 'you will be queen')], unconfirmed: null },
      { type: 'observed', statement: 'no quote', speaker_id: null, evidence: [ev('s1', 300, 310, null)], unconfirmed: null },
      { type: 'inferred', statement: 'made-up quote', speaker_id: null, evidence: [ev('s2', 350, 360, '国王已经病入膏肓')], unconfirmed: true },
      { type: 'inferred', statement: 'one of two ungrounded', speaker_id: null,
        evidence: [ev('s1', 300, 310, '与女儿告别'), ev('s2', 350, 360, 'xx')], unconfirmed: true },
      { type: 'world_rule', statement: 'rule', speaker_id: null, evidence: [ev('s2', 350, 360, null)], unconfirmed: null },
    ],
    beliefs: [], questions: [],
  };
  const out = acceptExtraction(raw, { event, castIds: [], nextId: counter(), episode: 'S01E05', scenes, srtLines });
  assert.deepEqual(out.claims.map(c => c.statement), ['fact quote', 'cue quote', 'rule']);
  assert.equal(out.claims[0].evidence[0].quote, '在雨中与女儿告别');
  assert.equal(out.claims[1].evidence[0].kind, 'subtitle');
  assert.equal(out.claims[2].evidence[0].quote, null); // world_rule keeps scene-level evidence
  for (const tag of ['claim[2]', 'claim[3]', 'claim[4]']) {
    assert.ok(out.dropped.some(d => d.startsWith(tag) && d.includes('no matching quote')), tag);
  }
});

test('I4 splitEventWindows: <=120s windows of consecutive scenes, same parent id', () => {
  const sceneKb = { scenes: [
    scene('s1', 0, 50, ['a']), scene('s2', 50, 100, ['a']), scene('s3', 100, 130, ['b']),
    scene('s4', 130, 400, ['b']), scene('s5', 400, 420, ['c']), scene('s9', 420, 500, ['z']),
  ] };
  const event = { id: 'ev_050', scene_ids: ['s1', 's2', 's3', 's4', 's5'], start: 0, end: 420, participants: [{ character_id: 'a', role: 'actor' }] };
  const wins = splitEventWindows(event, sceneKb);
  assert.deepEqual(wins.map(w => w.scene_ids), [['s1', 's2'], ['s3'], ['s4'], ['s5']]);
  assert.deepEqual(wins.map(w => [w.start, w.end]), [[0, 100], [100, 130], [130, 400], [400, 420]]);
  for (const w of wins) {
    assert.equal(w.id, 'ev_050');
    assert.deepEqual(w.participants, event.participants);
    assert.ok(w.end - w.start <= 120 || w.scene_ids.length === 1);
  }
  const short = { id: 'ev_051', scene_ids: ['s1', 's2'], start: 0, end: 100, participants: [] };
  assert.deepEqual(splitEventWindows(short, sceneKb), [short]);
});

test('I4 claims extracted in a window stay about the parent event and anchor inside the window', () => {
  const sceneKb = { scenes: [
    { scene_id: 's1', start_time: 0, end_time: 100, plot: { fact: '甲在城门口等待' }, characters: [] },
    { scene_id: 's2', start_time: 100, end_time: 200, plot: { fact: '乙骑马离开城门' }, characters: [] },
  ] };
  const parent = { id: 'ev_060', scene_ids: ['s1', 's2'], start: 0, end: 200, participants: [] };
  const [w1, w2] = splitEventWindows(parent, sceneKb);
  const raw = { claims: [
    { type: 'observed', statement: 'in window', speaker_id: null, evidence: [ev('s2', 100, 110, '骑马离开城门')], unconfirmed: null },
    { type: 'observed', statement: 'other window', speaker_id: null, evidence: [ev('s1', 0, 10, '在城门口等待')], unconfirmed: null },
  ], beliefs: [], questions: [{ question: 'where?', status: 'open', evidence_claim_indexes: [0] }] };
  const out = acceptExtraction(raw, { event: w2, castIds: [], nextId: counter(), episode: 'S01E05', scenes: sceneKb.scenes });
  assert.deepEqual(out.claims.map(c => c.statement), ['in window']);
  assert.deepEqual(out.claims[0].about_event_ids, ['ev_060']);
  assert.equal(out.claims[0].revealed_at.t, 100);
  assert.deepEqual(out.questions[0].status_timeline[0].from, { episode: 'S01E05', t: 200 });
  assert.equal(w1.end, 100);
});
