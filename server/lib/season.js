/**
 * 季级时间轴 rollup：把 season 元数据 + 角色 DB(关系/动机) + scene KB 的 deep_reading
 * 聚合成"宏观时间轴卡"需要的形状。
 *
 * 核心责任：
 *   1) spoiler-safe filter：cursor < ep 的集只暴露 locked 占位，不下发 synopsis/key_events
 *   2) optional group state：only when the show's ontology enables group_dynamics,
 *      aggregate relationship changes into configured group comparison scores
 *   3) episode events enrich：如果某集有 video_id，叠加 KB 里的 plot.fact / 高价值 narrative
 *   4) causal_links spoiler filter：from 或 to 在 cursor 之后 → 整条 mask
 */

const fs = require('fs');
const path = require('path');
const charactersLib = require('./characters');
const kbPaths = require('./kb-paths');
const { loadShowProfile, loadSeasonState, resolveEffectiveOntology } = require('../prompts/prompt-compiler');

const SEASONS_DIR = kbPaths.seasonsDir();

const _seasonCache = new Map();
function loadSeason(showId, season) {
  const key = `${showId}.season-${season}`;
  if (_seasonCache.has(key)) return _seasonCache.get(key);
  const p = path.join(SEASONS_DIR, `${showId}.season-${season}.json`);
  if (!fs.existsSync(p)) {
    _seasonCache.set(key, null);
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    _seasonCache.set(key, data);
    return data;
  } catch {
    _seasonCache.set(key, null);
    return null;
  }
}

const _kbCache = new Map();
function loadKBSafe(videoId) {
  if (!videoId) return null;
  if (_kbCache.has(videoId)) return _kbCache.get(videoId);
  const p = kbPaths.sceneKb(videoId);
  if (!fs.existsSync(p)) { _kbCache.set(videoId, null); return null; }
  try {
    const kb = JSON.parse(fs.readFileSync(p, 'utf8'));
    _kbCache.set(videoId, kb);
    return kb;
  } catch {
    _kbCache.set(videoId, null);
    return null;
  }
}

