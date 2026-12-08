// Pure migration of the legacy S1E5 KB (storyline / stance / character states / foreshadow)
// into the narrative layer. No model calls, no I/O.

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
    // The node title is a short label of what is on screen; n.summary / n.impact are
    // interpretive taglines that can describe the event's later outcome.
    makeDraft(list, { summary: n.title, quote: n.title, refs: { storyline_node_id: n.node_id } });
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
      rawOverlays.push({ character_id: c.character_id, state_index: i, scene: sc, at: Number.isFinite(st.triggered_at_time) ? st.triggered_at_time : null });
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

  // 4. setup_payoff links. Legacy events are long (up to ~19 min), so a link opens only once a
  // concrete (setup scene, payoff scene) pair has fully aired: per pair max(setup end, payoff end),
  // per link the minimum over its pairs. Pairs whose setup scene starts after the payoff scene
  // point backward in time and are dropped. The winning pair's two scenes are the link evidence.
  const sceneEv = (sc, quote) => ({
    kind: 'knowledge_base', scene_id: sc.scene_id, start: sc.start_time, end: sc.end_time,
    quote: quote == null ? null : quote, precision: 'exact',
  });
  const linkByKey = new Map();
  for (const s of scenes) {
    const fromEv = eventOfScene(s.scene_id);
    if (!fromEv) continue;
    for (const f of arr(s.foreshadow && s.foreshadow.is_setup_for)) {
      const target = f && sceneById.get(f.target_scene);
      const toEv = target && eventOfScene(target.scene_id);
      if (!toEv || toEv.id === fromEv.id) continue;
      if (s.start_time > target.start_time) continue;
      const t = Math.max(s.end_time, target.end_time);
      const key = `${fromEv.id}>${toEv.id}`;
      const prev = linkByKey.get(key);
      if (prev && prev.t <= t) continue;
      linkByKey.set(key, {
        from: fromEv.id, to: toEv.id, t,
        evidence: [sceneEv(s, typeof f.what === 'string' && f.what ? f.what : null), sceneEv(target, null)],
      });
    }
  }
  const rawLinks = [...linkByKey.values()];
  rawLinks.sort((a, b) => a.t - b.t || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const links = rawLinks.map((l, i) => ({
    id: pad('ln', i + 1), type: 'setup_payoff', from: l.from, to: l.to,
    status: 'approved', source: 'legacy', revealed_at: reveal(l.t), evidence: l.evidence,
  }));

  // 5. overlays. Normally an overlay opens at its trigger scene's start, inside the storyline /
  // stance event that contains it. A trigger scene covered by no storyline/stance event (only by
  // the lone-scene event made in step 3, e.g. the S1E5 cold-open blood shot for Rhea's death) is
  // a teaser, not the moment the change is shown. Such an overlay is anchored to the first
  // storyline/stance event starting at or after the trigger scene, and opens at that event's
  // earliest stance trigger timestamp (the moment the viewer is asked about what was just shown),
  // or at the event end when it has no stance trigger. Never earlier than the trigger scene start.
  const stanceTime = new Map(arr(stance && stance.triggers).map(t => [t.trigger_id, t.timestamp]));
  const anchored = (e) => e.legacy_refs.storyline_node_id || e.legacy_refs.stance_trigger_ids;
  const placeOverlay = (o) => {
    const sc = o.scene;
    const covered = events.some(e => anchored(e) && e.scene_ids.includes(sc.scene_id));
    if (!covered) {
      const host = events.filter(e => anchored(e) && e.start >= sc.start_time)
        .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))[0];
      if (host) {
        const ts = arr(host.legacy_refs.stance_trigger_ids).map(id => stanceTime.get(id))
          .filter(t => typeof t === 'number' && t >= host.start);
        const t = ts.length ? Math.min(...ts) : host.end;
        return { t: Math.max(sc.start_time, t, o.at ?? -Infinity), eventId: host.id };
      }
    }
    // plot-level scenes run for minutes: an entry may name the exact second inside its scene
    return { t: Math.max(sc.start_time, o.at ?? -Infinity), eventId: eventOfScene(sc.scene_id).id };
  };
  const placed = rawOverlays.map(o => ({ ...o, ...placeOverlay(o) }));
  placed.sort((a, b) => a.t - b.t
    || a.character_id.localeCompare(b.character_id) || a.state_index - b.state_index);
  const character_overlays = placed.map((o, i) => ({
    id: pad('ov', i + 1),
    ref: { character_id: o.character_id, state_index: o.state_index },
    status: 'approved',
    source: 'legacy',
    revealed_at: reveal(o.t),
    triggered_by_event_id: o.eventId,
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
