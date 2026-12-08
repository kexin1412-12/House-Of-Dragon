const test = require('node:test');
const assert = require('node:assert/strict');
const { planSegments, cuesForSegment, nextRollingSegment } = require('../lib/seed/segments');
const { buildRoster } = require('../lib/seed/roster');
const {
  absolutizeSegment, mergeAcrossSegments, mapOldScenes, recheckOldCharacters, buildSceneKb, matchCue,
} = require('../lib/seed/merge');
const { VIDEO_FACTS_SCHEMA } = require('../lib/seed/video-pass');

test('planSegments covers the episode, respects bounds, never cuts inside a line', () => {
  const cues = [];
  for (let t = 0; t < 1200; t += 7) cues.push({ start: t, end: t + 5, text: 'x' });
  const shotBounds = [];
  for (let t = 0; t < 1200; t += 13) shotBounds.push(t);
  const segs = planSegments({ duration: 1200, cues, shotBounds, target: 360, minLen: 240, maxLen: 480 });
  assert.equal(segs[0].start, 0);
  assert.equal(segs[segs.length - 1].end, 1200);
  for (let i = 0; i < segs.length; i++) {
    if (i) assert.equal(segs[i].start, segs[i - 1].end);
    if (i < segs.length - 1) {
      const len = segs[i].end - segs[i].start;
      assert.ok(len >= 240 && len <= 480, `len ${len}`);
      const cut = segs[i].end;
      assert.ok(!cues.some(c => c.start < cut && c.end > cut), `cut ${cut} inside a line`);
      assert.ok(shotBounds.includes(cut));
    }
  }
});

test('cuesForSegment re-times cues and keeps the source index', () => {
  const cues = [{ start: 5, end: 8, text: 'a' }, { start: 99, end: 103, text: 'b' }, { start: 200, end: 201, text: 'c' }];
  const out = cuesForSegment(cues, { start: 100, end: 200 });
  assert.deepEqual(out, [{ srt_index: 1, start: 0, end: 3, text: 'b' }]);
});

test('buildRoster keeps only characters active at the episode and rejects stray aliases', () => {
  const charDb = {
    characters: [
      { character_id: 'a', display_name_zh: '甲', canonical_name: 'A', actor_versions: [{ actor_name: 'X', active_range: { from: 'S01E01', to: 'S01E05' } }] },
      { character_id: 'b', display_name_zh: '乙', canonical_name: 'B', actor_versions: [{ actor_name: 'Y', active_range: { from: 'S01E06', to: null } }] },
    ],
  };
  const roster = buildRoster(charDb, { episode: 'S01E05', aliases: { a: ['阿甲'] } });
  assert.deepEqual(roster.map(r => r.id), ['a']);
  assert.deepEqual(roster[0].aliases, ['阿甲']);
  assert.throws(() => buildRoster(charDb, { episode: 'S01E05', aliases: { b: ['乙'] } }), /not in roster/);
});

const scene = (over) => ({
  local_id: 'A', start: 0, end: 10, type: 'story', continues_from_previous: false, continues_to_next: false,
  boundary_reason: 'r', title: 't', location: '红堡大厅', dramatic_goal: null, conflict: null,
  plot_fact: 'f', plot_reading: 'r', narrative: { phase: 'setup', importance: 0.5, tension: 0.5, role: 'x' },
  characters: [], key_dialogue: [], shot: { framing: '中景', camera: '', light: '', intent: '', emotion: '', editing_pattern: '' },
  shots: [], visual_evidence: [], knowledge_cues: [], tags: [], ...over,
});

