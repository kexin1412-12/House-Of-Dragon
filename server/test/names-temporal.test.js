const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../lib/names/temporal');

const at = (t, episode = 'S01E05') => ({ episode, t });
const db = () => ({
  characters: [
    { character_id: 'otto', display_name_zh: '奥托·海塔尔', state_timeline: [
      { from: 'S01E01', to: 'S01E05', title_zh: '御前首相' },
      { from: 'S01E05', to: null, title_zh: '前任御前首相', triggered_by_change: 'title_revoked', triggered_at_time: 362 }] },
    { character_id: 'lyonel', display_name_zh: '莱昂诺·斯壮', names: { also_known_as: [
      { text: '国王之手', kind: '职位', singular: true, first_at: at(849), valid_until: null }] } },
    { character_id: 'rhaenyra', display_name_zh: '雷妮拉·坦格利安', state_timeline: [
      { from: 'S01E02', to: 'S01E05', title_zh: '龙石岛公主' },
      { from: 'S01E05', to: null, title_zh: '龙石岛公主，兰尼诺·瓦列利安之妻', triggered_at_time: 3462 }] },
    { character_id: 'rhaenys', display_name_zh: '雷妮丝·坦格利安' },
    { character_id: 'laenor', display_name_zh: '兰尼诺·瓦列利安' },
    { character_id: 'rhea', display_name_zh: '雷娅·罗伊斯', state_timeline: [
      { from: 'S01E05', to: null, title_zh: '已故符文谷夫人', alive: false, triggered_at_time: 290 }] },
    { character_id: 'gerold', display_name_zh: '杰洛·罗伊斯' },
    { character_id: 'criston', display_name_zh: '克里斯顿·科尔', names: { transliterations: ['克里斯托'], also_known_as: [], web: [
      { text: '拥王者', kind: 'nickname', source_url: 'https://x' }] } },
    { character_id: 'joffrey', display_name_zh: '乔佛里·隆莫斯', names: { also_known_as: [
      { text: '热吻骑士', kind: '外号', first_at: at(3089), valid_until: null }], web: [{ text: '热吻骑士', kind: 'nickname', source_url: 'https://x' }] } },
  ],
  address_terms: [
    { from: 'gerold', to: 'rhea', term: '雷娅夫人', first_at: at(118), valid_until: null },
    { from: 'rhaenyra', to: 'laenor', term: '我的未婚夫', first_at: at(2384), valid_until: null },
    { from: 'criston', to: 'rhaenyra', term: '公主', first_at: at(1390), valid_until: null },
    { from: 'otto', to: 'rhaenys', term: '公主', first_at: at(835), valid_until: null },
    { from: 'gerold', to: 'rhea', term: '亡妻的堂妹', first_at: at(2861), valid_until: null },
  ],
});

test('plot events close names; nothing is deleted and later lines stay open', () => {
  const d = db();
  const closed = T.closeByEvents(d, { episode: 'S01E05', verified: [{ kind: 'death', character_ids: ['rhea'], source_url: 'https://w', source_quote: 'q' }] });
  assert.deepEqual(closed.map(c => [c.term, c.rule, c.until.t]).sort(), [['我的未婚夫', 'marriage', 3462], ['雷娅夫人', 'death', 290]]);
  assert.equal(d.address_terms.length, 5);
  assert.deepEqual(d.address_terms[0].closed_by.verified_by, { source_url: 'https://w', source_quote: 'q' });
  assert.equal(d.address_terms[1].closed_by.verified_by, null);
  assert.equal(d.address_terms[4].valid_until, null, 'first said after the death: not closed by it');
  assert.equal(T.closeByEvents(d, { episode: 'S01E05' }).length, 0, 'idempotent');
});

