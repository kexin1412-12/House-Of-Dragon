// Normalised time points, status and relation codes for the character DB.
//
// The DB keeps its original episode fields (from / to, triggered_at_time, triggered_by_scene_id);
// this module derives one explicit form from them and stores it next to them:
//   start, end   { episode, t, scene, precision }   end is null while the fact still holds
//   end_reason   a code from the dictionary, only when end is set
//   status       states: alive | dead | bonded | riderless | wild | wounded
//   type, kind   relations: codes from the dictionary
//   rider_id     dragon states: who rides it in that period (derived from the rider relations)
// Text shown to people or to the model is generated from these codes (label helpers below), so
// no entry needs to say "in this episode" or "already ended" in prose.

const fs = require('fs');
const path = require('path');

const DICT_PATH = path.join(__dirname, '..', 'kb', 'dictionaries', 'character-codes.json');
let DICT = null;
function dictionary() {
  if (!DICT) DICT = JSON.parse(fs.readFileSync(DICT_PATH, 'utf8'));
  return DICT;
}

const TYPE_RULES = [
  [/^would-be-dragonrider/, 'would_be_rider'],
  [/dragon-?rider/, 'rider'],
  [/betroth/, 'betrothed'],
  [/^executed/, 'executed'],
  [/assassin|^hired|handler/, 'employer'],
  [/assault|attempted|interrogat|captive/, 'harmed'],
  [/accomplice|conspirator|secretly aids|^spy|helped escape|bargain|paid for silence/, 'collusion'],
  [/^hand and king|and king$|councillor|courtier|vassal|^liege|envoy/, 'liege'],
  [/grandparent/, 'grandparent'],
  [/^twins/, 'sibling'],
  [/^enemy|defied|denounced/, 'rival'],
  [/confidant|supporter/, 'ally'],
  [/physician|tutor|guardian|^ward|ferryman|^host/, 'service'],
  [/former-lovers/, 'lover'],
  [/kill/, 'killed'],
  [/spouse|marriage/, 'spouse'],
  [/^half-sibling/, 'half_sibling'],
  [/^stepmother|^step/, 'step_family'],
  [/grandfather|grandmother/, 'grandparent'],
  [/uncle|aunt/, 'uncle_nibling'],
  [/cousin/, 'cousin'],
  [/father|mother|daughter-of|parent-child/, 'parent_child'],
  [/sibling|^brother/, 'sibling'],
  [/kin$/, 'kin'],
  [/^lover/, 'lover'],
  [/friend/, 'friend'],
  [/companion/, 'companion'],
  [/ally|allies|contact$/, 'ally'],
  [/rival|violence-vs/, 'rival'],
  [/estranged|strained|fallout/, 'estranged'],
  [/attendant|^serves|^nurses/, 'service'],
  [/^guards|protector/, 'guard'],
  [/^officiant/, 'officiant'],
  [/^messenger|^summons/, 'messenger'],
  [/^guest/, 'guest'],
  [/^petitioner/, 'petitioner'],
  [/command/, 'command'],
  [/advisor/, 'advisor'],
];
function relationType(relationEn) {
  const s = String(relationEn || '').toLowerCase();
  for (const [re, code] of TYPE_RULES) if (re.test(s)) return code;
  return 'other';
}

// scenesByEpisode: Map(episode -> Map(scene_id -> { start, end }))
function point(episode, t, sceneId, scenesByEpisode, edge = 'start', sceneOnly = false) {
  if (!episode) return null;
  const scenes = scenesByEpisode && scenesByEpisode.get(episode);
  const scene = sceneId && scenes ? scenes.get(sceneId) : null;
  // a time copied from a scene boundary is only as precise as the scene
  if (Number.isFinite(t) && !sceneOnly) return { episode, t: Math.round(t * 10) / 10, scene: sceneId || sceneAt(scenes, t), precision: 'second' };
  if (scene) return { episode, t: edge === 'end' ? scene.end : scene.start, scene: sceneId, precision: 'scene' };
  return { episode, t: null, scene: null, precision: 'episode' };
}
function sceneAt(scenes, t) {
  if (!scenes) return null;
  for (const [id, s] of scenes) if (s.start <= t && t < s.end) return id;
  return null;
}

// Stamps start / end / end_reason on every entry of one timeline (states or one relation pair).
function stampTimeline(timeline, scenesByEpisode) {
  const order = [...timeline].sort((a, b) => String(a.from).localeCompare(String(b.from)) || ((a.triggered_at_time || 0) - (b.triggered_at_time || 0)));
  order.forEach((e, i) => {
    const sceneOnly = e.time_precision === 'scene';
    e.start = point(e.from, e.triggered_at_time, e.triggered_by_scene_id, scenesByEpisode, 'start', sceneOnly);
    const next = order[i + 1];
    if (e.to == null && !next) { e.end = null; delete e.end_reason; return; }
    if (e.end_reason === 'scene_only') {
      e.end = point(e.to || e.from, null, e.triggered_by_scene_id || (e.start && e.start.scene), scenesByEpisode, 'end');
      return;
    }
    const own = e.end_reason && e.end_reason !== 'superseded' && e.end_reason !== 'unknown';
    if (own && e.to != null) {
      // the period ends with an event of its own, in the episode it is recorded up to
      e.end = point(e.to, e.ended_at_time, e.ended_by_scene_id, scenesByEpisode);
      return;
    }
    if (next) {
      // otherwise a phase lasts until the next one starts
      const nextSceneOnly = next.time_precision === 'scene';
      e.end = point(next.from, next.triggered_at_time, next.triggered_by_scene_id, scenesByEpisode, 'start', nextSceneOnly);
      e.end_reason = 'superseded';
      return;
    }
    e.end = point(e.to, e.ended_at_time, e.ended_by_scene_id, scenesByEpisode);
    if (!e.end_reason) e.end_reason = 'unknown';
  });
}