test('absolutizeSegment shifts time, repairs coverage, maps unknown / invalid ids, keeps voice separate', () => {
  const issues = [];
  const cues = [{ start: 105, end: 107, text: '早上好，雷娅夫人' }];
  const data = {
    scenes: [
      scene({
        local_id: 'A', start: 2, end: 30,
        characters: [
          { id: 'rhea_royce', on_screen: [[3, 9]], voice_only: [[10, 12]], evidence: ['face'], confidence: 'high', role_in_scene: 'main', action: null, emotion: null, note: null },
          { id: 'unknown_1', on_screen: [[4, 6]], voice_only: [], evidence: ['context'], confidence: 'low', role_in_scene: 'supporting', action: null, emotion: null, note: '仆人' },
          { id: 'made_up_guy', on_screen: [[4, 6]], voice_only: [], evidence: ['face'], confidence: 'medium', role_in_scene: 'supporting', action: null, emotion: null, note: null },
        ],
        key_dialogue: [
          { srt_index: 0, t: 5, speaker_id: 'daemon_targaryen', line: '早上好,雷娅夫人', speaker_basis: 'voice' },
          { srt_index: null, t: 6, speaker_id: null, line: '字幕里没有这句', speaker_basis: 'unknown' },
        ],
      }),
      scene({ local_id: 'B', start: 35, end: 50 }),
    ],
  };
  const out = absolutizeSegment(data, { index: 2, start: 100, end: 160 }, {
    rosterIds: new Set(['rhea_royce', 'daemon_targaryen']), cues, fps: 1, issues,
  });
  assert.equal(out[0].start, 100);
  assert.equal(out[0].end, out[1].start);
  assert.equal(out[1].end, 160);
  const rhea = out[0].characters.find(c => c.id === 'rhea_royce');
  assert.deepEqual(rhea.on_screen, [[103, 109]]);
  assert.deepEqual(rhea.voice_only, [[110, 112]]);
  assert.equal(rhea.interval_precision_sec, 1);
  const ids = out[0].characters.map(c => c.id);
  assert.ok(ids.includes('unknown_s2_1') && ids.includes('unknown_s2_2'));
  assert.equal(out[0].key_dialogue.length, 1);
  assert.equal(out[0].key_dialogue[0].line, '早上好，雷娅夫人');
  const kinds = issues.map(i => i.kind);
  for (const k of ['invalid_character_id', 'dialogue_not_in_subtitles', 'coverage_gap', 'coverage_tail']) assert.ok(kinds.includes(k), k);
});

test('a two-speaker cue credits only the quoted half', () => {
  const issues = [];
  const cues = [{ start: 10, end: 13, text: '- 你今天要捕什么?兔子吗?\n- 鹿' }];
  const data = { scenes: [scene({ start: 0, end: 20, key_dialogue: [{ srt_index: 0, t: 12, speaker_id: 'rhea_royce', line: '鹿', speaker_basis: 'voice' }] })] };
  const out = absolutizeSegment(data, { index: 1, start: 0, end: 20 }, { rosterIds: new Set(['rhea_royce']), cues, fps: 1, issues });
  assert.equal(out[0].key_dialogue[0].line, '鹿');
  assert.equal(out[0].key_dialogue[0].cue_text, cues[0].text);
});

test('matchCue refuses a line far from its claimed time', () => {
  const cues = [{ start: 500, end: 502, text: '同心' }];
  assert.equal(matchCue({ srt_index: null, line: '同心' }, { cues, absT: 100 }), null);
  assert.equal(matchCue({ srt_index: null, line: '同心' }, { cues, absT: 505 }).index, 0);
});

const abs = (over) => ({
  segment: 1, local_id: 'Z', start: 0, end: 10, type: 'story', continues_from_previous: false, continues_to_next: false,
  location: '龙石岛', characters: [], key_dialogue: [], shots: [], visual_evidence: [], knowledge_cues: [], tags: [], ...over,
});
const ch = (id) => ({ id, on_screen: [[0, 1]], voice_only: [], evidence: ['face'], role_in_scene: 'main' });

test('mergeAcrossSegments joins only with both flags + same place + shared cast', () => {
  const issues = [];
  const merged = mergeAcrossSegments([
    [abs({ segment: 1, local_id: 'A', end: 100, continues_to_next: true, characters: [ch('a'), ch('b')] })],
    [abs({ segment: 2, local_id: 'A', start: 100, end: 150, continues_from_previous: true, location: '龙石岛大厅', characters: [ch('a'), ch('b')] }),
      abs({ segment: 2, local_id: 'B', start: 150, end: 200, continues_to_next: true, characters: [ch('a')] })],
    [abs({ segment: 3, local_id: 'A', start: 200, end: 260, continues_from_previous: true, location: '君临', characters: [ch('c')] })],
  ], { issues });
  assert.equal(merged.length, 3);
  assert.equal(merged[0].end, 150);
  assert.deepEqual(merged[0].joined_from, ['seg1/A', 'seg2/A']);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, 'cross_segment_join_rejected');
});

test('mapOldScenes and recheckOldCharacters', () => {
  const oldScenes = [
    { scene_id: 's01', start_time: 0, end_time: 5, characters: [{ id: 'otto_hightower' }] },
    { scene_id: 's02', start_time: 5, end_time: 30, characters: [] },
  ];
  const newScenes = [
    { scene_id: 's001', start_time: 0, end_time: 20, characters: [{ id: 'rhea_royce', on_screen: [[1, 3]] }] },
    { scene_id: 's002', start_time: 20, end_time: 40, characters: [] },
  ];
  const { oldToNew, newToOld } = mapOldScenes(oldScenes, newScenes);
  assert.deepEqual(oldToNew, { s01: 's001', s02: 's001' });
  assert.deepEqual(newToOld.s002, []);
  const rows = recheckOldCharacters(oldScenes, newScenes);
  assert.deepEqual(rows[0].old_only, ['otto_hightower']);
  assert.deepEqual(rows[0].new_only, ['rhea_royce']);
});