function epToNum(ep) {
  // 'S01E05' → 5
  const m = String(ep || '').match(/^S\d{2}E(\d{2})$/);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * 给 cursor (S01E0N) 后的集打 mask。返回 { episodes, lock_at }。
 * unlocked 集保留全部内容；locked 集只保留 ep_num + locked:true。
 */
function applyEpisodeSpoilerMask(episodes, cursor) {
  const cursorNum = epToNum(cursor);
  return episodes.map(ep => {
    const epNum = ep.ep_num;
    // fail-closed: 没 cursor 时全屏蔽（与 lookupCharacter 的 spoiler-safety 约定一致）
    const locked = cursorNum == null ? true : epNum > cursorNum;
    if (locked) {
      return {
        episode: ep.episode,
        ep_num: ep.ep_num,
        title: null,
        title_zh: null,
        tag: null,
        synopsis: null,
        key_events: [],
        video_id: null,
        locked: true,
      };
    }
    return { ...ep, locked: false };
  });
}

/**
 * 章节弧的 spoiler mask：未进入的弧只露骨架，不下发 label / subtitle，
 * 避免"血龙狂舞"这类弧名直接剧透 E9-E10 走向。
 */
function applyArcsSpoilerMask(arcs, cursor) {
  const cursorNum = epToNum(cursor);
  return (arcs || []).map((arc, i) => {
    const [start, end] = arc.ep_range || [0, 0];
    const entered = cursorNum != null && cursorNum >= start;
    if (!entered) {
      return {
        id: arc.id,
        label_zh: `第 ${i + 1} 章`,
        subtitle_zh: null,
        ep_range: arc.ep_range,
        locked: true,
      };
    }
    return { ...arc, locked: false };
  });
}

function applyCausalSpoilerMask(links, cursor) {
  const cursorNum = epToNum(cursor);
  if (cursorNum == null) return [];
  return links.filter(l => {
    const fn = epToNum(l.from_episode);
    const tn = epToNum(l.to_episode);
    if (fn == null || tn == null) return false;
    // 只暴露起点和终点都已被看过的因果链；任一在未来 → 整条藏起来
    return fn <= cursorNum && tn <= cursorNum;
  });
}

/**
 * Compute optional group-dynamics scores for a show and cursor.
 *
 * 算法：
 *   - 拉取 character DB 的 relationships，过滤到 cursor active 的条目
 * Group ids, membership, labels, comparison membership and dominance threshold
 * are supplied by the selected show's configuration. Shows without the module
 * return no group state.
 *   - 归一化到 0-100，主要展示"哪边更壮"
 *
 * 没有 character DB 时返回 null。
 */
function computeGroupState(showId, cursor, groupMembership, groupDefinitions = [], options = {}) {
  const db = (() => {
    try { return charactersLib.loadCharacterDb(showId); } catch { return null; }
  })();
  if (!db || !cursor) return null;

  const configuredIds = groupDefinitions.map(item => item && item.id).filter(Boolean);
  const membershipIds = Object.values(groupMembership || {}).filter(Boolean);
  const groupIds = [...new Set([...configuredIds, ...membershipIds])];
  if (groupIds.length === 0) return null;

  const score = Object.fromEntries(groupIds.map(id => [id, 0]));
  const memberCount = Object.fromEntries(groupIds.map(id => [id, 0]));
  const deaths = Object.fromEntries(groupIds.map(id => [id, 0]));
  const definitionsById = new Map(groupDefinitions.map(item => [item.id, item]));

  // 成员 baseline：每个活着的成员给己方 +10 分
  for (const [charId, groupId] of Object.entries(groupMembership || {})) {
    if (!score.hasOwnProperty(groupId)) continue;
    const card = charactersLib.lookupCharacter(db, charId, cursor);
    if (!card) continue;
    if (card.current && card.current.alive === false) {
      deaths[groupId] += 1;
      score[groupId] -= 10; // death penalty
      continue;
    }
    memberCount[groupId] += 1;
    score[groupId] += 10;
  }

  // 关系动量：active relationships 的 intensity_delta 按 source 的派归
  for (const rel of (db.relationships || [])) {
    const active = charactersLib.currentEntry(rel.timeline, cursor);
    if (!active) continue;
    const delta = typeof active.intensity_delta === 'number' ? active.intensity_delta : 0;
    if (delta === 0) continue;
    const sourceGroup = groupMembership[rel.source];
    if (!sourceGroup || !score.hasOwnProperty(sourceGroup)) continue;
    if (delta > 0) {
      score[sourceGroup] += delta * 2; // positive active ties increase cohesion
    } else {
      // Hostility can also increase cohesion inside the source entity's group.
      score[sourceGroup] += Math.abs(delta);
    }
  }

  const requestedCompetitive = options.competitive_groups || options.competitive_factions;
  const configuredCompetitive = Array.isArray(requestedCompetitive)
    ? requestedCompetitive.filter(id => Object.hasOwn(score, id))
    : [];
  const competitiveIds = configuredCompetitive.length > 0
    ? configuredCompetitive
    : groupIds.filter(id => definitionsById.get(id)?.include_in_balance !== false);
  const comparedIds = competitiveIds.length > 0 ? competitiveIds : groupIds;
  const positiveScores = Object.fromEntries(comparedIds.map(id => [id, Math.max(0, score[id])]));
  const total = Object.values(positiveScores).reduce((sum, value) => sum + value, 0);
  const percentages = {};
  let assigned = 0;
  comparedIds.forEach((id, index) => {
    const value = total > 0
      ? (index === comparedIds.length - 1 ? 100 - assigned : Math.round((positiveScores[id] / total) * 100))
      : (index === comparedIds.length - 1 ? 100 - assigned : Math.floor(100 / comparedIds.length));
    percentages[id] = value;
    assigned += value;
  });

  const ranking = comparedIds.slice().sort((a, b) => percentages[b] - percentages[a]);
  const leaderId = ranking[0] || null;
  const runnerUpId = ranking[1] || null;
  const margin = leaderId && runnerUpId ? percentages[leaderId] - percentages[runnerUpId] : 100;
  const dominanceMargin = Number.isFinite(options.dominance_margin) ? options.dominance_margin : 10;
  const labelFor = id => definitionsById.get(id)?.label_zh || definitionsById.get(id)?.label || id;
  const note = leaderId && (comparedIds.length === 1 || margin > dominanceMargin)
    ? `${labelFor(leaderId)}明显占优`
    : (options.balanced_label_zh || '各方势均力敌 / 形势胶着');

  return {
    ...percentages,
    leader_id: leaderId,
    compared_group_ids: comparedIds,
    // Temporary response compatibility for existing clients.
    compared_faction_ids: comparedIds,
    raw: { score, memberCount, deaths },
    note,
  };
}

// Backward-compatible export for callers that still use the old political-drama name.
const computeFactionState = computeGroupState;

/**
 * 用 KB 的 plot.fact + 高价值 narrative 来 enrich 季元数据里写的 key_events。
 *
 * 合并策略（按"同时间戳即同事件"判重，避免 manual 简短事实节点与 KB 富文本叙述
 * 在 UI 上各自占一行重复显示）：
 *   1) 先把 manual key_events 按 t（"MM:SS"）建索引；t 为 null 的另存一份用于
 *      文本前缀兜底匹配。
 *   2) 遍历 KB 中 deep_reading > 200 的高价值 scene：把 start_time 折算成 "MM:SS"。
 *      - 若该 t 在 ±2 秒内命中某条 manual：用 KB 的 narrative 替换该 manual 的
 *        text，但继承 manual 的 crit 标记（manual 才知道哪条是后续剧情的关键节点），
 *        并打上 from_kb: true、scene_id 角标。
 *      - 若没命中 t 但 narrative 头部 12 字与 manual 文本前缀重合（兜底语义判重）：
 *        同样按合并处理。
 *      - 都没命中：作为新条目追加到尾部。
 *   3) 已经被 KB 合并掉的 manual 条目从最终列表里去掉，避免"manual 一条 + KB 一条"
 *      讲同一镜头的双胞现象（典型例子：S01E05 的 56:45 老鼠空镜）。
 */
function enrichEpisodeFromKB(ep, kb) {
  if (!kb || !Array.isArray(kb.scenes)) return ep;
  const richScenes = kb.scenes.filter(s => {
    const dr = (s.plot && s.plot.deep_reading) || '';
    return dr.length > 200;
  });

  const manualEvents = (ep.key_events || []).map(e => ({ ...e }));
  const plotScenes = kb.scenes.filter(s => s.analysis_source === 'seed_video_v1' && s.scene_type === 'story'
    && s.narrative && Number(s.narrative.importance) >= 0.7 && s.plot && s.plot.fact);

  // 把 "MM:SS" 解析成秒数；非法/null → null
  const parseTs = (t) => {
    if (!t || typeof t !== 'string') return null;
    const m = t.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  };
  const manualSecs = manualEvents.map(e => parseTs(e.t));
  const consumed = new Set(); // 已被 KB 合并掉的 manual 索引
  const extras = []; // 没命中任何 manual 的纯 KB 条目

  const TS_TOLERANCE_SEC = 2; // 同一镜头的 manual / KB 时间戳常差 1-2 秒

  for (const sc of richScenes) {
    const narr = sc.narrative;
    if (!narr) continue;
    const sec = Math.floor(sc.start_time);
    const ts = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

    // 1) 时间戳匹配（首选）：找一个未被消耗的、t 在容忍内的 manual
    let mergedIdx = -1;
    for (let i = 0; i < manualEvents.length; i++) {
      if (consumed.has(i)) continue;
      const ms = manualSecs[i];
      if (ms == null) continue;
      if (Math.abs(ms - sec) <= TS_TOLERANCE_SEC) { mergedIdx = i; break; }
    }

    // 2) 兜底：仅对 t 为 null 的 manual 条目做文本相似度判重——
    //    早期手写的 key_events（E1-E4 / E6-E10）都没填时间戳，将来若给它们
    //    所在集补 video_id 也要能正确合并。
    //    对已有 t 的 manual 不做文本兜底：因为整集里"韦赛里斯"、"婚宴"这种
    //    主语会在很多 narrative 里复用，会产生大量误判。
    if (mergedIdx === -1) {
      const headSeg = narr.split(/[:：—，。,\.]/)[0] || narr.slice(0, 12);
      for (let i = 0; i < manualEvents.length; i++) {
        if (consumed.has(i)) continue;
        if (manualEvents[i].t) continue; // 有时间戳的 manual 只走 t 匹配
        const mtext = manualEvents[i].text || '';
        if (!mtext) continue;
        let hit = false;
        // 滑窗 5 字子串：5 个连续中文字符在 narrative 与 manual 中同时出现，
        // 误判率足够低（"在赫伦堡死于大火"、"骑瓦格哈尔成功"这类长 phrase）。
        for (let k = 0; k + 5 <= headSeg.length; k++) {
          const sub = headSeg.slice(k, k + 5);
          if (/^[\s,，。:：—、]+$/.test(sub)) continue;
          if (mtext.includes(sub)) { hit = true; break; }
        }
        if (hit) { mergedIdx = i; break; }
      }
    }

    if (mergedIdx !== -1) {
      const m = manualEvents[mergedIdx];
      manualEvents[mergedIdx] = {
        // KB 的富文本叙述胜出（这是 enrich 的差异化价值）
        t: m.t || ts,
        text: narr,
        // 但 crit 由 manual 决定——只有人类编辑知道哪条真的影响后续剧情
        crit: !!m.crit,
        from_kb: true,
        scene_id: sc.scene_id,
        merged_from_manual: true,
      };
      consumed.add(mergedIdx);
      continue;
    }

    extras.push({
      t: ts,
      crit: false,
      text: narr,
      from_kb: true,
      scene_id: sc.scene_id,
    });
  }

  // Plot-level KBs (Seed 拉片) have no per-shot deep_reading. Their high-importance scenes become
  // key events instead: the scene's objective fact, stamped at the scene's END because the fact
  // describes the whole scene. A scene that already holds a hand-written event is left to it.
  const stamp = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec) % 60).padStart(2, '0')}`;
  for (const sc of plotScenes) {
    const covered = manualSecs.some(ms => ms != null && ms >= sc.start_time - TS_TOLERANCE_SEC && ms <= sc.end_time + TS_TOLERANCE_SEC);
    if (covered) continue;
    extras.push({ t: stamp(sc.end_time), crit: false, text: `${sc.title}：${sc.plot.fact}`, from_kb: true, scene_id: sc.scene_id });
  }

  return {
    ...ep,
    key_events: [...manualEvents, ...extras],
  };
}

/**
 * 主入口：组装 timeline 响应。
 * @param {string} showId
 * @param {number} season
 * @param {string|null} cursor   — 'S01E0N' 形式；null = 全 spoiler 屏蔽（只显示骨架）
 * @returns {object|null} 形如 {
 *   show_id, season, season_label,
 *   groups_def, episodes:[{ep_num, title, synopsis, group_state, locked}],
 *   causal_links: [{from_episode, to_episode, kind, label}],
 *   cursor_used,
 *   has_character_db,
 * }
 */
function getSeasonTimeline(showId, season, cursor) {
  const meta = loadSeason(showId, season);
  if (!meta) return null;
  const effectiveOntology = resolveEffectiveOntology(
    loadShowProfile(showId),
    loadSeasonState(showId, season),
  );

  const cursorNum = epToNum(cursor);
  const epsMasked = applyEpisodeSpoilerMask(meta.episodes || [], cursor);

  // Enrich unlocked episodes and compute optional ontology-enabled group state.
  const epsEnriched = epsMasked.map(ep => {
    if (ep.locked) {
      return { ...ep, group_state: null, factions: null };
    }
    let enriched = ep;
    if (ep.video_id) {
      const kb = loadKBSafe(ep.video_id);
      enriched = enrichEpisodeFromKB(ep, kb);
    }
    // Group state is a snapshot at the end of this episode.
    const groupDefinitions = meta.groups || meta.factions || [];
    const groupMembership = meta.group_membership || meta.faction_membership || {};
    const groupOptions = {
      ...(effectiveOntology.modules?.group_dynamics || {}),
      ...(meta.group_dynamics || meta.faction_state || {}),
    };
    const groupModuleEnabled = groupOptions.enabled === true && groupDefinitions.length > 0;
    const groupState = groupModuleEnabled
      ? computeGroupState(showId, ep.episode, groupMembership, groupDefinitions, groupOptions)
      : null;
    return {
      ...enriched,
      group_state: groupState,
      // Temporary API compatibility for the existing relationship-graph UI.
      factions: groupState,
    };
  });

  const causalMasked = applyCausalSpoilerMask(meta.causal_links || [], cursor);
  const arcsMasked = applyArcsSpoilerMask(meta.arcs || [], cursor);

  return {
    show_id: showId,
    season,
    season_label: meta.season_label_zh || `Season ${season}`,
    groups_def: meta.groups || meta.factions || [],
    factions_def: meta.groups || meta.factions || [],
    arcs: arcsMasked,
    episodes: epsEnriched,
    causal_links: causalMasked,
    cursor_used: cursor || null,
    ontology_version: effectiveOntology.version,
    has_character_db: !!charactersLib.loadCharacterDb && !!(() => {
      try { return charactersLib.loadCharacterDb(showId); } catch { return null; }
    })(),
  };
}

module.exports = {
  loadSeason,
  getSeasonTimeline,
  computeGroupState,
  computeFactionState,
  epToNum,
};