test('resolving is as of a moment: an office before, during and after its holder', () => {
  const d = db();
  T.closeByEvents(d, { episode: 'S01E05' });
  const ix = T.buildNameIndex(d);
  const r = (term, t, o = {}) => T.resolveName(ix, term, { at: at(t), ...o });
  assert.deepEqual([r('御前首相', 300).status, r('御前首相', 300).character_id], ['unique', 'otto']);
  assert.deepEqual([r('御前首相', 900).status, r('御前首相', 900).character_id], ['former', 'otto']);
  assert.equal(r('前任御前首相', 300).status, 'not_yet');
  assert.equal(r('前任御前首相', 900).character_id, 'otto');
  assert.equal(r('国王之手', 300).status, 'not_yet');
  assert.equal(r('国王之手', 900).character_id, 'lyonel');
  assert.equal(r('我的未婚夫', 2500).character_id, 'laenor');
  assert.equal(r('我的未婚夫', 3500).status, 'former');
  assert.equal(r('没有这个人', 100).status, 'unknown');
  assert.equal(T.resolveName(ix, '御前首相', { at: at(0, 'S01E04') }).character_id, 'otto');
  assert.equal(T.resolveName(ix, '御前首相', { at: at(0, 'S01E06') }).status, 'former');
});

test('a shared term is narrowed by speaker, then by who is present, otherwise left ambiguous', () => {
  const ix = T.buildNameIndex(db());
  const r = (o) => T.resolveName(ix, '公主', { at: at(3000), ...o });
  assert.deepEqual([r({ speaker: 'criston' }).status, r({ speaker: 'criston' }).character_id], ['by_speaker', 'rhaenyra']);
  assert.deepEqual([r({ present: ['rhaenys', 'otto'] }).status, r({ present: ['rhaenys', 'otto'] }).character_id], ['by_presence', 'rhaenys']);
  assert.equal(r({}).status, 'ambiguous');
  assert.equal(T.resolveName(ix, '公主', { at: at(900) }).character_id, 'rhaenys', 'only one use had aired by then');
});

test('spellings are timeless; a web nickname resolves but is flagged until it airs', () => {
  const ix = T.buildNameIndex(db());
  assert.equal(T.resolveName(ix, '克里斯托', { at: at(1) }).character_id, 'criston');
  const k = T.resolveName(ix, '拥王者', { at: at(1) });
  assert.deepEqual([k.character_id, k.unaired], ['criston', true]);
  assert.equal(T.resolveName(ix, '拥王者', { at: at(1), includeUnaired: false }).status, 'not_yet');
  assert.equal(T.resolveName(ix, '热吻骑士', { at: at(3000) }).status, 'not_yet', 'aired facts decide once the term has been used on screen');
  assert.equal(T.resolveName(ix, '热吻骑士', { at: at(3100) }).unaired, false);
});

test('index report separates data errors from context-dependent terms', () => {
  const d = db();
  d.characters[3].names = { transliterations: ['雷妮拉'] };
  const rep = T.indexReport(T.buildNameIndex(d));
  assert.deepEqual(rep.hard.map(h => h.term), ['雷妮拉']);
  assert.deepEqual(rep.contextual.map(h => h.term), ['公主']);
});

test('scanning a new episode: known, unknown, unresolved', () => {
  const d = db();
  T.closeByEvents(d, { episode: 'S01E05' });
  const ix = T.buildNameIndex(d);
  const cues = [
    { start: 1400, end: 1402, text: '我需要见你,公主' },
    { start: 2900, end: 2902, text: '亲自向简妮夫人呈请' },
    { start: 3000, end: 3002, text: '公主在哪' },
    { start: 3500, end: 3502, text: '我的未婚夫' },
  ];
  const res = T.scanSubtitles(ix, cues, { episode: 'S01E05', sceneOf: (t, i) => ({ present: [], speaker: i === 0 ? 'criston' : null }) });
  assert.equal(res.known, 1);
  assert.deepEqual(res.unknown.map(u => u.term), ['亲自向简妮夫人']);
  assert.deepEqual(res.conflict.map(c => [c.term, c.status]), [['公主', 'ambiguous'], ['我的未婚夫', 'former']]);
});