test('buildSceneKb numbers scenes and attaches subtitles by overlap', () => {
  const kb = buildSceneKb([abs({ start: 0, end: 10, title: 't', narrative: null, shot: {} }), abs({ start: 10, end: 20, title: 'u', narrative: null, shot: {} })], {
    meta: { video_id: 'v', title: 'T', show_id: 'show', episode: 'S01E05', duration: 20, model: 'm' },
    cues: [{ start: 9, end: 11, text: 'x' }],
  });
  assert.deepEqual(kb.scenes.map(s => s.scene_id), ['s001', 's002']);
  assert.equal(kb.scenes[0].subtitles.length, 1);
  assert.equal(kb.scenes[1].subtitles.length, 1);
  assert.equal(kb.season, 1);
  assert.deepEqual(kb.episode_map, [{ from_scene: 's001', to_scene: 's002', episode: 'S01E05' }]);
});

test('VIDEO_FACTS_SCHEMA is strict-mode clean (every object closed, every key required)', () => {
  const walk = (s, where) => {
    if (s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object'))) {
      assert.equal(s.additionalProperties, false, where);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), where);
      for (const [k, v] of Object.entries(s.properties)) walk(v, `${where}.${k}`);
    }
    if (s.items) walk(s.items, `${where}[]`);
  };
  walk(VIDEO_FACTS_SCHEMA, 'root');
});

const K = require('../lib/seed/knowledge');
const kbFixture = () => ({
  scenes: [
    { scene_id: 's001', start_time: 0, end_time: 50, scene_type: 'story', keyframe: 'k1', title: 'a', location: 'x', plot: { fact: 'f', reading: 'r' },
      characters: [], key_dialogue: [], visual_evidence: [{ t: 20, kind: 'prop', description: '弓' }], knowledge_cues: [], foreshadow: { is_setup_for: [], is_payoff_of: [], setup_hint: null } },
    { scene_id: 's002', start_time: 50, end_time: 100, scene_type: 'story', keyframe: 'k2', title: 'b', location: 'y', plot: { fact: 'f', reading: 'r' },
      characters: [], key_dialogue: [], visual_evidence: [], knowledge_cues: [], foreshadow: { is_setup_for: [], is_payoff_of: [], setup_hint: null } },
  ],
});
const meta = { video_id: 'v', show_id: 'show', episode: 'S01E05' };

test('storyline times come from scenes; bad relations and backward foreshadow are rejected', () => {
  const issues = [];
  const kb = kbFixture();
  const doc = K.assembleStoryline({
    nodes: [
      { node_id: 'n_b', title: 'B', scene_ids: ['s002'], track: 'main', narrative_function: '推进', summary: 's', impact: 'i' },
      { node_id: 'n_a', title: 'A', scene_ids: ['s001', 'sXXX'], track: 'main', narrative_function: '开端', summary: 's', impact: 'i' },
    ],
    side_tracks: [],
    relations: [{ from_node_id: 'n_a', to_node_id: 'n_b', type: 'causes', evidence: 'e' }, { from_node_id: 'n_a', to_node_id: 'n_zz', type: 'causes', evidence: 'e' }],
  }, { sceneKb: kb, meta, issues });
  assert.deepEqual(doc.nodes.map(n => [n.node_id, n.start_time, n.end_time]), [['n_a', 0, 50], ['n_b', 50, 100]]);
  assert.deepEqual(doc.nodes[0].related_node_ids, ['n_b']);
  K.applyForeshadow(kb, [
    { setup_scene_id: 's001', payoff_scene_id: 's002', what: 'w', setup_hint: 'h' },
    { setup_scene_id: 's002', payoff_scene_id: 's001', what: 'w', setup_hint: 'h' },
  ], { issues });
  assert.deepEqual(kb.scenes[0].foreshadow.is_setup_for, [{ target_scene: 's002', what: 'w' }]);
  assert.deepEqual(kb.scenes[1].foreshadow.is_payoff_of, ['s001']);
  assert.deepEqual(issues.map(i => i.kind).sort(), ['foreshadow_rejected', 'storyline_bad_relation', 'storyline_unknown_scene']);
});

test('stance trigger fires at scene end; speculation only for non-canonical options', () => {
  const issues = [];
  const doc = K.assembleStance({ triggers: [{
    trigger_id: 't1', scene_id: 's001', type: 'judgment', scene_label: 'l', headline: 'h', prompt_lines: ['a', 'b'],
    options: [{ id: 'yes', label: 'Y', inner_voice: 'v', is_canonical: true }, { id: 'no', label: 'N', inner_voice: 'v', is_canonical: false }],
    convergence_hint: 'c', speculation_by_option: [{ option_id: 'yes', text: 'x' }, { option_id: 'no', text: 'y' }],
  }] }, { sceneKb: kbFixture(), meta, issues });
  assert.equal(doc.triggers[0].timestamp, 50);
  assert.deepEqual(doc.triggers[0].speculation.by_option, { no: 'y' });
  assert.equal(doc.triggers[0].options[1].is_canonical, undefined);
});

