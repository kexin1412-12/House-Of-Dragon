const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTermDictionary, tagTerms } = require('../lib/retrieval/term-dictionary');

const characterDb = { characters: [
  { character_id: 'rhaenyra_targaryen', display_name_zh: '雷妮拉·坦格利安', canonical_name: 'Rhaenyra Targaryen', house: 'Targaryen' },
  { character_id: 'rhaenys_targaryen', display_name_zh: '雷妮丝·坦格利安', canonical_name: 'Rhaenys Targaryen', house: 'Targaryen' },
  { character_id: 'aegon_ii', display_name_zh: '伊耿·坦格利安', canonical_name: 'Aegon Targaryen', house: 'Targaryen' },
  { character_id: 'aegon_younger', display_name_zh: '伊耿·坦格利安', canonical_name: 'Aegon Targaryen', house: 'Targaryen' },
  { character_id: 'criston_cole', display_name_zh: '克里斯顿·科尔', canonical_name: 'Criston Cole', house: 'Cole' },
] };
const locationDb = { locations: [
  { location_id: 'dragonstone', canonical_name: 'Dragonstone', display_name_zh: '龙石岛', aliases: ['龙石堡'] },
] };
const glossary = { terms: [
  { id: 'valyria', zh: ['瓦雷利亚', '古瓦雷利亚'], en: ['Valyria'] },
  { id: 'iron_throne', zh: ['铁王座'], en: ['Iron Throne'] },
] };
const dict = buildTermDictionary({ characterDb, locationDb, glossary });
const ids = text => tagTerms(text, dict).map(t => t.token);

test('a family name and its English form are the same house', () => {
  assert.deepStrictEqual(ids('坦格利安家族'), ['@h:targaryen']);
  assert.deepStrictEqual(ids('House Targaryen 的家徽'), ['@h:targaryen']);
});

test('a house needs more than one member to become a term', () => {
  // 科尔 is one knight's surname, not a house the corpus talks about
  assert.deepStrictEqual(ids('科尔家'), []);
});

test('a full name is the person, not the house inside it', () => {
  assert.deepStrictEqual(ids('雷妮拉·坦格利安登场'), ['@c:rhaenyra_targaryen']);
});

test('a given name shared by two characters stays untagged', () => {
  assert.deepStrictEqual(ids('伊耿在哪'), []);
});

test('location aliases and glossary terms resolve to their ids', () => {
  assert.deepStrictEqual(ids('龙石堡和龙石岛'), ['@l:dragonstone', '@l:dragonstone']);
  assert.deepStrictEqual(ids('瓦雷利亚的 Iron Throne'), ['@t:valyria', '@t:iron_throne']);
});

test('the longest term wins and spans are reported on the compact text', () => {
  const tags = tagTerms('古瓦雷利亚', dict);
  assert.equal(tags.length, 1);
  assert.equal(tags[0].token, '@t:valyria');
  assert.equal(tags[0].end - tags[0].start, 5);
});

test('an English term only matches whole words', () => {
  const d = buildTermDictionary({ characterDb: { characters: [
    { character_id: 'a', display_name_zh: '甲·斯壮', canonical_name: 'Harwin Strong', house: 'Strong' },
    { character_id: 'b', display_name_zh: '乙·斯壮', canonical_name: 'Larys Strong', house: 'Strong' },
  ] } });
  assert.deepStrictEqual(tagTerms('a stronger claim', d).map(t => t.token), []);
  assert.deepStrictEqual(tagTerms('House Strong', d).map(t => t.token), ['@h:strong']);
});
