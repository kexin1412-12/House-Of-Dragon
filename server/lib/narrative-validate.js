// Hard gate for narrative.json: no human review sits behind this, so checks are strict.
// Every error string starts with the offending record id ("ln_003: ...").
const { NARRATIVE_ENUMS: E, LINK_SIGNATURES, revealLte, RECORD_STATUS } = require('./narrative-schema');
const { epToNum } = require('./retrieval/temporal-filter');

const EVIDENCE_KINDS = ['subtitle', 'visual', 'knowledge_base'];
const EPS = 1e-3;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (r) => (r ? `${r.episode}@${r.t}` : String(r));

function validateNarrative(doc, { sceneKb, charDb } = {}) {
  const errors = [];
  const warnings = [];
  const err = (id, msg) => errors.push(`${id || '(no id)'}: ${msg}`);

  const events = doc.events || [];
  const claims = doc.claims || [];
  const links = doc.links || [];
  const beliefs = doc.beliefs || [];
  const questions = doc.questions || [];
  const overlays = doc.character_overlays || [];

  const scenes = new Map(((sceneKb && sceneKb.scenes) || []).map(s => [s.scene_id, s]));
  const chars = new Map(((charDb && charDb.characters) || []).map(c => [c.character_id, c]));
  const rels = (charDb && charDb.relationships) || [];

  // 1. unique ids across the whole document
  const seen = new Set();
  const all = [...events, ...claims, ...links, ...beliefs, ...questions, ...overlays];
  for (const r of all) {
    if (!r.id) { err(r.id, 'missing id'); continue; }
    if (seen.has(r.id)) err(r.id, 'duplicate id');
    seen.add(r.id);
  }
  const eventById = new Map(events.map(e => [e.id, e]));
  const claimById = new Map(claims.map(c => [c.id, c]));

  const checkEnum = (id, field, value, allowed) => {
    if (!allowed.includes(value)) err(id, `${field} "${value}" not one of ${allowed.join('/')}`);
  };
  const checkChar = (id, field, cid) => {
    if (!chars.has(cid)) err(id, `${field} references unknown character "${cid}"`);
  };
  const checkRevealT = (id, field, r) => {
    if (!r || typeof r !== 'object') return err(id, `${field} missing`);
    if (epToNum(r.episode) == null) err(id, `${field}.episode "${r.episode}" is not a valid episode`);
    if (!isNum(r.t)) err(id, `${field}.t must be a number (got ${JSON.stringify(r.t)})`);
  };

  const checkCommon = (r) => {
    checkEnum(r.id, 'status', r.status, RECORD_STATUS);
    checkEnum(r.id, 'source', r.source, E.RECORD_SOURCE);
  };

  // evidence: structure + (optional) scene allowlist + rule 4 earliest-start check
  const checkEvidence = (r, allowedScenes, allowedLabel) => {
    const list = r.evidence;
    if (!Array.isArray(list)) return err(r.id, 'evidence must be an array');
    for (const [i, ev] of list.entries()) {
      const tag = `evidence[${i}]`;
      checkEnum(r.id, `${tag}.kind`, ev.kind, EVIDENCE_KINDS);
      checkEnum(r.id, `${tag}.precision`, ev.precision, E.EVIDENCE_PRECISION);
      if (!isNum(ev.start) || !isNum(ev.end)) err(r.id, `${tag} start/end must be numbers`);
      else if (ev.end < ev.start) err(r.id, `${tag} end ${ev.end} < start ${ev.start}`);
      if (!scenes.has(ev.scene_id)) err(r.id, `${tag}.scene_id "${ev.scene_id}" not in scene KB`);
      else if (allowedScenes && !allowedScenes.has(ev.scene_id)) {
        err(r.id, `${tag}.scene_id "${ev.scene_id}" is not in the scene_ids of ${allowedLabel}`);
      }
    }
  };
  const checkNotBeforeEvidence = (r) => {
    const starts = (r.evidence || []).map(e => e.start).filter(isNum);
    if (!starts.length || !r.revealed_at || !isNum(r.revealed_at.t)) return;
    if (r.revealed_at.episode !== doc.episode) return;
    const min = Math.min(...starts);
    if (r.revealed_at.t < min) err(r.id, `revealed_at ${fmt(r.revealed_at)} is earlier than earliest evidence start ${min}`);
  };

  const scenesOfEvents = (ids) => {
    const set = new Set();
    for (const id of ids) {
      const e = eventById.get(id);
      if (e) for (const s of e.scene_ids || []) set.add(s);
    }
    return set;
  };

  // ---- events
  for (const e of events) {
    checkCommon(e);
    checkRevealT(e.id, 'revealed_at', e.revealed_at);
    const sids = e.scene_ids || [];
    if (!sids.length) err(e.id, 'scene_ids is empty');
    for (const s of sids) if (!scenes.has(s)) err(e.id, `scene_id "${s}" not in scene KB`);
    const first = scenes.get(sids[0]);
    const last = scenes.get(sids[sids.length - 1]);
    if (first && Math.abs(e.start - first.start_time) > EPS) {
      err(e.id, `start ${e.start} != first scene "${sids[0]}" start_time ${first.start_time}`);
    }
    if (last && Math.abs(e.end - last.end_time) > EPS) {
      err(e.id, `end ${e.end} != last scene "${sids[sids.length - 1]}" end_time ${last.end_time}`);
    }
    for (const p of e.participants || []) {
      checkChar(e.id, 'participant', p.character_id);
      checkEnum(e.id, 'participant role', p.role, E.PARTICIPANT_ROLE);
    }
    checkEvidence(e, new Set(sids), 'the event itself');
    if (e.revealed_at && isNum(e.revealed_at.t) && isNum(e.start)
        && e.revealed_at.episode === doc.episode && e.revealed_at.t < e.start) {
      err(e.id, `revealed_at ${fmt(e.revealed_at)} is earlier than event start ${e.start}`);
    }
    checkNotBeforeEvidence(e);
    const sor = e.story_order_revealed_at;
    if (sor != null) {
      if (epToNum(sor.episode) == null) err(e.id, `story_order_revealed_at.episode "${sor.episode}" invalid`);
      else if (e.revealed_at && !revealLte(e.revealed_at, sor)) {
        err(e.id, `story_order_revealed_at ${fmt(sor)} is earlier than revealed_at ${fmt(e.revealed_at)}`);
      }
    }
  }

  // ---- claims
  for (const c of claims) {
    checkCommon(c);
    checkEnum(c.id, 'type', c.type, E.CLAIM_TYPE);
    checkRevealT(c.id, 'revealed_at', c.revealed_at);
    if (c.speaker_id != null) checkChar(c.id, 'speaker_id', c.speaker_id);
    const about = c.about_event_ids || [];
    for (const id of about) if (!eventById.has(id)) err(c.id, `about_event_ids references unknown event "${id}"`);
    checkEvidence(c, about.length ? scenesOfEvents(about) : null, `its about_event_ids (${about.join(', ')})`);
    if (c.type === 'inferred' && !(c.evidence || []).length) err(c.id, 'inferred claim has no evidence');
    checkNotBeforeEvidence(c);
    const tr = c.truth_revealed_at;
    if (tr != null) {
      if (epToNum(tr.episode) == null) err(c.id, `truth_revealed_at.episode "${tr.episode}" invalid`);
      else if (tr.t != null && !isNum(tr.t)) err(c.id, 'truth_revealed_at.t must be a number or null');
      else if (c.revealed_at && !revealLte(c.revealed_at, tr)) {
        err(c.id, `truth_revealed_at ${fmt(tr)} is earlier than revealed_at ${fmt(c.revealed_at)}`);
      }
    }
  }

  // ---- links
  const kindOf = (id) => (eventById.has(id) ? 'event' : claimById.has(id) ? 'claim' : null);
  for (const l of links) {
    checkCommon(l);
    checkEnum(l.id, 'type', l.type, E.LINK_TYPE);
    checkRevealT(l.id, 'revealed_at', l.revealed_at);
    const sig = LINK_SIGNATURES[l.type];
    const ends = [['from', l.from], ['to', l.to]];
    for (const [i, [name, id]] of ends.entries()) {
      const k = kindOf(id);
      if (!k) { err(l.id, `${name} references unknown event/claim "${id}"`); continue; }
      if (sig && k !== sig[i]) err(l.id, `${name} "${id}" is a ${k} but ${l.type} requires ${sig[i]}`);
      const rec = eventById.get(id) || claimById.get(id);
      if (l.revealed_at && rec.revealed_at && !revealLte(rec.revealed_at, l.revealed_at)) {
        err(l.id, `revealed_at ${fmt(l.revealed_at)} is earlier than ${name} "${id}" (${fmt(rec.revealed_at)})`);
      }
    }
    checkNotBeforeEvidence(l);
    checkEvidence(l, null);
  }

  // ---- beliefs
  for (const b of beliefs) {
    checkCommon(b);
    checkEnum(b.id, 'attitude', b.attitude, E.BELIEF_ATTITUDE);
    checkEnum(b.id, 'via', b.via, E.BELIEF_VIA);
    checkRevealT(b.id, 'revealed_at', b.revealed_at);
    checkChar(b.id, 'character_id', b.character_id);
    if (!claimById.has(b.claim_id)) err(b.id, `claim_id references unknown claim "${b.claim_id}"`);
    let allowed = null;
    if (b.from_event_id != null) {
      if (!eventById.has(b.from_event_id)) err(b.id, `from_event_id references unknown event "${b.from_event_id}"`);
      else allowed = scenesOfEvents([b.from_event_id]);
    }
    checkEvidence(b, allowed, `from_event_id ${b.from_event_id}`);
    checkNotBeforeEvidence(b);
  }

  // ---- questions
  for (const q of questions) {
    checkCommon(q);
    for (const id of q.related_event_ids || []) {
      if (!eventById.has(id)) err(q.id, `related_event_ids references unknown event "${id}"`);
    }
    checkEvidence(q, null);
    if (!Array.isArray(q.status_timeline) || !q.status_timeline.length) err(q.id, 'status_timeline is empty');
    for (const [i, s] of (q.status_timeline || []).entries()) {
      checkEnum(q.id, `status_timeline[${i}].status`, s.status, E.QUESTION_STATUS);
      checkRevealT(q.id, `status_timeline[${i}].from`, s.from);
      for (const id of s.evidence_claim_ids || []) {
        if (!claimById.has(id)) err(q.id, `status_timeline[${i}] references unknown claim "${id}"`);
      }
    }
  }

  // ---- overlays
  for (const o of overlays) {
    // overlays may omit status/source (not listed in their contract); validate when present
    if (o.status !== undefined) checkEnum(o.id, 'status', o.status, RECORD_STATUS);
    if (o.source !== undefined) checkEnum(o.id, 'source', o.source, E.RECORD_SOURCE);
    checkRevealT(o.id, 'revealed_at', o.revealed_at);
    if (o.valence != null) checkEnum(o.id, 'valence', o.valence, E.VALENCE);
    if (!eventById.has(o.triggered_by_event_id)) {
      err(o.id, `triggered_by_event_id references unknown event "${o.triggered_by_event_id}"`);
    }
    const ref = o.ref;
    if (ref && ref.character_id !== undefined) {
      const c = chars.get(ref.character_id);
      if (!c) err(o.id, `ref.character_id "${ref.character_id}" not in character DB`);
      else if (!Number.isInteger(ref.state_index) || ref.state_index < 0
               || ref.state_index >= (c.state_timeline || []).length) {
        err(o.id, `ref.state_index ${ref.state_index} out of range for "${ref.character_id}"`);
      }
    } else if (ref && ref.relationship_source !== undefined) {
      const rel = rels.find(r => r.source === ref.relationship_source && r.target === ref.relationship_target);
      if (!rel) err(o.id, `relationship ${ref.relationship_source} -> ${ref.relationship_target} not in character DB`);
      else if (!Number.isInteger(ref.timeline_index) || ref.timeline_index < 0
               || ref.timeline_index >= (rel.timeline || []).length) {
        err(o.id, `ref.timeline_index ${ref.timeline_index} out of range for relationship`);
      }
    } else {
      err(o.id, 'ref must have character_id/state_index or relationship_source/relationship_target/timeline_index');
    }
  }

  // ---- warnings
  if (events.length < 40 || events.length > 60) {
    warnings.push(`event count ${events.length} is outside the expected 40-60 range`);
  }
  const covered = new Set();
  for (const c of claims) for (const id of c.about_event_ids || []) covered.add(id);
  for (const e of events) if (!covered.has(e.id)) warnings.push(`${e.id}: event has no claims`);

  return { errors, warnings };
}

module.exports = { validateNarrative };