test('symbols without nearby visual evidence go to recheck', () => {
  const issues = [];
  const sym = (over) => ({ scene_id: 's001', symbol_id: 'bow', category: 'prop', evidence_t: 21, evidence_in_frame: 'e', meaning_zh: 'm', viewer_takeaway: 'v', deep_reading: 'd', confidence: 'high', ...over });
  const { grounded, toCheck } = K.groundSymbols({ symbols: [sym(), sym({ evidence_t: 40 }), sym({ scene_id: 's002', evidence_t: 70 }), sym({ scene_id: 'nope' })] }, { sceneKb: kbFixture(), issues });
  assert.equal(grounded.length, 1);
  assert.equal(toCheck.length, 2);
  assert.equal(issues[0].kind, 'symbol_unknown_scene');
});

test('riffs must anchor to a real cue inside the scene and quote the highlight verbatim', () => {
  const issues = [];
  const cues = [{ start: 10, end: 12, text: '我是一无所有之王' }];
  const base = { riff_id: 'r', scene_id: 's001', srt_index: 0, speaker_id: null, tags: ['a', 'b', 'c'], tier2_punch: 'p', why_meme: 'w', background: [], why_it_matters_now: 'n' };
  const doc = K.assembleRiffs({ riffs: [{ ...base, highlight: '一无所有' }, { ...base, riff_id: 'r2', highlight: '编造的词' }, { ...base, riff_id: 'r3', scene_id: 's002', highlight: '一无所有' }] },
    { sceneKb: kbFixture(), cues, nameOf: x => x, enNameOf: () => null, meta, issues });
  assert.equal(doc.riffs.length, 1);
  assert.equal(doc.riffs[0].anchor.subtitle_zh, '我是一无所有之王');
  assert.equal(doc.riffs[0].social, null);
  assert.deepEqual(issues.map(i => i.kind).sort(), ['riff_bad_anchor', 'riff_highlight_not_in_line']);
});

test('knowledge schemas are strict-mode clean', () => {
  const walk = (s, where) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false, where);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), where);
      for (const [k, v] of Object.entries(s.properties)) walk(v, `${where}.${k}`);
    }
    if (s.items) walk(s.items, `${where}[]`);
  };
  for (const [n, s] of Object.entries({ STORYLINE: K.STORYLINE_SCHEMA, STANCE: K.STANCE_SCHEMA, SYMBOLS: K.SYMBOLS_SCHEMA, RIFFS: K.RIFFS_SCHEMA, RECHECK: K.RECHECK_SCHEMA })) walk(s, n);
});

test('rolling split re-watches an unfinished last scene, but only when that makes progress', () => {
  const o = { duration: 2000, cues: [], shotBounds: [], target: 300, minLen: 180, maxLen: 420 };
  const prev = { index: 5, start: 1000, end: 1400 };
  const a = nextRollingSegment(prev, { start: 250, continues_to_next: true }, o);
  assert.equal(a.keepUntil, 1250);
  assert.equal(a.next.start, 1250);
  assert.ok(a.next.end - a.next.start >= 180 && a.next.end - a.next.start <= 420);
  const b = nextRollingSegment(prev, { start: 10, continues_to_next: true }, o);
  assert.equal(b.keepUntil, null);
  assert.equal(b.next.start, 1400);
  const c = nextRollingSegment(prev, { start: 250, continues_to_next: false }, o);
  assert.equal(c.next.start, 1400);
  assert.equal(nextRollingSegment({ index: 9, start: 1700, end: 2000 }, null, o), null);
  const d = nextRollingSegment({ index: 6, start: 1500, end: 1800 }, { start: 100, continues_to_next: true }, o);
  assert.equal(d.next.end, 2000);
});

test('keep_until drops the tail scene a rolling successor re-watched', () => {
  const issues = [];
  const data = { scenes: [scene({ local_id: 'A', start: 0, end: 200 }), scene({ local_id: 'B', start: 200, end: 400, continues_to_next: true })] };
  const out = absolutizeSegment(data, { index: 5, start: 1000, end: 1400, keep_until: 1200 }, { rosterIds: new Set(), cues: [], fps: 1, issues });
  assert.deepEqual(out.map(s => [s.local_id, s.start, s.end]), [['A', 1000, 1200]]);
  assert.deepEqual(issues, []);
});