test('graph: a request reads only its own nodes and edges, each as of the moment', () => {
  const d = db();
  d.relationships = [{ source: 'criston', target: 'rhaenyra', timeline: [
    { from: 'S01E02', to: 'S01E04', relation_zh: '卫士公主', relation_kind: 'friend' },
    { from: 'S01E05', to: null, relation_zh: '敌对', relation_kind: 'enemy', triggered_at_time: 3307.5 }] }];
  T.closeByEvents(d, { episode: 'S01E05' });
  const g = T.buildCharacterGraph(d);
  const Q = T.graphQueries;
  assert.equal(Q.edge(g, 'criston', 'rhaenyra', at(1500)).relation.relation_zh, '卫士公主');
  assert.deepEqual(Q.edge(g, 'criston', 'rhaenyra', at(1500)).address, ['公主']);
  assert.equal(Q.edge(g, 'criston', 'rhaenyra', at(3400)).relation.relation_zh, '敌对');
  assert.equal(Q.edge(g, 'rhaenyra', 'criston', at(3400)), null, 'edges are directed');
  assert.equal(Q.stateOf(g, 'rhea', at(100)), null);
  assert.equal(Q.stateOf(g, 'rhea', at(300)).alive, false);
  assert.equal(Q.stateOf(g, 'otto', at(300)).title_zh, '御前首相');
  assert.equal(Q.stateOf(g, 'otto', at(400)).title_zh, '前任御前首相');
  assert.deepEqual(Q.neighbors(g, 'rhaenyra', at(1000)).sort(), ['criston']);
  assert.deepEqual(Q.neighbors(g, 'rhaenyra', at(2500)).sort(), ['criston', 'laenor']);
  const sheet = Q.sheet(g, ['rhea', 'laenor'], at(200), id => id);
  assert.deepEqual(sheet, [{ character_id: 'rhea', name: 'rhea', also_known_as: [], called: [{ by: 'gerold', term: '雷娅夫人' }] }]);
  assert.deepEqual(Q.sheet(g, ['rhea'], at(300), id => id), [], 'closed by her death');
});

test('character lookups cut off at the exact second inside the episode', () => {
  const C = require('../lib/characters');
  const d = db();
  d.relationships = [{ source: 'criston', target: 'rhaenyra', timeline: [
    { from: 'S01E02', to: 'S01E04', relation_zh: '卫士公主' },
    { from: 'S01E05', to: null, relation_zh: '敌对', triggered_at_time: 3307.5 }] }];
  assert.equal(C.lookupCharacter(d, 'rhea', 'S01E05', 100).current, null, 'no state yet, and not the death');
  assert.equal(C.lookupCharacter(d, 'rhea', 'S01E05', 300).current.alive, false);
  assert.equal(C.lookupCharacter(d, 'rhea', 'S01E05').current.alive, false, 'without a time the old episode-level behaviour stays');
  assert.equal(C.lookupRelationships(d, 'criston', 'S01E05', 1500)[0].relation, '卫士公主');
  assert.equal(C.lookupRelationships(d, 'criston', 'S01E05', 3400)[0].relation, '敌对');
  assert.equal(C.relationAt(d, 'criston', 'rhaenyra', 'S01E05', 1500).relation.relation_zh, '卫士公主');
  assert.equal(C.resolveName(d, '公主', { cursor: 'S01E05', cursorTime: 1500, speaker: 'criston' }).character_id, 'rhaenyra');
});

test('query matching goes through the index and respects the cursor', () => {
  const { matchQueryCharacters, matchQueryByIndex } = require('../lib/retrieval/query-entities');
  const d = db();
  T.closeByEvents(d, { episode: 'S01E05' });
  const ids = (q, ctx) => matchQueryByIndex(q, d, ctx).map(m => m.characterId).sort();
  assert.deepEqual(ids('国王之手是谁', { episode: 'S01E05', cursorTime: 300 }), [], 'not said on screen yet');
  assert.deepEqual(ids('国王之手是谁', { episode: 'S01E05', cursorTime: 900 }), ['lyonel']);
  assert.deepEqual(ids('御前首相去哪了', { episode: 'S01E05', cursorTime: 900 }), ['otto'], 'a closed title still says who it was');
  assert.deepEqual(ids('公主为什么拒绝', { episode: 'S01E05', cursorTime: 3000 }), [], 'two princesses, no context');
  assert.deepEqual(ids('公主为什么拒绝', { episode: 'S01E05', cursorTime: 3000, present: ['rhaenyra', 'criston'] }), ['rhaenyra']);
  assert.deepEqual(ids('克里斯托和拥王者', { episode: 'S01E05', cursorTime: 10 }), ['criston']);
  const m = matchQueryByIndex('雷妮拉怎么看兰尼诺', d, { episode: 'S01E05', cursorTime: 10 });
  assert.deepEqual(m.map(x => x.characterId).sort(), ['laenor', 'rhaenyra']);
  assert.ok(m[0].terms.length >= 2 && m[0].match === 'index');
  // nothing in the index: the spelling heuristics still run
  assert.deepEqual(matchQueryCharacters('雷尼拉呢', d, { episode: 'S01E05', cursorTime: 10 }).map(x => x.characterId), ['rhaenyra']);
});

