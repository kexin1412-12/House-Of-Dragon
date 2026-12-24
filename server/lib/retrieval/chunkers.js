const crypto = require('crypto');
const { epToNum } = require('./temporal-filter');

function hashContent(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex');
}

function sceneIdNum(sid) {
  const m = String(sid || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function episodeForScene(kb, sceneId) {
  const n = sceneIdNum(sceneId);
  for (const m of kb.episode_map || []) {
    const from = sceneIdNum(m.from_scene), to = sceneIdNum(m.to_scene);
    if (n != null && from != null && to != null && n >= from && n <= to) return m.episode || null;
  }
  return null;
}

function makeChunk({ kb, id, knowledge_type, content, retrieval_text, scene_id, episode, time, character_ids }) {
  return {
    id, knowledge_type, content,
    retrieval_text: retrieval_text || content,
    show_id: kb.show_id, video_id: kb.video_id,
    season: kb.season, episode, scene_id,
    start_time: null, end_time: null,
    available_from_episode: episode, available_from_time: time,
    character_ids: character_ids || [], location_ids: [], symbol_ids: [],
    source_type: 'scene_kb', canonicality: 'episode_verified',
    canon_layer: 'screen_canon', authority_class: 'screen_content',
    confidence: 0.9, spoiler_level: 0,
    embedding_model: null, schema_version: 1,
    // Hash the embedded text (retrieval_text), so re-embed triggers when it changes.
    content_hash: hashContent(retrieval_text || content), embedding: null,
  };
}

function sceneCharacterIds(scene) {
  const ids = [];
  for (const value of scene?.characters || []) {
    const id = typeof value === 'string' ? value : (value?.id || value?.character_id);
    if (id) ids.push(id);
  }
  for (const value of scene?.characters_on_screen || []) {
    const id = typeof value === 'string' ? value : (value?.character_id || value?.id);
    if (id) ids.push(id);
  }
  return [...new Set(ids)];
}

function sceneRetrievalTerms(scene) {
  const location = typeof scene?.location === 'string'
    ? scene.location
    : (scene?.location?.label_zh || scene?.location?.name || '');
  return [...sceneCharacterIds(scene), ...(scene?.tags || []), location].filter(Boolean);
}

// Very short cuts (the recap video averages only a few seconds per scene) are
// grouped into a spoiler-safe semantic window. A window never crosses episodes,
// spans at most ~30 seconds and contains at most 6 source scenes. Long scenes stay
// independent. available_from_time is the END of the window so later facts in the
// same window cannot leak early.
function groupSceneWindows(kb, { maxSeconds = 30, maxScenes = 6 } = {}) {
  const groups = [];
  let current = [];
  let currentEpisode = null;
  const flush = () => { if (current.length) groups.push(current); current = []; };

  for (const scene of kb.scenes || []) {
    const episode = episodeForScene(kb, scene.scene_id);
    const wouldSpan = current.length
      ? Number(scene.end_time) - Number(current[0].start_time) > maxSeconds
      : false;
    if (current.length && (episode !== currentEpisode || wouldSpan || current.length >= maxScenes)) flush();
    if (!current.length) currentEpisode = episode;
    current.push(scene);
  }
  flush();
  return groups;
}

function chunkScenes(kb) {
  const out = [];
  for (const scene of kb.scenes || []) {
    const episode = episodeForScene(kb, scene.scene_id);
    const characterIds = sceneCharacterIds(scene);
    for (const beat of scene.visual_beats || []) {
      const parts = [beat.meaning, beat.aesthetic_reading, ...(beat.thematic_mirrors || [])].filter(Boolean);
      if (parts.length === 0) continue;
      const content = parts.join('\n');
      out.push(makeChunk({
        kb, id: `${kb.video_id}:scene:${scene.scene_id}:${beat.beat_id}:reading`,
        knowledge_type: 'scene_reading', content,
        retrieval_text: [content, ...sceneRetrievalTerms(scene)].join(' '),
        scene_id: scene.scene_id, episode,
        time: typeof beat.start_time === 'number' ? beat.start_time : scene.start_time,
        character_ids: characterIds,
      }));
    }
    // Plot-level scenes carry beats: each becomes a fact chunk that opens when the beat ends,
    // so a five-minute scene is retrievable turn by turn instead of only after it finishes.
    for (const beat of scene.beats || []) {
      const lines = (scene.subtitles || [])
        .filter(c => c && c.start >= beat.start_time && c.start < beat.end_time)
        .map(c => String(c.text || '').replace(/\n/g, ' ')).filter(Boolean);
      const content = [`${scene.scene_id}·${beat.title}：${beat.summary}`, lines.length ? `台词：${lines.join(' ')}` : null]
        .filter(Boolean).join('\n');
      out.push(makeChunk({
        kb, id: `${kb.video_id}:scene:${scene.scene_id}:${beat.beat_id}:fact`,
        knowledge_type: 'scene_fact', content,
        // match on who and where only: the scene's tags describe the whole scene
        retrieval_text: [content, ...(beat.character_ids || []), typeof scene.location === 'string' ? scene.location : ''].filter(Boolean).join(' '),
        scene_id: scene.scene_id, episode, time: beat.end_time,
        character_ids: (beat.character_ids && beat.character_ids.length) ? beat.character_ids : characterIds,
      }));
    }
    const tap = scene.tapestry_meta_reading;
    if (tap && typeof tap === 'object') {
      const content = Object.values(tap).filter(v => typeof v === 'string').join('\n');
      if (content) {
        out.push(makeChunk({
          kb, id: `${kb.video_id}:scene:${scene.scene_id}:tapestry:reading`,
          knowledge_type: 'scene_reading', content,
          scene_id: scene.scene_id, episode, time: scene.start_time,
          character_ids: characterIds,
        }));
      }
    }
  }

  for (const group of groupSceneWindows(kb)) {
    const first = group[0];
    const last = group[group.length - 1];
    const episode = episodeForScene(kb, first.scene_id);
    const characterIds = [...new Set(group.flatMap(sceneCharacterIds))];
    const terms = [...new Set(group.flatMap(sceneRetrievalTerms))];
    const suffix = first.scene_id === last.scene_id ? first.scene_id : `${first.scene_id}-${last.scene_id}`;
    const availableAt = Number.isFinite(Number(last.end_time)) ? Number(last.end_time) : Number(first.start_time);

    const facts = [];
    for (const scene of group) {
      if (scene.plot?.fact) facts.push(`${scene.scene_id}：${scene.plot.fact}`);
      // scenes with beats already carry their dialogue in the beat chunks
      const subtitles = scene.beats && scene.beats.length ? [] : (scene.subtitles || []).map(s => s?.text).filter(Boolean);
      if (subtitles.length) facts.push(`${scene.scene_id}台词：${subtitles.join(' ')}`);
    }
    if (facts.length) {
      const content = facts.join('\n');
      out.push(makeChunk({
        kb, id: `${kb.video_id}:scene-window:${suffix}:fact`, knowledge_type: 'scene_fact',
        content, retrieval_text: [content, ...terms].join(' '), scene_id: first.scene_id,
        episode, time: availableAt, character_ids: characterIds,
      }));
    }

    const readings = [];
    for (const scene of group) {
      const parts = [
        scene.plot?.reading,
        scene.narrative?.role,
        scene.shot?.intent,
        scene.shot?.emotion,
        scene.foreshadow?.setup_hint,
      ].filter(Boolean);
      if (parts.length) readings.push(`${scene.scene_id}：${parts.join('；')}`);
    }
    if (readings.length) {
      const content = readings.join('\n');
      out.push(makeChunk({
        kb, id: `${kb.video_id}:scene-window:${suffix}:reading`, knowledge_type: 'scene_reading',
        content, retrieval_text: [content, ...terms].join(' '), scene_id: first.scene_id,
        episode, time: availableAt, character_ids: characterIds,
      }));
    }
  }
  return out;
}

function charChunk({ meta, id, knowledge_type, content, episode, character_ids, confidence, retrieval_text, triggered_by_scene_id, triggered_at_time }) {
  return {
    id, knowledge_type, content, retrieval_text: retrieval_text || content,
    show_id: meta.show_id, video_id: meta.video_id, season: meta.season,
    episode, scene_id: null, start_time: null, end_time: null,
    available_from_episode: episode, available_from_time: null,
    // scene of `episode` that triggered this entry; timeCharacterChunks turns it into a time
    triggered_by_scene_id: triggered_by_scene_id || null,
    // exact second inside that scene (plot-level scenes run for minutes; the start is too early)
    triggered_at_time: Number.isFinite(triggered_at_time) ? triggered_at_time : null,
    character_ids, location_ids: [], symbol_ids: [],
    source_type: 'character_kb', canonicality: 'episode_verified',
    canon_layer: 'screen_canon', authority_class: 'screen_content',
    confidence: confidence == null ? 0.85 : confidence, spoiler_level: 0,
    embedding_model: null, schema_version: 1,
    content_hash: hashContent(retrieval_text || content), embedding: null,
  };
}

// 名称词：给某个角色 id 拼出中文名/别名/家族/身份，注入 retrieval_text 以便
// 按人名提问（"阿莉森特和雷妮拉的关系"）能命中——content 保持干净不动（spec §4）。
function nameTermsFor(charDb, id) {
  const ch = ((charDb && charDb.characters) || []).find(c => c.character_id === id);
  if (!ch) return '';
  return [ch.display_name_zh, ch.canonical_name, ...(ch.aliases || []), ch.short_identity_zh, ch.house]
    .filter(Boolean).join(' ');
}

function chunkCharacters(charDb, meta) {
  const out = [];
  for (const ch of (charDb && charDb.characters) || []) {
    const cid = ch.character_id;
    const names = nameTermsFor(charDb, cid);
    for (const [i, st] of (ch.state_timeline || []).entries()) {
      const content = [st.title_zh, st.political_role_zh, st.safe_summary_zh].filter(Boolean).join(' / ');
      if (!content) continue;
      out.push(charChunk({ meta, id: `${meta.show_id}:char:${cid}:state:${i}`, knowledge_type: 'character_state', content, retrieval_text: `${content} ${names}`.trim(), episode: st.from || 'S01E01', character_ids: [cid], triggered_by_scene_id: st.triggered_by_scene_id, triggered_at_time: st.triggered_at_time }));
    }
    for (const [i, mo] of (ch.motivations_timeline || []).entries()) {
      const content = [mo.motivation_zh, mo.evidence_zh].filter(Boolean).join(' — ');
      if (!content) continue;
      out.push(charChunk({ meta, id: `${meta.show_id}:char:${cid}:motive:${i}`, knowledge_type: 'character_motivation', content, retrieval_text: `${content} ${names}`.trim(), episode: mo.from || 'S01E01', character_ids: [cid], triggered_by_scene_id: mo.triggered_by_scene_id, triggered_at_time: mo.triggered_at_time }));
    }
  }
  for (const [i, rel] of ((charDb && charDb.relationships) || []).entries()) {
    const relNames = [nameTermsFor(charDb, rel.source), nameTermsFor(charDb, rel.target)].filter(Boolean).join(' ');
    for (const [j, t] of (rel.timeline || []).entries()) {
      const content = [t.relation_zh || t.relation_en, t.summary_zh, t.evidence_zh].filter(Boolean).join(' — ');
      if (!content) continue;
      out.push(charChunk({ meta, id: `${meta.show_id}:rel:${i}:${j}`, knowledge_type: 'character_relationship', content, retrieval_text: `${content} ${relNames}`.trim(), episode: t.from || 'S01E01', character_ids: [rel.source, rel.target].filter(Boolean), triggered_by_scene_id: t.triggered_by_scene_id, triggered_at_time: t.triggered_at_time }));
    }
  }
  return out;
}

const CHARACTER_TYPES = new Set(['character_state', 'character_motivation', 'character_relationship']);

// Character KB entries carry only an episode key, so without this step an entry that changes
// inside an episode ("killed by Daemon") is visible from second 0 of that episode. For each
// processed episode, a character chunk whose entry is keyed to that episode AND names a trigger
// scene that exists in THAT episode's scene KB gets available_from_time = the scene's start
// (scene ids repeat across videos, so they are never resolved against another episode's KB).
// `floors` (optional, scene_id -> t) can push the time later; see overlaySceneFloors.
// episodeTimes: Map(episode -> { sceneKb, floors? }). Pure: returns new chunk objects.
function timeCharacterChunks(chunks, episodeTimes) {
  return (chunks || []).map((c) => {
    if (!c || !CHARACTER_TYPES.has(c.knowledge_type) || c.available_from_time != null || !c.triggered_by_scene_id) return c;
    const ep = episodeTimes && episodeTimes.get(c.available_from_episode);
    if (!ep || !ep.sceneKb) return c;
    const scene = (ep.sceneKb.scenes || []).find(s => s && s.scene_id === c.triggered_by_scene_id);
    if (!scene || !Number.isFinite(Number(scene.start_time))) return c;
    const floor = ep.floors && ep.floors.get(scene.scene_id);
    const at = Number.isFinite(c.triggered_at_time) ? c.triggered_at_time : -Infinity;
    const t = Math.max(Number(scene.start_time), at, Number.isFinite(floor) ? floor : -Infinity);
    return { ...c, available_from_time: t };
  });
}

// A legacy overlay may open later than its trigger scene (narrative-legacy step 5: a teaser
// trigger scene is re-anchored to the moment the change is actually shown). Every character
// entry triggered by the same scene describes the same change, so it inherits that later time.
// Returns Map(scene_id -> latest overlay revealed_at.t) for non-rejected state overlays.
function overlaySceneFloors(narrative, charDb) {
  const floors = new Map();
  if (!narrative) return floors;
  const chars = new Map(((charDb && charDb.characters) || []).map(c => [c.character_id, c]));
  for (const o of narrative.character_overlays || []) {
    if (!o || o.status === 'rejected' || !o.ref || !o.revealed_at || typeof o.revealed_at.t !== 'number') continue;
    if (o.revealed_at.episode !== narrative.episode) continue;
    const st = ((chars.get(o.ref.character_id) || {}).state_timeline || [])[o.ref.state_index];
    const sid = st && st.from === narrative.episode && st.triggered_by_scene_id;
    if (!sid) continue;
    floors.set(sid, Math.max(floors.get(sid) ?? -Infinity, o.revealed_at.t));
  }
  return floors;
}

function genericChunk({ meta, id, knowledge_type, content, episode, character_ids, source_type, confidence,
  canon_layer, authority_class, source_id, source_url }) {
  return {
    id, knowledge_type, content, retrieval_text: content,
    show_id: meta.show_id, video_id: meta.video_id, season: meta.season,
    episode, scene_id: null, start_time: null, end_time: null,
    available_from_episode: episode, available_from_time: null,
    character_ids: character_ids || [], location_ids: [], symbol_ids: [],
    source_type, canonicality: source_type === 'wiki' ? 'lore' : 'recap',
    canon_layer, authority_class, source_id: source_id || null, source_url: source_url || null,
    confidence: confidence == null ? 0.6 : confidence, spoiler_level: 0,
    embedding_model: null, schema_version: 1,
    content_hash: hashContent(content), embedding: null,
  };
}

function chunkLore(knowledgeJson, meta) {
  const out = [];
  for (const [i, kp] of ((knowledgeJson && knowledgeJson.knowledge_points) || []).entries()) {
    const content = [kp.title, kp.summary, kp.safe_hint || kp.expanded_explanation].filter(Boolean).join(' — ');
    if (!content) continue;
    out.push(genericChunk({
      meta, id: `${meta.show_id}:lore:${i}`, knowledge_type: 'lore_card', content,
      episode: 'S01E01', character_ids: characterIds(kp.related_characters, meta), source_type: 'wiki',
      canon_layer: kp.canon_layer || 'community',
      authority_class: kp.authority_class || 'community',
      source_id: kp.source_id,
      source_url: kp.source_url,
      confidence: typeof kp.confidence === 'number' ? kp.confidence : (kp.importance || 0.6),
    }));
  }
  return out;
}

// Lore and recap files name people the way their source wrote them (戴蒙, 艾莉森). Everything
// downstream matches on character ids, so the build passes a resolver; names it cannot place
// are dropped rather than kept as ids that match nobody.
function characterIds(names, meta) {
  const list = [...new Set((Array.isArray(names) ? names : (names ? [names] : [])).filter(Boolean))];
  return typeof (meta && meta.resolveCharacterIds) === 'function' ? [...new Set(meta.resolveCharacterIds(list))] : list;
}

function chunkRecap(taggedPoints, meta) {
  const out = [];
  for (const [i, p] of (taggedPoints || []).entries()) {
    if (!p.available_from_episode) continue; // untagged → excluded
    const content = [p.title, p.summary || p.point, p.safe_hint || p.agent_answer].filter(Boolean).join(' — ');
    if (!content) continue;
    out.push(genericChunk({
      meta, id: `${meta.show_id}:recap:${i}`, knowledge_type: 'external_knowledge', content,
      episode: p.available_from_episode, character_ids: characterIds(p.related_characters || p.related_character, meta), source_type: 'recap',
      canon_layer: p.canon_layer || 'screen_canon',
      authority_class: p.authority_class || 'screen_content',
      source_id: p.source_id,
      source_url: p.source_url,
      confidence: typeof p.confidence === 'number' ? p.confidence : 0.55,
    }));
  }
  return out;
}

const CLAIM_PREFIX = { observed: '画面观察：', inferred: '推断：', world_rule: '世界规则：' };
const UNVERIFIED = '（AI 提议、未核验）';
const TRUTH_LABEL = { true: '属实', false: '不属实' };

// Narrative-layer records -> chunks. Rejected records are skipped. Event chunks open at the
// event END (the summary may describe the whole span); claim chunks open at revealed_at.t and
// never state whether the claim is true. A claim with a known truth and truth_revealed_at gets a
// second ":truth" chunk gated at truth_revealed_at (episode-gated when t is null).
// charDb (optional) supplies display_name_zh for "<name>说：" prefixes; falls back to the speaker id.
function chunkNarrative(doc, sceneKb, charDb) {
  if (!doc) return [];
  const kb = {
    show_id: doc.show_id || sceneKb?.show_id, video_id: doc.video_id || sceneKb?.video_id,
    season: sceneKb?.season ?? 1,
  };
  const names = new Map((charDb?.characters || []).map(c => [c.character_id, c.display_name_zh]));
  const out = [];
  const finish = (chunk, rec) => {
    const model = rec.source === 'model';
    if (model) {
      chunk.content += UNVERIFIED;
      // not episode-verified screen content; canon_layer stays screen_canon (derived from the
      // episode), so the source policy still admits it (source-registry isChunkAllowed)
      chunk.canonicality = 'model_proposed';
      chunk.authority_class = 'model_inference';
    }
    chunk.retrieval_text = chunk.content;
    chunk.content_hash = hashContent(chunk.retrieval_text);
    chunk.confidence = model ? 0.6 : 0.9;
    out.push(chunk);
  };

  for (const ev of doc.events || []) {
    if (ev.status === 'rejected' || !ev.summary || typeof ev.end !== 'number') continue;
    finish(makeChunk({
      kb, id: `${kb.video_id}:narr:${ev.id}`, knowledge_type: 'narrative_event',
      content: ev.summary, scene_id: (ev.scene_ids || [])[0] || null,
      episode: ev.revealed_at?.episode || doc.episode,
      time: ev.end,
      character_ids: (ev.participants || []).map(p => p.character_id).filter(Boolean),
    }), ev);
  }

  for (const cl of doc.claims || []) {
    if (cl.status === 'rejected' || !cl.statement || typeof cl.revealed_at?.t !== 'number') continue;
    const prefix = cl.type === 'stated'
      ? `${names.get(cl.speaker_id) || cl.speaker_id || '有人'}说：`
      : (CLAIM_PREFIX[cl.type] || '');
    const common = { kb, knowledge_type: 'narrative_claim', character_ids: cl.speaker_id ? [cl.speaker_id] : [] };
    finish(makeChunk({
      ...common, id: `${kb.video_id}:narr:${cl.id}`, content: prefix + cl.statement,
      episode: cl.revealed_at?.episode || doc.episode, time: cl.revealed_at?.t,
    }), cl);
    const label = TRUTH_LABEL[cl.truth];
    const tr = cl.truth_revealed_at;
    const claimEp = cl.revealed_at.episode || doc.episode;
    // null t = "revealed in that episode, time unknown": only safe when strictly later than the claim's episode
    const truthOk = tr && (typeof tr.t === 'number' || epToNum(tr.episode) > epToNum(claimEp));
    if (label && truthOk) {
      finish(makeChunk({
        ...common, id: `${kb.video_id}:narr:${cl.id}:truth`,
        content: `${prefix}${cl.statement}（后来揭示：该说法${label}）`,
        episode: cl.truth_revealed_at.episode, time: cl.truth_revealed_at.t ?? null,
      }), cl);
    }
  }
  return out;
}

module.exports = {
  hashContent, episodeForScene, chunkScenes, makeChunk, sceneIdNum, epToNum,
  sceneCharacterIds, groupSceneWindows, chunkCharacters, chunkLore, chunkRecap, chunkNarrative,
  timeCharacterChunks, overlaySceneFloors,
};