test('same place + same cast joins across a cut even without continuation flags', () => {
  const issues = [];
  const merged = mergeAcrossSegments([
    [abs({ segment: 5, local_id: 'D', start: 1280, end: 1358, location: '海边沙丘草丛', characters: [ch('laenor'), ch('joffrey')] })],
    [abs({ segment: 6, local_id: 'A', start: 1358, end: 1364, location: '海边沙丘草丛', characters: [ch('laenor'), ch('joffrey')] }),
      abs({ segment: 6, local_id: 'B', start: 1364, end: 1600, location: '船上', characters: [ch('rhaenyra')] })],
  ], { issues });
  assert.equal(merged.length, 2);
  assert.equal(merged[0].end, 1364);
  const empty = mergeAcrossSegments([[abs({ segment: 1, location: '片头' })], [abs({ segment: 2, start: 10, end: 20, location: '片头' })]], { issues: [] });
  assert.equal(empty.length, 2);
});

const ID = require('../lib/seed/identity');
test('identity: groups unknowns, keeps a name only when a subtitle carries it, rewrites ids', () => {
  const cues = [{ start: 118, end: 120, text: '- 早上好,雷娅夫人\n- 堂哥' }, { start: 900, end: 902, text: '杰森大人到' }];
  const ch2 = (id, iv, note) => ({ id, on_screen: [iv], voice_only: [], evidence: ['face'], confidence: 'medium', dramatic_position: 'supporting', note, action: null });
  const kb = { scenes: [
    { scene_id: 's003', start_time: 104, end_time: 133, title: 't', location: 'l', characters: [ch2('rhea_royce', [114, 132]), ch2('unknown_s1_1', [117, 132], '灰发男子')],
      key_dialogue: [{ srt_index: 0, speaker_id: 'unknown_s1_1', line: '早上好,雷娅夫人' }], visual_evidence: [], knowledge_cues: [] },
    { scene_id: 's020', start_time: 890, end_time: 950, title: 't', location: 'l', characters: [ch2('unknown_s4_1', [895, 940], '金发贵族'), ch2('unknown_s4_2', [895, 940], '士兵')],
      key_dialogue: [], visual_evidence: [{ t: 900, kind: 'costume', description: 'x', character_ids: ['unknown_s4_1'] }], knowledge_cues: [] },
  ] };
  const entries = ID.collectUnknowns(kb, cues);
  assert.equal(entries.length, 3);
  const { people, assign, issues } = ID.acceptIdentities({ people: [
    { person_key: 'rhea_cousin', entry_keys: ['s003:unknown_s1_1'], roster_id: null, name_zh: '杰洛', name_en: null, name_srt_index: 0, label_zh: '雷娅的堂兄', house: 'Royce', evidence: 'e', confidence: 'medium' },
    { person_key: 'jason', entry_keys: ['s020:unknown_s4_1'], roster_id: null, name_zh: '杰森', name_en: 'Jason', name_srt_index: 1, label_zh: '求婚的贵族', house: null, evidence: 'e', confidence: 'high' },
  ] }, { entries, cues, rosterIds: new Set(['rhea_royce']), episode: 'S01E05' });
  const cousin = people.find(p => p.character_id === 'guest_rhea_cousin');
  assert.equal(cousin.display_name_zh, null);
  assert.equal(cousin.label_zh, '雷娅的堂兄');
  const jason = people.find(p => p.character_id === 'guest_jason');
  assert.deepEqual(jason.name_revealed_at, { episode: 'S01E05', t: 900 });
  assert.ok(issues.some(i => i.kind === 'identity_name_not_in_subtitles'));
  assert.ok(issues.some(i => i.kind === 'identity_unresolved' && i.where === 's020:unknown_s4_2'));
  ID.applyIdentities(kb, assign);
  assert.equal(kb.scenes[0].characters[1].id, 'guest_rhea_cousin');
  assert.equal(kb.scenes[0].key_dialogue[0].speaker_id, 'guest_rhea_cousin');
  assert.deepEqual(kb.scenes[1].visual_evidence[0].character_ids, ['guest_jason']);
  assert.equal(kb.scenes[1].characters[1].id, 'unknown_s4_2');
});

test('IDENTITY_SCHEMA is strict-mode clean', () => {
  const walk = (s) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
      Object.values(s.properties).forEach(walk);
    }
    if (s.items) walk(s.items);
  };
  walk(ID.IDENTITY_SCHEMA);
});

test('a sub-5-second sliver in the same place is folded into the scene across the cut', () => {
  const issues = [];
  const merged = mergeAcrossSegments([
    [abs({ segment: 7, local_id: 'C', start: 1732, end: 1978.9, location: '红堡王后宫中起居室', characters: [ch('alicent'), ch('criston')] })],
    [abs({ segment: 8, local_id: 'A', start: 1978.9, end: 1979.8, location: '红堡王后宫中起居室', characters: [ch('alicent')] }),
      abs({ segment: 8, local_id: 'B', start: 1979.8, end: 2161, location: '红堡韦赛里斯寝宫', characters: [ch('viserys')] })],
  ], { issues });
  assert.deepEqual(merged.map(s => [s.start, s.end]), [[1732, 1979.8], [1979.8, 2161]]);
});

