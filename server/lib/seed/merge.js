// Pure post-processing of pass-1 output: segment time → episode time, coverage repair,
// cross-segment scene joins (flags + continuity checks), character / dialogue validation,
// old→new scene mapping and the draft scene KB. Every repair or rejection lands in `issues`.

const r3 = (x) => Math.round(x * 1000) / 1000;
const UNKNOWN_RE = /^unknown_\d+$/;

function normText(s) {
  return String(s || '').replace(/[\s\-—–·,，。.!！?？:：;；"'“”‘’…、/]/g, '');
}

function clampInterval([a, b], lo, hi) {
  const s = Math.max(lo, Math.min(a, b));
  const e = Math.min(hi, Math.max(a, b));
  return e > s ? [r3(s), r3(e)] : null;
}

// One segment's model output → scenes on the episode timeline (no merging yet).
function absolutizeSegment(data, segment, { rosterIds, cues, fps, issues }) {
  const off = segment.start;
  // keep_until: a rolling successor re-watched this segment's unfinished tail scene
  const segLen = (segment.keep_until ?? segment.end) - segment.start;
  const tag = `seg${segment.index}`;
  const unknownMap = new Map();
  const mapChar = (id, where) => {
    if (rosterIds.has(id)) return id;
    const key = UNKNOWN_RE.test(id) ? id : `invalid:${id}`;
    if (!UNKNOWN_RE.test(id)) issues.push({ kind: 'invalid_character_id', where, value: id });
    if (!unknownMap.has(key)) unknownMap.set(key, `unknown_s${segment.index}_${unknownMap.size + 1}`);
    return unknownMap.get(key);
  };
  const T = (t) => r3(off + Math.max(0, Math.min(segLen, Number(t) || 0)));

  const scenes = (data.scenes || [])
    .map(s => ({ ...s, start: Number(s.start), end: Number(s.end) }))
    .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end))
    .filter(s => s.start < segLen - 0.5)
    .sort((a, b) => a.start - b.start);

  // coverage repair in segment time: contiguous from 0 to segLen
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    const want = i === 0 ? 0 : scenes[i - 1].end;
    if (Math.abs(s.start - want) > 3) {
      issues.push({ kind: s.start > want ? 'coverage_gap' : 'coverage_overlap', where: `${tag}/${s.local_id}`, value: [r3(off + want), r3(off + s.start)] });
    }
    s.start = want;
    if (s.end <= s.start) s.end = Math.min(segLen, s.start + 1);
  }
  if (scenes.length) {
    const last = scenes[scenes.length - 1];
    if (Math.abs(last.end - segLen) > 3) issues.push({ kind: 'coverage_tail', where: `${tag}/${last.local_id}`, value: [r3(off + last.end), segment.end] });
    last.end = segLen;
  } else {
    issues.push({ kind: 'empty_segment', where: tag });
  }

  return scenes.map((s) => {
    const where = `${tag}/${s.local_id}`;
    const start = T(s.start);
    const end = T(s.end);
    const chars = [];
    for (const c of s.characters || []) {
      const id = mapChar(c.id, where);
      const on = (c.on_screen || []).map(iv => clampInterval(iv.map(T), start, end)).filter(Boolean);
      const voice = (c.voice_only || []).map(iv => clampInterval(iv.map(T), start, end)).filter(Boolean);
      const prev = chars.find(x => x.id === id);
      if (prev) {
        prev.on_screen.push(...on);
        prev.voice_only.push(...voice);
        continue;
      }
      chars.push({
        id, on_screen: on, voice_only: voice,
        evidence: c.evidence || [], confidence: c.confidence, role_in_scene: c.role_in_scene,
        action: c.action ?? null, emotion: c.emotion ?? null, note: c.note ?? null,
        interval_precision_sec: fps ? r3(1 / fps) : null,
      });
    }
    const dialogue = [];
    for (const d of s.key_dialogue || []) {
      const hit = matchCue(d, { cues, absT: T(d.t) });
      if (!hit) {
        issues.push({ kind: 'dialogue_not_in_subtitles', where, value: d.line });
        continue;
      }
      dialogue.push({
        srt_index: hit.index, start: r3(hit.cue.start), end: r3(hit.cue.end),
        speaker_id: d.speaker_id ? mapChar(d.speaker_id, where) : null,
        speaker_basis: d.speaker_basis, line: cueLine(hit.cue.text, d.line), cue_text: hit.cue.text,
      });
    }
    return {
      segment: segment.index, local_id: s.local_id, start, end, type: s.type,
      continues_from_previous: !!s.continues_from_previous, continues_to_next: !!s.continues_to_next,
      boundary_reason: s.boundary_reason, title: s.title, location: s.location,
      dramatic_goal: s.dramatic_goal ?? null, conflict: s.conflict ?? null,
      plot_fact: s.plot_fact, plot_reading: s.plot_reading, narrative: s.narrative,
      characters: chars, key_dialogue: dialogue, shot: s.shot,
      shots: (s.shots || []).map(x => ({ ...x, t: T(x.t) })),
      visual_evidence: (s.visual_evidence || []).map(v => ({
        ...v, t: T(v.t), character_ids: (v.character_ids || []).map(id => mapChar(id, where)),
      })),
      knowledge_cues: (s.knowledge_cues || []).map(k => ({ ...k, t: T(k.t), character_id: mapChar(k.character_id, where) })),
      tags: s.tags || [],
    };
  });
}

