// Scenes cut by plot (Seed 拉片) run for minutes, and their summary fields describe the WHOLE
// scene — plot.fact for a scene that starts with a greeting already says how it ends. Until
// the cursor reaches the scene's end, readers get a view rebuilt from the timed evidence that
// has aired so far; from the end on, the full scene. Scenes without timed evidence (the older
// shot-level KBs, a few seconds each) pass through untouched.

function hasTimedEvidence(scene) {
  return !!scene && scene.analysis_source === 'seed_video_v1';
}

function firstSeen(c) {
  const starts = [...(c.on_screen || []), ...(c.voice_only || [])].map(iv => iv[0]).filter(Number.isFinite);
  return starts.length ? Math.min(...starts) : null;
}

// Symbols that carry evidence_t follow the same rule as every other timed item.
function symbolsAsOf(symbols, t) {
  return (symbols || []).filter(s => !Number.isFinite(s.evidence_t) || s.evidence_t <= t);
}

function sceneAsOf(scene, t) {
  if (!hasTimedEvidence(scene) || !Number.isFinite(t) || t >= scene.end_time) return scene;
  const upTo = (items, key) => (items || []).filter(x => Number(x[key]) <= t);
  const visual = upTo(scene.visual_evidence, 't').map((v) => {
    // a detail can be on screen before the line that explains it is spoken
    if (!v.role || v.role.meaning_revealed_at <= t) return v;
    const { role, ...bare } = v;
    return bare;
  });
  // beats that have finished tell what has happened so far; the beat in progress adds only
  // what has been seen since it began
  const doneBeats = (scene.beats || []).filter(b => b.end_time <= t);
  const beatStart = doneBeats.length ? doneBeats[doneBeats.length - 1].end_time : scene.start_time;
  const fact = [
    scene.location ? `地点：${scene.location}。` : '',
    ...doneBeats.map(b => b.summary),
    ...(scene.beats ? visual.filter(v => v.t >= beatStart) : visual).slice(-4).map(v => v.description),
  ].filter(Boolean).join(' ');
  return {
    ...scene,
    _as_of: t,
    title: null,
    dramatic_goal: null,
    conflict: null,
    tags: [],
    plot: { fact: fact || null, reading: null, deep_reading: null },
    narrative: scene.narrative ? { phase: scene.narrative.phase, importance: scene.narrative.importance, tension: null, role: null, should_hint: false } : null,
    shot: scene.shot ? { framing: scene.shot.framing, camera: scene.shot.camera, light: scene.shot.light, evidence_basis: scene.shot.evidence_basis } : null,
    shots: upTo(scene.shots, 't'),
    characters: (scene.characters || []).filter((c) => {
      const s = firstSeen(c);
      return s != null && s <= t;
    }).map(c => ({ ...c, emotion: null, action: null })),
    foreshadow: { is_setup_for: [], is_payoff_of: (scene.foreshadow && scene.foreshadow.is_payoff_of) || [], setup_hint: null },
    subtitles: upTo(scene.subtitles, 'start'),
    key_dialogue: upTo(scene.key_dialogue, 'start'),
    visual_evidence: visual,
    knowledge_cues: upTo(scene.knowledge_cues, 't'),
    symbols: symbolsAsOf(scene.symbols, t),
    ...(scene.beats ? { beats: doneBeats } : {}),
  };
}

// Characters whose on-screen interval covers t (± slack). Null when the scene has no intervals.
function onScreenAt(scene, t, slack = 2) {
  if (!hasTimedEvidence(scene)) return null;
  return (scene.characters || [])
    .filter(c => (c.on_screen || []).some(([a, b]) => a - slack <= t && t <= b + slack))
    .map(c => c.id);
}

// Characters seen within the last `near` seconds up to t (never ahead of t). Null when untimed.
function seenNear(scene, t, near = 20) {
  if (!hasTimedEvidence(scene)) return null;
  return (scene.characters || [])
    .filter(c => [...(c.on_screen || []), ...(c.voice_only || [])].some(([a, b]) => a <= t && b >= t - near))
    .map(c => c.id);
}

// Hotspot window: with timed symbols, a symbol is "current" for `windowS` seconds from its
// evidence second. Returns { key, start, end, symbols } — key changes whenever the set changes,
// so a client keyed on scene id treats each window as a new scene. Null for untimed scenes.
function symbolWindowAt(scene, t, windowS = 10) {
  const timed = ((scene && scene.symbols) || []).filter(s => Number.isFinite(s.evidence_t));
  if (!scene || !timed.length) return null;
  const active = timed.filter(s => s.evidence_t <= t && t < s.evidence_t + windowS);
  if (!active.length) {
    const next = timed.map(s => s.evidence_t).filter(x => x > t).sort((a, b) => a - b)[0];
    return { key: `${scene.scene_id}@idle`, start: t, end: next ?? scene.end_time, symbols: [] };
  }
  const start = Math.min(...active.map(s => s.evidence_t));
  return { key: `${scene.scene_id}@${start}`, start, end: start + windowS, symbols: active };
}

module.exports = { sceneAsOf, onScreenAt, seenNear, symbolWindowAt, hasTimedEvidence };