const VR = require('../lib/seed/visual-roles');
test('visual roles: reveal time waits for the line that explains it; bad refs are reported', () => {
  const sc = { scene_id: 's025', start_time: 2500, end_time: 2600, visual_evidence: [{ t: 2510, kind: 'costume', description: '绿裙' }, { t: 2520, kind: 'prop', description: '酒杯' }] };
  const cues = []; cues[7] = { start: 2552, end: 2556, text: '什么颜色的光芒' }; cues[9] = { start: 3000, end: 3001, text: 'x' };
  const issues = VR.acceptRoles({ details: [
    { index: 0, function: 'stance_signal', role: 'r', surface: 's', subtext: null, craft: null, character_ids: ['alicent', 'ghost'], basis: 'b', reveal_srt_index: 7, confidence: 'high' },
    { index: 5, function: 'atmosphere', role: 'r', surface: 's', subtext: null, craft: null, character_ids: [], basis: 'b', reveal_srt_index: null, confidence: 'low' },
  ] }, sc, { cues, knownIds: new Set(['alicent']) });
  assert.equal(sc.visual_evidence[0].role.meaning_revealed_at, 2552);
  assert.deepEqual(sc.visual_evidence[0].role.character_ids, ['alicent']);
  assert.deepEqual(issues.map(i => i.kind).sort(), ['role_bad_index', 'role_missing', 'role_unknown_character']);
  const kb = { scenes: [sc, { scene_id: 's035', start_time: 3300, end_time: 3400, visual_evidence: [{ t: 3310, kind: 'costume', description: '绿裙' }] }] };
  const { objects, issues: ti } = VR.acceptTracks({ objects: [
    { object_key: 'Green Dress', label_zh: '绿裙', kind: 'costume', appearances: [{ ref: 's035#0', change: 'b' }, { ref: 's025#0', change: 'a' }, { ref: 's099#0', change: 'x' }], arc: 'arc' },
    { object_key: 'cup', label_zh: '酒杯', kind: 'prop', appearances: [{ ref: 's025#1', change: 'a' }], arc: 'arc' },
  ] }, kb);
  assert.equal(objects.length, 1);
  assert.deepEqual(objects[0].appearances.map(a => a.scene_id), ['s025', 's035']);
  assert.equal(objects[0].arc_revealed_at, 3310);
  assert.equal(sc.visual_evidence[0].object_key, 'green_dress');
  assert.deepEqual(ti.map(i => i.kind).sort(), ['track_bad_ref', 'track_single_appearance']);
});

const { applyBeats } = require('../lib/seed/beats');
test('beats tile every story scene, snap to its edges, and reject a list that does not fit', () => {
  const kb = () => ({ scenes: [
    { scene_id: 's001', scene_type: 'title_sequence', start_time: 0, end_time: 104.5, characters: [] },
    { scene_id: 's002', scene_type: 'story', start_time: 104.5, end_time: 290.146, characters: [
      { id: 'rhea', on_screen: [[114, 250]] }, { id: 'daemon', on_screen: [[163, 250]] }] },
  ] });
  const doc = { source: 'claude_authored', beats: [
    { start: 180, end: 290, title: 'b', summary: 'y' }, { start: 105, end: 180, title: 'a', summary: 'x' }] };
  const a = kb();
  assert.equal(applyBeats(a, doc), 2);
  assert.deepEqual(a.scenes[1].beats.map(b => [b.beat_id, b.start_time, b.end_time, b.character_ids]),
    [['s002.b1', 104.5, 180, ['rhea', 'daemon']], ['s002.b2', 180, 290.146, ['rhea', 'daemon']]]);
  assert.equal(a.scenes[0].beats, undefined);
  assert.throws(() => applyBeats(kb(), { beats: [{ start: 105, end: 170, title: 'a', summary: 'x' }, { start: 180, end: 290, title: 'b', summary: 'y' }] }), /gap or overlap/);
  assert.throws(() => applyBeats(kb(), { beats: [{ start: 105, end: 200, title: 'a', summary: 'x' }] }), /last beat ends/);
  assert.throws(() => applyBeats(kb(), { beats: [...doc.beats, { start: 500, end: 600, title: 'z', summary: 'z' }] }), /fits no story scene/);
});