// A quoted line must be (part of) a real cue near the claimed time: first the cue the model
// cited, otherwise any cue within ±8 s whose text contains the line or vice versa.
function matchCue(d, { cues, absT }) {
  const line = normText(d.line);
  if (!line) return null;
  const ok = (cue) => {
    const t = normText(cue.text);
    return t && (t.includes(line) || line.includes(t));
  };
  if (Number.isInteger(d.srt_index) && cues[d.srt_index] && ok(cues[d.srt_index])) {
    return { index: d.srt_index, cue: cues[d.srt_index] };
  }
  let best = null;
  cues.forEach((cue, index) => {
    if (cue.end < absT - 8 || cue.start > absT + 8 || !ok(cue)) return;
    const dist = Math.abs(cue.start - absT);
    if (!best || dist < best.dist) best = { index, cue, dist };
  });
  return best;
}

// A cue may hold two speakers ("- 你今天要捕什么?\n- 鹿"): credit only the cue line(s) the
// model quoted, verbatim from the subtitle, without the dialogue dash.
function cueLine(cueText, quoted) {
  const q = normText(quoted);
  const parts = String(cueText).split('\n').map(p => p.replace(/^\s*-\s*/, '').trim()).filter(Boolean);
  const hits = parts.filter(p => {
    const t = normText(p);
    return t && (q.includes(t) || t.includes(q));
  });
  return (hits.length ? hits : parts).join('\n');
}

function speakingCast(scene) {
  return new Set(scene.characters
    .filter(c => c.role_in_scene !== 'background' && c.on_screen.length && !c.id.startsWith('unknown_'))
    .map(c => c.id));
}

function sameLocation(a, b) {
  const x = normText(a);
  const y = normText(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const v of a) if (b.has(v)) inter++;
  return inter / (a.size + b.size - inter);
}

// Join the last scene of segment i with the first of segment i+1 only when both flags say so
// AND location + cast agree, or when place and named cast are (nearly) identical. Anything
// weaker is reported for review, not merged.
function mergeAcrossSegments(scenesBySegment, { issues }) {
  const out = [];
  for (const scenes of scenesBySegment) {
    if (!scenes.length) continue;
    const prev = out[out.length - 1];
    const first = scenes[0];
    if (prev && prev.segment !== first.segment) {
      const flagged = prev.continues_to_next || first.continues_from_previous;
      const both = prev.continues_to_next && first.continues_from_previous;
      const loc = sameLocation(prev.location, first.location);
      const cast = jaccard(speakingCast(prev), speakingCast(first));
      // strong continuity (same place, same named cast) joins even without the flags: a cut
      // can land just after a scene the model did not mark as continuing
      const castA = speakingCast(prev);
      // a sliver (< 5 s) in the same place on either side of the cut is the other scene's tail
      const sliver = loc && (first.end - first.start < 5 || prev.end - prev.start < 5);
      const strong = (loc && castA.size > 0 && cast >= 0.8) || sliver;
      if ((both && loc && cast >= 0.5) || strong) {
        out[out.length - 1] = joinScenes(prev, first);
        out.push(...scenes.slice(1));
        continue;
      }
      if (flagged || (loc && cast >= 0.5)) {
        issues.push({
          kind: 'cross_segment_join_rejected',
          where: `seg${prev.segment}/${prev.local_id} + seg${first.segment}/${first.local_id}`,
          value: { both_flags: both, same_location: loc, cast_overlap: r3(cast) },
        });
      }
    }
    out.push(...scenes);
  }
  return out;
}

