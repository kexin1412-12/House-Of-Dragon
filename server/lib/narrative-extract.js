// Narrative layer, model step: gap events + per-event claim/belief/question extraction.
// Model output is shown to viewers (labelled "AI 提议、未核验") without human review,
// so acceptExtraction drops anything that is not anchored inside the event it came from.
const { NARRATIVE_ENUMS: E } = require('./narrative-schema');
const { compilePrompt } = require('../prompts/prompt-compiler');

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asArr = (v) => (Array.isArray(v) ? v : []);
const charIdsOf = (scene) => asArr(scene && scene.characters)
  .map(c => (isObj(c) ? c.id || c.character_id : c))
  .filter(id => typeof id === 'string' && id);
const isTitleCard = (scene) => asArr(scene && scene.tags).includes('片头');

// Uncovered scenes -> candidate events. Consecutive scenes merge while adjacent scenes share a
// character; a covered or title-card scene breaks the run; a segment never exceeds maxSeconds.
function proposeGapEvents(sceneKb, events, { maxSeconds = 120 } = {}) {
  const scenes = asArr(sceneKb && sceneKb.scenes).filter(s => isObj(s) && isNum(s.start_time) && isNum(s.end_time));
  const covered = new Set(asArr(events).flatMap(e => asArr(e && e.scene_ids)));
  const out = [];
  let cur = null;
  let prevChars = null;
  const flush = () => { if (cur) out.push(cur); cur = null; prevChars = null; };
  const fits = (s) => cur && s.end_time - cur.start <= maxSeconds;
  const append = (s) => { cur.scene_ids.push(s.scene_id); cur.end = s.end_time; };
  for (const s of scenes) {
    if (covered.has(s.scene_id) || isTitleCard(s)) { flush(); continue; }
    const chars = new Set(charIdsOf(s));
    if (!chars.size) {
      // character-less scene: absorb into the running segment (previous neighbour) when it fits
      if (fits(s)) { append(s); continue; }
      flush();
      cur = { scene_ids: [s.scene_id], start: s.start_time, end: s.end_time };
      continue; // prevChars stays null: the next scene may join this segment (next neighbour)
    }
    const charless = cur && prevChars === null;
    const shares = prevChars && [...chars].some(c => prevChars.has(c));
    if ((charless || shares) && fits(s)) {
      append(s);
    } else {
      flush();
      cur = { scene_ids: [s.scene_id], start: s.start_time, end: s.end_time };
    }
    prevChars = chars;
  }
  flush();
  return out;
}

// Long events (legacy storyline nodes run up to ~19 min) are extracted in windows of
// consecutive scenes spanning <= maxSeconds, so the model only sees material up to the end of
// the window and claims anchor near what they describe. A single scene longer than maxSeconds is
// its own window. Windows keep the parent id / participants (claims stay about the parent event).
function splitEventWindows(event, sceneKb, { maxSeconds = 120 } = {}) {
  const scenes = eventScenes(event, sceneKb).filter(s => isNum(s.start_time) && isNum(s.end_time));
  if (!scenes.length || !(isNum(event.start) && isNum(event.end)) || event.end - event.start <= maxSeconds) return [event];
  const out = [];
  let cur = null;
  for (const s of scenes) {
    if (cur && s.end_time - cur.start <= maxSeconds) {
      cur.scene_ids.push(s.scene_id);
      cur.end = s.end_time;
      continue;
    }
    if (cur) out.push(cur);
    cur = { id: event.id, scene_ids: [s.scene_id], start: s.start_time, end: s.end_time, participants: event.participants };
  }
  out.push(cur);
  return out;
}

