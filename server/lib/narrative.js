// Cursor-gated reader for the per-episode narrative layer (spoiler-safe).
const fs = require('fs');
const kbPaths = require('./kb-paths');
const { isEligible, epToNum } = require('./retrieval/temporal-filter');
const { revealLte } = require('./narrative-schema');

const cache = new Map();

function loadNarrative(videoId) {
  if (cache.has(videoId)) return cache.get(videoId);
  const file = kbPaths.narrativeKb(videoId);
  let doc = null;
  if (fs.existsSync(file)) doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.set(videoId, doc);
  return doc;
}

const EMPTY = () => ({ events: [], claims: [], links: [], beliefs: [], questions: [], overlays: [] });

function getNarrativeAt(videoId, cursor, opts = {}) {
  const doc = opts.doc !== undefined ? opts.doc : loadNarrative(videoId);
  const out = EMPTY();
  // Fail closed: no cursor, no doc, or cursor for another show/video/untimed.
  if (!doc || !cursor) return out;
  if (cursor.show_id !== doc.show_id || cursor.video_id !== doc.video_id) return out;
  if (typeof cursor.cursorTime !== 'number') return out;

  const now = { episode: cursor.episode, t: cursor.cursorTime };
  const reached = (p) => {
    if (!p) return false;
    // null t = unknown moment: only safe once the whole episode is behind the cursor.
    if (p.t == null) {
      const a = epToNum(p.episode);
      const b = epToNum(now.episode);
      return a != null && b != null && a < b;
    }
    return revealLte(p, now);
  };
  // Keep only evidence entries whose end (or start) is already reached.
  const evidenceAt = (list, episode) => (Array.isArray(list) ? list : []).filter((ev) => {
    if (!ev) return false;
    const t = ev.end_time ?? ev.end ?? ev.start_time ?? ev.start;
    return typeof t === 'number' && reached({ episode, t });
  });

  const visible = (r) => {
    if (!r || r.status === 'rejected') return false;
    const ra = r.revealed_at;
    // narrative records must carry a numeric t; never treat as baseline.
    if (!ra || typeof ra.t !== 'number') return false;
    return isEligible({
      show_id: doc.show_id,
      video_id: doc.video_id,
      available_from_episode: ra.episode,
      available_from_time: ra.t,
    }, { ...cursor, crossVideo: false });
  };

  const events = (doc.events || []).filter(visible).map((e) => {
    const ep = e.revealed_at.episode;
    const summaryOut = typeof e.end === 'number' && reached({ episode: ep, t: e.end });
    const orderOut = reached(e.story_order_revealed_at);
    return {
      ...e,
      evidence: evidenceAt(e.evidence, ep),
      legacy_refs: summaryOut ? e.legacy_refs : null,
      summary: summaryOut ? e.summary : null,
      // model gap events carry a title; it can name the outcome, so it is gated like summary
      ...(e.title !== undefined ? { title: summaryOut ? e.title : null } : {}),
      story_order: orderOut ? e.story_order : null,
    };
  });
  const eventIds = new Set(events.map(e => e.id));

  const claims = (doc.claims || []).filter(visible).map(c => (
    ({ ...c, evidence: evidenceAt(c.evidence, c.revealed_at.episode), truth: reached(c.truth_revealed_at) ? c.truth : 'unknown' })
  ));
  const claimIds = new Set(claims.map(c => c.id));

  const known = new Set([...eventIds, ...claimIds]);
  const links = (doc.links || []).filter(l => visible(l) && known.has(l.from) && known.has(l.to));
  const beliefs = (doc.beliefs || []).filter(b => visible(b) && claimIds.has(b.claim_id))
    .map(b => ({ ...b, evidence: evidenceAt(b.evidence, b.revealed_at.episode) }));

  const questions = [];
  for (const q of doc.questions || []) {
    if (!q || q.status === 'rejected') continue;
    const timeline = (q.status_timeline || []).filter(
      s => s && s.from && typeof s.from.t === 'number' && reached(s.from));
    const last = timeline[timeline.length - 1];
    if (!last) continue;
    const onlyClaims = (ids) => (ids || []).filter(id => claimIds.has(id));
    questions.push({
      ...q,
      status: last.status,
      evidence: evidenceAt(q.evidence, last.from.episode),
      evidence_claim_ids: onlyClaims(last.evidence_claim_ids),
      related_event_ids: (q.related_event_ids || []).filter(id => eventIds.has(id)),
      status_timeline: timeline.map(s => ({ ...s, evidence_claim_ids: onlyClaims(s.evidence_claim_ids) })),
    });
  }

  const overlays = (doc.character_overlays || []).filter(visible);
  return { events, claims, links, beliefs, questions, overlays };
}

module.exports = { loadNarrative, getNarrativeAt };