function joinScenes(a, b) {
  const chars = a.characters.map(c => ({ ...c, on_screen: [...c.on_screen], voice_only: [...c.voice_only] }));
  for (const c of b.characters) {
    const hit = chars.find(x => x.id === c.id);
    if (hit) {
      hit.on_screen.push(...c.on_screen);
      hit.voice_only.push(...c.voice_only);
      hit.evidence = [...new Set([...hit.evidence, ...c.evidence])];
    } else {
      chars.push(c);
    }
  }
  return {
    ...a,
    end: b.end,
    continues_to_next: b.continues_to_next,
    joined_from: [`seg${a.segment}/${a.local_id}`, `seg${b.segment}/${b.local_id}`],
    characters: chars,
    key_dialogue: [...a.key_dialogue, ...b.key_dialogue],
    shots: [...a.shots, ...b.shots],
    visual_evidence: [...a.visual_evidence, ...b.visual_evidence],
    knowledge_cues: [...a.knowledge_cues, ...b.knowledge_cues],
    tags: [...new Set([...a.tags, ...b.tags])],
    boundary_reason: a.boundary_reason,
  };
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

// Every old scene → the new scene it overlaps most; and the reverse list per new scene.
function mapOldScenes(oldScenes, newScenes) {
  const oldToNew = {};
  const newToOld = Object.fromEntries(newScenes.map(s => [s.scene_id, []]));
  for (const o of oldScenes) {
    let best = null;
    for (const n of newScenes) {
      const ov = overlap(o.start_time, o.end_time, n.start_time, n.end_time);
      if (ov > 0 && (!best || ov > best.ov)) best = { id: n.scene_id, ov };
    }
    oldToNew[o.scene_id] = best ? best.id : null;
    if (best) newToOld[best.id].push(o.scene_id);
  }
  return { oldToNew, newToOld };
}

// Characters the old face pipeline put in a new scene's time span vs what Seed saw there.
function recheckOldCharacters(oldScenes, newScenes) {
  const rows = [];
  for (const n of newScenes) {
    const oldIds = new Set();
    for (const o of oldScenes) {
      if (overlap(o.start_time, o.end_time, n.start_time, n.end_time) <= 0) continue;
      for (const c of o.characters || []) if (c && (c.id || c.character_id)) oldIds.add(c.id || c.character_id);
    }
    const newIds = new Set(n.characters.filter(c => c.on_screen.length).map(c => c.id));
    const oldOnly = [...oldIds].filter(id => !newIds.has(id));
    const newOnly = [...newIds].filter(id => !oldIds.has(id) && !id.startsWith('unknown_'));
    if (oldOnly.length || newOnly.length) rows.push({ scene_id: n.scene_id, start: n.start_time, end: n.end_time, old_only: oldOnly, new_only: newOnly });
  }
  return rows;
}

function buildSceneKb(scenes, { meta, cues }) {
  const kbScenes = scenes.map((s, i) => {
    const scene_id = `s${String(i + 1).padStart(3, '0')}`;
    return {
      scene_id,
      start_time: s.start,
      end_time: s.end,
      keyframe: `frames/${meta.video_id}/seed-${scene_id}.jpg`,
      title: s.title,
      plot: { fact: s.plot_fact, reading: s.plot_reading, deep_reading: null },
      narrative: s.narrative ? { ...s.narrative, should_hint: (s.narrative.importance || 0) >= 0.6 } : null,
      shot: { ...s.shot, evidence_basis: 'video' },
      shots: s.shots,
      characters: s.characters.map(c => ({
        id: c.id, emotion: c.emotion, action: c.action, motivation_shift: null,
        dramatic_position: c.role_in_scene, on_screen: c.on_screen, voice_only: c.voice_only,
        evidence: c.evidence, confidence: c.confidence, note: c.note,
        interval_precision_sec: c.interval_precision_sec,
      })),
      characters_on_screen: [],
      foreshadow: { is_setup_for: [], is_payoff_of: [], setup_hint: null },
      tags: s.tags,
      spoiler_level: 0,
      scene_type: s.type,
      location: s.location,
      dramatic_goal: s.dramatic_goal,
      conflict: s.conflict,
      boundary_reason: s.boundary_reason,
      subtitles: cues
        .filter(c => c.start < s.end && c.end > s.start)
        .map(c => ({ start: r3(c.start), end: r3(c.end), text: c.text })),
      key_dialogue: s.key_dialogue,
      visual_evidence: s.visual_evidence,
      knowledge_cues: s.knowledge_cues,
      analysis_source: 'seed_video_v1',
      seed_source: s.joined_from || [`seg${s.segment}/${s.local_id}`],
    };
  });
  return {
    video_id: meta.video_id,
    title: meta.title,
    show_id: meta.show_id,
    season: Number(/S(\d+)/.exec(meta.episode)[1]),
    episode: meta.episode,
    // readers resolve the cursor episode through episode_map; without it retrieval returns nothing
    episode_map: kbScenes.length ? [{ from_scene: kbScenes[0].scene_id, to_scene: kbScenes[kbScenes.length - 1].scene_id, episode: meta.episode }] : [],
    duration: meta.duration,
    generated_by: 'scripts/seed/run_episode.js',
    generated_at: new Date().toISOString(),
    model: meta.model,
    scenes: kbScenes,
  };
}

module.exports = {
  absolutizeSegment, matchCue, mergeAcrossSegments, mapOldScenes, recheckOldCharacters,
  buildSceneKb, normText,
};