const clock = (t) => {
  const s = Math.max(0, Math.floor(t));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const oneLine = (text) => String(text || '').replace(/\s*\n\s*/g, ' / ').replace(/\s+/g, ' ').trim();
const inWindow = (cue, event) => isObj(cue) && isNum(cue.start) && cue.start >= event.start && cue.start < event.end;

function eventScenes(event, sceneKb) {
  const byId = new Map(asArr(sceneKb && sceneKb.scenes).filter(isObj).map(s => [s.scene_id, s]));
  return asArr(event.scene_ids).map(id => byId.get(id)).filter(Boolean);
}

// Only material up to the end of this event goes in; priorClaims are filtered to claims from
// earlier-starting events that were already revealed when this event starts.
function buildExtractionInput({ event, sceneKb, srtLines, charDb, priorClaims }) {
  const scenes = eventScenes(event, sceneKb);
  const names = new Map(asArr(charDb && charDb.characters).filter(isObj).map(c => [c.character_id, c.display_name_zh || c.character_id]));
  const cast = new Set();
  for (const p of asArr(event.participants)) if (isObj(p) && names.has(p.character_id)) cast.add(p.character_id);
  for (const s of scenes) for (const id of charIdsOf(s)) if (names.has(id)) cast.add(id);
  const castIds = [...cast];

  const cues = asArr(srtLines).filter(c => inWindow(c, event));
  const prior = asArr(priorClaims).filter(p => isObj(p) && isNum(p.event_start) && p.event_start < event.start
    && (!isNum(p.revealed_t) || p.revealed_t <= event.start));

  const sceneText = scenes.map(s => `- ${s.scene_id} [${s.start_time}-${s.end_time}] (${clock(s.start_time)}) ${oneLine(s.plot && s.plot.fact)}`).join('\n');
  const castText = castIds.map(id => `- ${id}：${names.get(id)}`).join('\n');
  const cueText = cues.map(c => `- [${c.start}-${c.end}] ${oneLine(c.text)}`).join('\n');
  const priorText = prior.map(p => `- ${oneLine(p.statement)}`).join('\n');

  const user = [
    `事件时间范围：${event.start} - ${event.end}（秒）`,
    `\n## 场景（scene_id [起-止秒] 画面事实）\n${sceneText || '（无）'}`,
    `\n## 在场人物（character_id：中文名）\n${castText || '（无）'}`,
    `\n## 字幕（[起-止秒] 原文，自动识别，可能有错字）\n${cueText || '（无）'}`,
    `\n## 此前已确立的说法（只作背景，不要重复抽取）\n${priorText || '（无）'}`,
  ].join('\n');
  return { user, sceneIds: scenes.map(s => s.scene_id), castIds };
}

const norm = (t) => String(t || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

// Anchor one model evidence entry. Returns null if its scene is outside the event.
// Times are never trusted as given: a subtitle quote takes the cue's time; otherwise the
// entry spans its scene (or is clamped into the event when scene times are unknown).
function anchorEvidence(raw, { event, sceneSet, sceneById, cues }) {
  if (!isObj(raw) || !sceneSet.has(raw.scene_id)) return null;
  const q = norm(raw.quote);
  if (q.length >= 4) {
    const matches = (c) => norm(c.text).includes(q) || (norm(c.text).length >= 8 && q.includes(norm(c.text)));
    const cited = sceneById.get(raw.scene_id);
    const inCited = (c) => cited && isNum(cited.start_time) && isNum(cited.end_time)
      && c.start >= cited.start_time && c.start < cited.end_time;
    // prefer a cue inside the cited scene; fall back to the whole event window
    const hit = cues.find(c => inCited(c) && matches(c)) || cues.find(matches);
    if (hit) {
      const home = [...sceneById.values()].find(s => sceneSet.has(s.scene_id) && hit.start >= s.start_time && hit.start < s.end_time);
      return {
        kind: 'subtitle', scene_id: home ? home.scene_id : raw.scene_id,
        start: hit.start, end: Math.max(hit.start, Math.min(hit.end, event.end)),
        quote: oneLine(hit.text), precision: 'exact',
      };
    }
  }
  const scene = sceneById.get(raw.scene_id);
  const fact = scene && scene.plot ? norm(scene.plot.fact) : '';
  const quote = q.length >= 4 && fact.includes(q) ? String(raw.quote).trim() : null;
  if (scene && isNum(scene.start_time) && isNum(scene.end_time)) {
    return { kind: 'knowledge_base', scene_id: raw.scene_id, start: scene.start_time, end: scene.end_time, quote, precision: 'exact' };
  }
  const clamp = (t, fb) => Math.min(event.end, Math.max(event.start, isNum(t) ? t : fb));
  const start = clamp(raw.start, event.start);
  const end = Math.max(start, clamp(raw.end, event.end));
  const exact = isNum(raw.start) && isNum(raw.end) && start === raw.start && end === raw.end;
  return { kind: 'knowledge_base', scene_id: raw.scene_id, start, end, quote, precision: exact ? 'exact' : 'approx' };
}

function acceptExtraction(raw, { event, castIds, nextId, episode, scenes = [], srtLines = [] }) {
  const dropped = [];
  const data = isObj(raw) ? raw : {};
  const cast = new Set(asArr(castIds));
  const sceneSet = new Set(asArr(event.scene_ids));
  const sceneById = new Map(asArr(scenes).filter(s => isObj(s) && sceneSet.has(s.scene_id)).map(s => [s.scene_id, s]));
  const cues = asArr(srtLines).filter(c => inWindow(c, event));
  const ctx = { event, sceneSet, sceneById, cues };
  const ep = episode;
  // R11: observed/stated/world_rule claims reveal at the earliest evidence; inferred claims and
  // beliefs only once all their evidence has been shown (latest evidence start).
  const earliest = (evidence, floor = event.start) => Math.max(floor, Math.min(...evidence.map(e => e.start)));
  const latest = (evidence, floor = event.start) => Math.max(floor, ...evidence.map(e => e.start));

  // all evidence must anchor inside the event; any stray entry drops the whole record
  const anchorAll = (list, tag) => {
    const out = [];
    for (const r of asArr(list)) {
      const a = anchorEvidence(r, ctx);
      if (!a) { dropped.push(`${tag}: evidence scene "${isObj(r) ? r.scene_id : r}" not in event ${event.id}`); return null; }
      out.push(a);
    }
    if (!out.length) { dropped.push(`${tag}: no evidence`); return null; }
    return out;
  };

  // observed / stated / inferred claims are shown to viewers unreviewed: every evidence entry
  // must carry a quote that matched a subtitle cue (cited scene, else window) or a substring of
  // the cited scene's plot.fact. A bare scene reference does not ground them; world_rule may.
  const QUOTE_REQUIRED = new Set(['observed', 'stated', 'inferred']);

  const claims = [];
  const claimIdByIndex = new Map();
  asArr(data.claims).forEach((c, i) => {
    const tag = `claim[${i}]`;
    if (!isObj(c)) return dropped.push(`${tag}: not an object`);
    if (!E.CLAIM_TYPE.includes(c.type)) return dropped.push(`${tag}: bad type "${c.type}"`);
    const statement = typeof c.statement === 'string' ? c.statement.trim() : '';
    if (!statement) return dropped.push(`${tag}: empty statement`);
    const speaker = c.speaker_id == null || c.speaker_id === '' ? null : c.speaker_id;
    if (speaker != null && !cast.has(speaker)) return dropped.push(`${tag}: speaker "${speaker}" not in cast`);
    const evidence = anchorAll(c.evidence, `${tag} (${c.type})`);
    if (!evidence) return undefined;
    if (QUOTE_REQUIRED.has(c.type) && evidence.some(e => e.quote == null)) {
      return dropped.push(`${tag} (${c.type}): evidence has no matching quote (subtitle cue or scene fact)`);
    }
    const id = nextId('cl');
    claimIdByIndex.set(i, id);
    claims.push({
      id, status: 'proposed', source: 'model', type: c.type, statement, speaker_id: speaker,
      about_event_ids: [event.id], truth: 'unknown', truth_revealed_at: null,
      unconfirmed: typeof c.unconfirmed === 'boolean' ? c.unconfirmed : null,
      revealed_at: { episode: ep, t: (c.type === 'inferred' ? latest : earliest)(evidence) }, evidence,
    });
    return undefined;
  });
  const claimById = new Map(claims.map(c => [c.id, c]));

  const beliefs = [];
  asArr(data.beliefs).forEach((b, i) => {
    const tag = `belief[${i}]`;
    if (!isObj(b)) return dropped.push(`${tag}: not an object`);
    if (!cast.has(b.character_id)) return dropped.push(`${tag}: character "${b.character_id}" not in cast`);
    const claimId = claimIdByIndex.get(b.claim_index);
    if (!claimId) return dropped.push(`${tag}: claim_index ${b.claim_index} missing or dropped`);
    if (!E.BELIEF_ATTITUDE.includes(b.attitude)) return dropped.push(`${tag}: bad attitude "${b.attitude}"`);
    if (!E.BELIEF_VIA.includes(b.via)) return dropped.push(`${tag}: bad via "${b.via}"`);
    const evidence = anchorAll(b.evidence, tag);
    if (!evidence) return undefined;
    const floor = Math.max(event.start, claimById.get(claimId).revealed_at.t);
    beliefs.push({
      id: nextId('bf'), status: 'proposed', source: 'model', character_id: b.character_id, claim_id: claimId,
      attitude: b.attitude, via: b.via, from_event_id: event.id,
      revealed_at: { episode: ep, t: latest(evidence, floor) }, evidence,
    });
    return undefined;
  });

  const questions = [];
  asArr(data.questions).forEach((q, i) => {
    const tag = `question[${i}]`;
    if (!isObj(q)) return dropped.push(`${tag}: not an object`);
    const text = typeof q.question === 'string' ? q.question.trim() : '';
    if (!text) return dropped.push(`${tag}: empty question`);
    if (!E.QUESTION_STATUS.includes(q.status)) return dropped.push(`${tag}: bad status "${q.status}"`);
    const idx = asArr(q.evidence_claim_indexes);
    const ids = [...new Set(idx.map(n => claimIdByIndex.get(n)).filter(Boolean))];
    if (ids.length < idx.length) dropped.push(`${tag}: removed ${idx.length - ids.length} evidence claim index(es) pointing at dropped claims`);
    const from = { episode: ep, t: event.end };
    questions.push({
      id: nextId('q'), status: 'proposed', source: 'model', question: text,
      related_event_ids: [event.id], revealed_at: { ...from }, evidence: [],
      status_timeline: [{ from, status: q.status, evidence_claim_ids: ids }],
    });
    return undefined;
  });

  return { claims, beliefs, questions, dropped };
}

// System prompt for extraction. seasonState: null keeps the season-wide arc/group labels
// (which describe later episodes) out of the prompt.
function extractionSystemPrompt({ showId, episode }) {
  return compilePrompt({ task: 'narrative_extraction', showId, episode, seasonState: null }).system;
}

module.exports = { proposeGapEvents, splitEventWindows, buildExtractionInput, acceptExtraction, extractionSystemPrompt };