const NM = require('../lib/seed/names');
test('names: every entry must literally occur in its cited subtitle or on-screen text', () => {
  const cues = [{ start: 118, end: 120, text: '- 早上好,雷娅夫人\n- 堂哥' }, { start: 3089, end: 3092, text: '或者人称〝热吻骑士〞' }];
  const sceneKb = { scenes: [{ scene_id: 's010', visual_evidence: [{ t: 799, description: "画面叠加文字标注'科利斯·瓦列利安，海蛇、潮汛之主、潮头岛伯爵'" }] }] };
  const ids = new Set(['rhea', 'gerold', 'joffrey', 'corlys']);
  const ok = NM.verifyNames({
    standard: { rhea: { zh: '雷娅·罗伊斯', was: ['瑞亚'], quote: '早上好,雷娅夫人', t: 118 } },
    also_known_as: [
      { id: 'joffrey', text: '热吻骑士', kind: '外号', quote: '或者人称〝热吻骑士〞', t: 3089 },
      { id: 'corlys', text: '海蛇', kind: '外号', source: 'on_screen_text', quote: '海蛇、潮汛之主、潮头岛伯爵', t: 799 },
    ],
    address: [{ from: 'rhea', to: 'gerold', term: '堂哥', kind: '亲属称呼', quote: '堂哥', t: 118 }],
  }, { cues, sceneKb, characterIds: ids });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.address[0].evidence.srt_index, 0);
  const bad = NM.verifyNames({
    also_known_as: [
      { id: 'joffrey', text: '拥王者', kind: '外号', quote: '或者人称〝热吻骑士〞', t: 3089 },
      { id: 'corlys', text: '海蛇', kind: '外号', quote: '海蛇', t: 799 },
      { id: 'nobody', text: 'x', kind: '外号', quote: '堂哥', t: 118 },
    ],
    address: [{ from: 'gerold', to: 'rhea', term: '堂妹', quote: '早上好,雷娅夫人', t: 118 }],
  }, { cues, sceneKb, characterIds: ids });
  assert.equal(bad.errors.length, 4);
  assert.equal(bad.aka.length + bad.address.length, 0);
});

test('names: applied to the DB, aliases stay unambiguous, generated text is normalized but quotes are not', () => {
  const db = { characters: [
    { character_id: 'rhea', display_name_zh: '瑞亚·罗伊斯', tags: ['supporting'], aliases: [] },
    { character_id: 'viserys', display_name_zh: '韦赛里斯一世·坦格利安', tags: ['main'] },
  ], relationships: [{ timeline: [{ summary_zh: '戴蒙谋杀瑞亚', evidence_zh: 's10：瑞亚' }] }] };
  const ev = (t) => ({ source: 'subtitle', t, srt_index: 0, quote: 'q' });
  NM.applyNames(db, {
    standard: [{ id: 'rhea', zh: '雷娅·罗伊斯', was: ['蕾雅'], evidence: ev(118) }],
    aka: [{ id: 'rhea', text: '雷娅夫人', kind: '尊称', evidence: ev(118) }, { id: 'viserys', text: '国王陛下', kind: '尊称', evidence: ev(1983) }],
    address: [{ from: 'rhea', to: 'viserys', term: '陛下', kind: '尊称', evidence: ev(200) }],
  }, { episode: 'S01E05' });
  NM.applyNames(db, { standard: [], aka: [{ id: 'rhea', text: '雷娅夫人', kind: '尊称', evidence: ev(118) }], address: [{ from: 'rhea', to: 'viserys', term: '陛下', evidence: ev(200) }] }, { episode: 'S01E05' });
  const rhea = db.characters[0];
  assert.equal(rhea.display_name_zh, '雷娅·罗伊斯');
  assert.deepEqual(rhea.names.transliterations, ['蕾雅', '瑞亚']);
  assert.deepEqual(rhea.aliases, ['雷娅', '蕾雅', '瑞亚', '雷娅夫人']);
  assert.ok(!db.characters[1].aliases.includes('国王陛下'), 'a generic honorific is not an alias');
  assert.equal(rhea.names.also_known_as.length, 1);
  assert.equal(db.address_terms.length, 1);
  const doc = { plot: { fact: '瑞亚坠地，蕾雅不动' }, subtitles: [{ text: '瑞亚' }], evidence: [{ kind: 'subtitle', quote: '瑞亚' }, { kind: 'knowledge_base', quote: '瑞亚之死' }] };
  assert.equal(NM.normalizeNames(doc, NM.transliterationMap(db)), 2);
  assert.deepEqual(doc, { plot: { fact: '雷娅坠地，雷娅不动' }, subtitles: [{ text: '瑞亚' }], evidence: [{ kind: 'subtitle', quote: '瑞亚' }, { kind: 'knowledge_base', quote: '雷娅之死' }] });
  NM.normalizeNames(db, NM.transliterationMap(db));
  assert.equal(db.relationships[0].timeline[0].summary_zh, '戴蒙谋杀雷娅');
  assert.equal(db.relationships[0].timeline[0].evidence_zh, 's10：瑞亚');
});

