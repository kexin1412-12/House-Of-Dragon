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
