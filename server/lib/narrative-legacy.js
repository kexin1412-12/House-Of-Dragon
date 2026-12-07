// Pure migration of the legacy S1E5 KB (storyline / stance / character states / foreshadow)
// into the narrative layer. No model calls, no I/O.
const { revealLte } = require('./narrative-schema');

const pad = (prefix, n) => `${prefix}_${String(n).padStart(3, '0')}`;
const arr = (v) => (Array.isArray(v) ? v : []);

function buildLegacyNarrative({ sceneKb, storyline, stance, charDb }) {
  const episode = sceneKb.episode;
  const scenes = arr(sceneKb.scenes);
  const sceneById = new Map(scenes.map(s => [s.scene_id, s]));
  const knownChars = new Set(arr(charDb && charDb.characters).map(c => c.character_id));
  const reveal = (t) => ({ episode, t });

  // Draft events (ids assigned after time sorting). `scenes` kept in KB order.
  const drafts = [];
  const makeDraft = (sceneList, { summary, quote, refs }) => {
    const first = sceneList[0];
    const last = sceneList[sceneList.length - 1];
    const participants = [];
    const seen = new Set();
    for (const s of sceneList) {
      for (const c of arr(s.characters)) {
        if (c && knownChars.has(c.id) && !seen.has(c.id)) {
          seen.add(c.id);
          participants.push({ character_id: c.id, role: 'actor' });
        }
      }
    }
    const d = {
      scene_ids: sceneList.map(s => s.scene_id),
      start: first.start_time,
      end: last.end_time,
      participants,
      summary,
      legacy_refs: refs,
      evidence: [{
        kind: 'knowledge_base', scene_id: first.scene_id, start: first.start_time,
        end: last.end_time, quote: quote == null ? null : quote, precision: 'exact',
      }],
      order: drafts.length,
    };
    drafts.push(d);
    return d;
  };
  const contains = (d, sceneId) => d.scene_ids.includes(sceneId);

  // 1. storyline nodes
  for (const n of arr(storyline && storyline.nodes)) {
    const list = scenes.filter(s => s.start_time < n.end_time && s.end_time > n.start_time);
    if (!list.length) throw new Error(`storyline node ${n.node_id} overlaps no scene`);
    makeDraft(list, { summary: n.summary, quote: n.title, refs: { storyline_node_id: n.node_id } });
  }

  // 2. stance triggers
  for (const t of arr(stance && stance.triggers)) {
    const ts = t.timestamp;
    const host = drafts.find(d => d.start <= ts && ts <= d.end);
    if (host) {
      (host.legacy_refs.stance_trigger_ids = host.legacy_refs.stance_trigger_ids || []).push(t.trigger_id);
      continue;
    }
    const sc = scenes.find(s => s.start_time <= ts && ts < s.end_time) || scenes.find(s => s.start_time <= ts && ts <= s.end_time);
    if (!sc) throw new Error(`stance trigger ${t.trigger_id} timestamp ${ts} is in no scene`);
    makeDraft([sc], {
      summary: t.scene_label || arr(t.prompt_lines)[0] || t.trigger_id,
      quote: t.scene_label || null,
      refs: { stance_trigger_ids: [t.trigger_id] },
    });
  }

  // 3. character state overlays (need an event containing the triggering scene)
  const rawOverlays = [];
  for (const c of arr(charDb && charDb.characters)) {
    arr(c.state_timeline).forEach((st, i) => {
      if (st.from !== episode || !st.triggered_by_scene_id) return;
      const sc = sceneById.get(st.triggered_by_scene_id);
      if (!sc) return;
      rawOverlays.push({ character_id: c.character_id, state_index: i, scene: sc });
    });
  }
  for (const o of rawOverlays) {
    if (drafts.some(d => contains(d, o.scene.scene_id))) continue;
    const fact = o.scene.plot && o.scene.plot.fact;
    makeDraft([o.scene], { summary: fact || o.scene.scene_id, quote: null, refs: { scene_id: o.scene.scene_id } });
  }

  // Time-order and number events.
  drafts.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const events = drafts.map((d, i) => {
    if (d.legacy_refs.stance_trigger_ids) d.legacy_refs.stance_trigger_ids.sort();
    return {
      id: pad('ev', i + 1),
      status: 'approved',
      source: 'legacy',
      scene_ids: d.scene_ids,
      start: d.start,
      end: d.end,
      participants: d.participants,
      summary: d.summary,
      story_order: null,
      story_order_revealed_at: null,
      legacy_refs: d.legacy_refs,
      revealed_at: reveal(d.start),
      evidence: d.evidence,
    };
  });
  const eventOfScene = (sceneId) => events.find(e => e.scene_ids.includes(sceneId)) || null;

  // 4. setup_payoff links
  const linkKeys = new Set();
  const rawLinks = [];
  for (const s of scenes) {
    const fromEv = eventOfScene(s.scene_id);
    if (!fromEv) continue;
    for (const f of arr(s.foreshadow && s.foreshadow.is_setup_for)) {
      const toEv = f && eventOfScene(f.target_scene);
      if (!toEv || toEv.id === fromEv.id) continue;
      const key = `${fromEv.id}>${toEv.id}`;
      if (linkKeys.has(key)) continue;
      linkKeys.add(key);
      const later = revealLte(fromEv.revealed_at, toEv.revealed_at) ? toEv.revealed_at : fromEv.revealed_at;
      rawLinks.push({ from: fromEv.id, to: toEv.id, revealed_at: { ...later } });
    }
  }
  rawLinks.sort((a, b) => a.revealed_at.t - b.revealed_at.t || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const links = rawLinks.map((l, i) => ({
    id: pad('ln', i + 1), type: 'setup_payoff', from: l.from, to: l.to,
    status: 'approved', source: 'legacy', revealed_at: l.revealed_at, evidence: [],
  }));

  // 5. overlays
  rawOverlays.sort((a, b) => a.scene.start_time - b.scene.start_time
    || a.character_id.localeCompare(b.character_id) || a.state_index - b.state_index);
  const character_overlays = rawOverlays.map((o, i) => ({
    id: pad('ov', i + 1),
    ref: { character_id: o.character_id, state_index: o.state_index },
    status: 'approved',
    source: 'legacy',
    revealed_at: reveal(o.scene.start_time),
    triggered_by_event_id: eventOfScene(o.scene.scene_id).id,
    evidence: [],
  }));

  return {
    schema_version: 1,
    video_id: sceneKb.video_id,
    show_id: sceneKb.show_id,
    episode,
    events, claims: [], links, beliefs: [], questions: [], character_overlays,
  };
}

module.exports = { buildLegacyNarrative };
