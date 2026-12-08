// Beats: the dramatic turns inside a plot-level scene. A beat list is authored per episode
// (scripts/seed/episodes/<video>.beats.json) on the episode timeline; this assigns each beat to
// its scene, checks every story scene is covered edge to edge, and derives who is on screen.

const r3 = (x) => Math.round(x * 1000) / 1000;

// Mutates sceneKb.scenes[*].beats. Throws on a beat list that does not tile its scenes —
// a hand-written file should fail loudly, not be half applied.
function applyBeats(sceneKb, beatDoc, { tolerance = 3 } = {}) {
  const beats = [...(beatDoc.beats || [])].sort((a, b) => a.start - b.start);
  const errors = [];
  const used = new Set();
  for (const scene of sceneKb.scenes || []) {
    delete scene.beats;
    if (scene.scene_type !== 'story') continue;
    const mine = beats.filter(b => b.start >= scene.start_time - tolerance && b.end <= scene.end_time + tolerance);
    if (!mine.length) { errors.push(`${scene.scene_id}: no beats`); continue; }
    if (Math.abs(mine[0].start - scene.start_time) > tolerance) errors.push(`${scene.scene_id}: first beat starts at ${mine[0].start}, scene at ${scene.start_time}`);
    if (Math.abs(mine[mine.length - 1].end - scene.end_time) > tolerance) errors.push(`${scene.scene_id}: last beat ends at ${mine[mine.length - 1].end}, scene at ${scene.end_time}`);
    for (let i = 1; i < mine.length; i++) {
      if (mine[i].start !== mine[i - 1].end) errors.push(`${scene.scene_id}: gap or overlap between beats at ${mine[i - 1].end} / ${mine[i].start}`);
    }
    scene.beats = mine.map((b, i) => {
      used.add(b);
      const start = i === 0 ? scene.start_time : r3(b.start);
      const end = i === mine.length - 1 ? scene.end_time : r3(b.end);
      if (!b.title || !b.summary) errors.push(`${scene.scene_id}: beat ${i + 1} needs a title and a summary`);
      return {
        beat_id: `${scene.scene_id}.b${i + 1}`,
        start_time: start,
        end_time: end,
        title: b.title,
        summary: b.summary,
        // on screen at any point of the beat
        character_ids: (scene.characters || [])
          .filter(c => (c.on_screen || []).some(([x, y]) => x < end && y > start))
          .map(c => c.id),
        source: beatDoc.source || 'authored',
      };
    });
  }
  for (const b of beats) if (!used.has(b)) errors.push(`beat ${b.start}–${b.end} "${b.title}" fits no story scene`);
  if (errors.length) throw new Error(`beats do not tile the scenes:\n  ${errors.join('\n  ')}`);
  return sceneKb.scenes.reduce((n, s) => n + (s.beats ? s.beats.length : 0), 0);
}

module.exports = { applyBeats };