test('name sheet only shows what has aired by the cursor', () => {
  const { nameSheet } = require('../lib/characters');
  const db = { characters: [
    { character_id: 'joffrey', display_name_zh: '乔佛里·隆莫斯', names: { also_known_as: [{ text: '热吻骑士', kind: '外号', first_at: { episode: 'S01E05', t: 3089 } }] } },
    { character_id: 'criston', display_name_zh: '克里斯顿·科尔', names: { also_known_as: [{ text: '克里斯顿爵士', kind: '尊称', first_at: { episode: 'S01E05', t: 1536 } }] } },
  ], address_terms: [{ from: 'joffrey', to: 'criston', term: '克里斯顿爵士', first_at: { episode: 'S01E05', t: 3096 } }] };
  assert.deepEqual(nameSheet(db, ['joffrey', 'criston'], null, 4000), []);
  assert.deepEqual(nameSheet(db, ['joffrey', 'criston'], 'S01E05', 2000), [{ character_id: 'criston', name: '克里斯顿·科尔', also_known_as: ['克里斯顿爵士'], called: [] }]);
  const late = nameSheet(db, ['joffrey', 'criston'], 'S01E05', 3100);
  assert.deepEqual(late[0].also_known_as, ['热吻骑士']);
  assert.deepEqual(late[1].called, [{ by: '乔佛里·隆莫斯', term: '克里斯顿爵士' }]);
  assert.equal(nameSheet(db, ['joffrey'], 'S01E06', 0)[0].also_known_as[0], '热吻骑士');
  assert.deepEqual(nameSheet(db, ['joffrey'], 'S01E04', 5000), []);
});

test('web names: need a URL and a quote, spellings join matching, nicknames stay match-only', () => {
  const db = { characters: [
    { character_id: 'daemon', display_name_zh: '戴蒙·坦格利安', aliases: ['戴蒙'] },
    { character_id: 'ormund', display_name_zh: '奥蒙德·海塔尔', aliases: [] },
    { character_id: 'vaemond', display_name_zh: '魏蒙德·瓦列利安', aliases: [] },
    { character_id: 'laena', display_name_zh: '兰娜尔·瓦列利安', aliases: [] },
  ] };
  const e = (text, kind, over) => ({ text, lang: 'zh', kind, applies_from: 'unknown', in_show: true, source_url: 'https://example.org/p', source_quote: `……${text}……`, ...over });
  const rep = NM.applyWebNames(db, { characters: {
    daemon: [e('丹蒙·坦格利安', 'transliteration'), e('浪荡王子', 'nickname'), e('拥王者', 'nickname', { source_quote: '没有这个词' }), e('黑心', 'nickname', { source_url: '' })],
    ormund: [e('蒙德·海塔尔', 'transliteration')],
    laena: [e('兰娜·瓦列利安', 'transliteration')],
    nobody: [e('x先生', 'nickname')],
  } });
  assert.equal(rep.kept, 4);
  assert.equal(rep.rejected.length, 3);
  const daemon = db.characters[0];
  assert.deepEqual(daemon.names.transliterations, ['丹蒙']);
  assert.ok(daemon.aliases.includes('丹蒙') && daemon.aliases.includes('丹蒙·坦格利安'));
  assert.deepEqual(daemon.match_terms, ['浪荡王子']);
  assert.ok(!daemon.aliases.includes('浪荡王子'), 'a web nickname is never an alias the model is shown');
  assert.deepEqual(db.characters[1].names.transliterations, [], '蒙德 is part of 魏蒙德');
  assert.deepEqual(db.characters[3].names.transliterations, [], '兰娜 is part of the standard 兰娜尔');
  const { nameSheet } = require('../lib/characters');
  assert.deepEqual(nameSheet(db, ['daemon'], 'S03E08', 9999), [], 'no first-aired time, so never on the name sheet');
});

test('a family-name spelling maps to the family name', () => {
  const db = { characters: [{ character_id: 'joffrey', display_name_zh: '乔弗里·朗茅斯', tags: ['supporting'] }] };
  NM.applyNames(db, { standard: [{ id: 'joffrey', zh: '乔佛里·隆莫斯', was: ['乔弗里'], family_was: { 朗茅斯: '隆莫斯' }, evidence: { source: 'subtitle', t: 1, srt_index: 0, quote: 'q' } }], aka: [], address: [] }, { episode: 'S01E05' });
  const doc = { a: '乔弗里·朗茅斯被打死' };
  NM.normalizeNames(doc, NM.transliterationMap(db));
  assert.equal(doc.a, '乔佛里·隆莫斯被打死');
});
