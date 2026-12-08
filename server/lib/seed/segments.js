// Splits a full episode into model-sized segments cut at plot-friendly points: a cut lands on
// a known shot boundary (when given) inside [start+minLen, start+maxLen], preferring the
// longest dialogue silence and staying near start+target. Never cuts inside a subtitle line.

function silenceAt(t, cues) {
  let prevEnd = -Infinity;
  let nextStart = Infinity;
  for (const c of cues) {
    if (c.start < t && c.end > t) return -1;
    if (c.end <= t && c.end > prevEnd) prevEnd = c.end;
    if (c.start >= t && c.start < nextStart) nextStart = c.start;
  }
  return Math.min(nextStart, t + 30) - Math.max(prevEnd, t - 30);
}

const r3 = (x) => Math.round(x * 1000) / 1000;

// Best cut in [start+minLen, start+maxLen]: a shot boundary (when any) with the longest
// dialogue silence, staying near start+target.
function pickCut({ start, cues = [], shotBounds = [], target = 360, minLen = 240, maxLen = 480 }) {
  const lo = start + minLen;
  const hi = start + maxLen;
  let candidates = shotBounds.filter(t => t >= lo && t <= hi);
  if (!candidates.length) {
    candidates = [];
    for (let t = Math.ceil(lo); t <= hi; t += 1) candidates.push(t);
  }
  let best = null;
  for (const t of candidates) {
    const score = silenceAt(t, cues) - Math.abs(t - (start + target)) / 60;
    if (!best || score > best.score) best = { t, score };
  }
  return r3(best.t);
}

// Rolling split: the next segment starts where the previous segment's unfinished last scene
// starts (that scene is then watched whole by the next call and dropped from the previous
// one). If the unfinished scene began within `minProgress` s of the previous start, rolling
// would not advance, so the next segment starts at the previous end and the merge step joins.
function nextRollingSegment(prev, lastScene, { duration, cues, shotBounds, target, minLen, maxLen, minProgress = 60 }) {
  if (prev.end >= duration - 0.5) return null;
  let start = prev.end;
  let keepUntil = null;
  if (lastScene && lastScene.continues_to_next && lastScene.start >= minProgress) {
    start = r3(prev.start + lastScene.start);
    keepUntil = start;
  }
  const end = duration - start <= maxLen ? r3(duration) : pickCut({ start, cues, shotBounds, target, minLen, maxLen });
  return { keepUntil, next: { index: prev.index + 1, start, end, rolling: true } };
}

function planSegments({ duration, cues = [], shotBounds = [], target = 360, minLen = 240, maxLen = 480 }) {
  if (!(duration > 0)) throw new Error('planSegments: duration must be > 0');
  if (!(minLen > 0 && minLen <= target && target <= maxLen)) {
    throw new Error('planSegments: need 0 < minLen <= target <= maxLen');
  }
  const segments = [];
  let start = 0;
  while (duration - start > maxLen) {
    const cut = pickCut({ start, cues, shotBounds, target, minLen, maxLen });
    segments.push({ index: segments.length + 1, start: r3(start), end: cut });
    start = cut;
  }
  segments.push({ index: segments.length + 1, start: r3(start), end: r3(duration) });
  return segments;
}

// Cues overlapping [start, end), re-timed relative to `start` (the time base the model sees).
function cuesForSegment(cues, { start, end }) {
  const out = [];
  cues.forEach((c, i) => {
    if (c.end <= start || c.start >= end) return;
    out.push({
      srt_index: i,
      start: r3(Math.max(0, c.start - start)),
      end: r3(Math.min(c.end, end) - start),
      text: c.text,
    });
  });
  return out;
}

module.exports = { planSegments, pickCut, nextRollingSegment, cuesForSegment, silenceAt };