test('a relation with an end and no later phase reads as past, not as the present', () => {
  const db = {
    characters: [{ character_id: 'rider_a' }, { character_id: 'rider_b' }, { character_id: 'dragon' }],
    relationships: [
      { source: 'rider_a', target: 'dragon', timeline: [{ from: 'S01E06', to: 'S01E06', relation_zh: '龙骑士', relation_en: 'dragon-rider', end_reason: 'rider_died' }] },
      { source: 'rider_b', target: 'dragon', timeline: [{ from: 'S01E07', to: null, relation_zh: '龙骑士' }] },
    ],
  };
  require('../lib/character-time').normalizeDb(db, new Map());
  const at = (ep) => Object.fromEntries(require('../lib/characters').lookupRelationships(db, 'dragon', ep).map(r => [r.with, r]));
  assert.strictEqual(at('S01E06').rider_a.relation, '龙骑士');
  assert.strictEqual(at('S01E06').rider_b, undefined);
  const past = at('S01E07').rider_a;
  assert.strictEqual(past.status, 'ended');
  assert.strictEqual(past.end_reason, 'rider_died');
  assert.deepStrictEqual(past.until, { episode: 'S01E06', t: null, scene: null, precision: 'episode' });
  assert.strictEqual(past.relation_label, '龙骑士');
  assert.strictEqual(past.relation, '龙骑士 · 已结束（S01E06，骑手死亡）'); // generated from the codes
  assert.strictEqual(at('S01E07').rider_b.status, 'active');
  assert.strictEqual(at('S01E07').rider_b.relation, '龙骑士');
});

test('the stored character DB is normalised and uses only dictionary codes', () => {
  const fs = require('fs');
  const kbPaths = require('../lib/kb-paths');
  const T = require('../lib/character-time');
  const stored = JSON.parse(fs.readFileSync(kbPaths.charactersDb('house-of-the-dragon'), 'utf8'));
  assert.deepStrictEqual(T.validateCodes(stored), []);
  const again = T.normalizeDb(JSON.parse(JSON.stringify(stored)), T.loadScenesByEpisode());
  assert.deepStrictEqual(again, stored); // running the normaliser again changes nothing
});

test('time points: a phase ends where the next begins; a scene time is only scene-precise', () => {
  const T = require('../lib/character-time');
  const scenes = new Map([['S01E05', new Map([['s004', { start: 280, end: 300 }], ['s018', { start: 1000, end: 1100 }]])]]);
  const phases = [
    { from: 'S01E01', to: 'S01E04' },
    { from: 'S01E05', to: null, triggered_at_time: 290.1, triggered_by_scene_id: 's004' },
  ];
  T.stampTimeline(phases, scenes);
  assert.deepStrictEqual(phases[0].end, { episode: 'S01E05', t: 290.1, scene: 's004', precision: 'second' });
  assert.strictEqual(phases[0].end_reason, 'superseded');
  assert.strictEqual(phases[1].end, null);
  const errand = [{ from: 'S01E05', to: 'S01E05', triggered_at_time: 1000, triggered_by_scene_id: 's018', time_precision: 'scene', end_reason: 'scene_only' }];
  T.stampTimeline(errand, scenes);
  assert.deepStrictEqual(errand[0].start, { episode: 'S01E05', t: 1000, scene: 's018', precision: 'scene' });
  assert.deepStrictEqual(errand[0].end, { episode: 'S01E05', t: 1100, scene: 's018', precision: 'scene' });
});