const epLE = (a, b) => String(a) <= String(b);

function normalizeDb(db, scenesByEpisode) {
  const dict = dictionary();
  const byId = new Map((db.characters || []).map(c => [c.character_id, c]));
  const isDragon = (id) => ((byId.get(id) || {}).tags || []).includes('dragon');

  for (const rel of db.relationships || []) {
    for (const e of rel.timeline || []) {
      e.type = relationType(e.relation_en);
      if (!e.relation_kind) e.relation_kind = dict.relation_type[e.type].kind;
    }
    stampTimeline(rel.timeline || [], scenesByEpisode);
  }

  const riderAt = (dragonId, episode) => {
    for (const rel of db.relationships || []) {
      if (rel.target !== dragonId) continue;
      for (const e of rel.timeline || []) {
        if (e.type === 'rider' && epLE(e.from, episode) && (e.to == null || epLE(episode, e.to))) return rel.source;
      }
    }
    return null;
  };

  for (const c of db.characters || []) {
    const dragon = isDragon(c.character_id);
    for (const s of c.state_timeline || []) {
      if (dragon) {
        const rider = riderAt(c.character_id, s.from);
        if (rider && s.alive !== false) s.rider_id = rider; else delete s.rider_id;
        // dead follows from alive:false; wounded / wild / unknown are stated in the data;
        // bonded and riderless follow from the rider relations, so they cannot go stale
        if (s.alive === false) s.status = 'dead';
        else if (!['wounded', 'wild', 'unknown'].includes(s.status)) s.status = /野龙/.test(s.title_zh || '') ? 'wild' : rider ? 'bonded' : 'riderless';
      } else {
        s.status = s.alive === false ? 'dead' : 'alive';
      }
    }
    stampTimeline(c.state_timeline || [], scenesByEpisode);
  }
  return db;
}

// Every code used in the DB must exist in the dictionary.
function validateCodes(db) {
  const dict = dictionary();
  const errors = [];
  const need = (group, code, where) => { if (code != null && !dict[group][code]) errors.push(`${where}: ${group} "${code}" is not in the dictionary`); };
  const checkPoint = (p, where) => { if (p) need('precision', p.precision, where); };
  for (const c of db.characters || []) {
    (c.state_timeline || []).forEach((s, i) => {
      const w = `${c.character_id}.state[${i}]`;
      if (!s.start) errors.push(`${w}: no start`);
      need('state_status', s.status, w); checkPoint(s.start, w); checkPoint(s.end, w);
      if (s.end) need('end_reason', s.end_reason, w);
      if (s.end && !s.end_reason) errors.push(`${w}: ended without a reason code`);
    });
  }
  for (const r of db.relationships || []) {
    (r.timeline || []).forEach((e, i) => {
      const w = `${r.source}>${r.target}[${i}]`;
      if (!e.start) errors.push(`${w}: no start`);
      need('relation_type', e.type, w); need('relation_kind', e.relation_kind, w);
      checkPoint(e.start, w); checkPoint(e.end, w);
      if (e.end) need('end_reason', e.end_reason, w);
      if (e.end && !e.end_reason) errors.push(`${w}: ended without a reason code`);
    });
  }
  return errors;
}

// ── labels generated from codes ──────────────────────────────────────────────
const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
function pointLabel(p) {
  if (!p) return '';
  return Number.isFinite(p.t) ? `${p.episode} ${clock(p.t)}` : p.episode;
}
function codeLabel(group, code) {
  const row = code && dictionary()[group] && dictionary()[group][code];
  return row ? row.zh : (code || '');
}
// "龙骑士" while it holds; "龙骑士 · 已结束（S01E06，骑手死亡）" once it has ended.
function relationLabel(label, { ended, end, endReason } = {}) {
  if (!ended) return label;
  const bits = [pointLabel(end), endReason && endReason !== 'unknown' ? codeLabel('end_reason', endReason) : ''].filter(Boolean);
  return `${label} · ${codeLabel('relation_status', 'ended')}${bits.length ? `（${bits.join('，')}）` : ''}`;
}

// Scene boundaries of every episode that has a scene KB: Map(episode -> Map(scene_id -> {start,end})).
function loadScenesByEpisode() {
  const kbPaths = require('./kb-paths');
  const out = new Map();
  for (const { path: p } of kbPaths.eachVideoFile('scene.json')) {
    try {
      const kb = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!kb.episode || out.has(kb.episode)) continue;
      out.set(kb.episode, new Map((kb.scenes || []).map(s => [s.scene_id, { start: s.start_time, end: s.end_time }])));
    } catch { /* unreadable KB: that episode stays at episode precision */ }
  }
  return out;
}

module.exports = { dictionary, relationType, normalizeDb, validateCodes, stampTimeline, pointLabel, codeLabel, relationLabel, loadScenesByEpisode };
