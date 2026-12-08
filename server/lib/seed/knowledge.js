// Pass 2 (Seed, text only): scene evidence → storyline / stance / symbols / dialogue_riffs.
// Model outputs are small and ID-based; code anchors times, keyframes and quotes from the
// draft scene KB and rejects anything that cites a scene, character or line that is not there.

const S = { type: 'string' };
const SN = { type: ['string', 'null'] };
const N = { type: 'number' };
const B = { type: 'boolean' };
const obj = (properties) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const arr = (items) => ({ type: 'array', items });
const en = (...values) => ({ type: 'string', enum: values });

const r3 = (x) => Math.round(x * 1000) / 1000;
const norm = (s) => String(s || '').replace(/[\s\-—–·,，。.!！?？:：;；"'“”‘’…、/]/g, '');

// ------------------------------------------------------------------ evidence digest
function sceneDigest(sceneKb, nameOf) {
  return sceneKb.scenes.filter(s => s.scene_type === 'story').map((s) => {
    const who = s.characters
      .filter(c => c.on_screen.length || c.voice_only.length)
      .map(c => `${c.id}${c.on_screen.length ? '' : '(仅声音)'}`).join('、') || '无';
    const lines = s.key_dialogue.map(d => `  [#${d.srt_index} ${d.start.toFixed(1)}s] ${d.speaker_id ? nameOf(d.speaker_id) : '未知'}：${d.line.replace(/\n/g, ' / ')}`);
    const vis = s.visual_evidence.map(v => `  [${v.t.toFixed(1)}s ${v.kind}] ${v.description}`);
    const know = s.knowledge_cues.map(k => `  [${k.t.toFixed(1)}s] ${nameOf(k.character_id)} ${k.kind}：${k.about}（${k.how}）`);
    return [
      `### ${s.scene_id} ${s.start_time.toFixed(1)}–${s.end_time.toFixed(1)}s ｜${s.title}｜${s.location}`,
      `在场：${who}`,
      `事实：${s.plot.fact}`,
      `解读：${s.plot.reading}`,
      s.dramatic_goal ? `目标：${s.dramatic_goal}` : null,
      s.conflict ? `冲突：${s.conflict}` : null,
      lines.length ? `台词：\n${lines.join('\n')}` : null,
      vis.length ? `视觉证据：\n${vis.join('\n')}` : null,
      know.length ? `认知线索：\n${know.join('\n')}` : null,
    ].filter(Boolean).join('\n');
  }).join('\n\n');
}

// ------------------------------------------------------------------ storyline
const STORYLINE_SCHEMA = obj({
  nodes: arr(obj({
    node_id: S, title: S, scene_ids: arr(S), track: en('main', 'side'),
    narrative_function: en('开端', '铺垫', '推进', '转折', '高潮', '收束'),
    summary: S, impact: S,
  })),
  side_tracks: arr(obj({ side_track_id: S, after_node_id: S, node_ids: arr(S) })),
  relations: arr(obj({
    from_node_id: S, to_node_id: S, type: en('causes', 'foreshadows', 'parallels', 'contrasts'), evidence: S,
  })),
  foreshadow_links: arr(obj({ setup_scene_id: S, payoff_scene_id: S, what: S, setup_hint: S })),
});

const STORYLINE_TASK = `任务：生成本集的故事线（storyline）。
- nodes：8–14 个关键剧情节点，每个节点覆盖一个或几个连续场景（scene_ids 按时间顺序）。node_id 用 n_ 开头的英文蛇形命名。title 不超过 10 字且不剧透结果。
- track：主线节点为 main，支线为 side。side_tracks 说明每条支线挂在哪个主线节点之后。
- summary 一句话说明这一节点在故事里的作用；impact 说明它改变了什么。两者只写到该节点结束为止已经发生的事。
- relations：节点之间的因果、伏笔、平行、对照关系，evidence 写依据（引用场景内容）。
- foreshadow_links：同一集内的铺垫与回收（setup 场景必须早于 payoff 场景）。what 说明铺垫了什么；setup_hint 是在 setup 场景就能给观众看的提示，不得透露回收内容。`;

// ------------------------------------------------------------------ stance
const STANCE_SCHEMA = obj({
  triggers: arr(obj({
    trigger_id: S, scene_id: S, type: en('faction_choice', 'moral_choice', 'judgment', 'prediction'),
    scene_label: S, headline: S, prompt_lines: arr(S),
    options: arr(obj({ id: S, label: S, inner_voice: S, is_canonical: B })),
    convergence_hint: S,
    speculation_by_option: arr(obj({ option_id: S, text: S })),
  })),
});

const STANCE_TASK = `任务：挑出本集 3–5 个最适合让观众表达立场的冲突节点（stance 触发点）。
- 触发点在 scene_id 那一场结束时出现，只能使用到该场结束为止已经播出的内容。
- prompt_lines 2 句：交代冲突和需要观众判断的问题，不评分、不给标准答案。
- options 2–3 个，id 用英文蛇形命名，label 不超过 10 字，inner_voice 是选这个选项的观众内心独白（一句）。
- is_canonical 只标一个：最贴近剧中人物实际走向的那个选项；若剧中尚未给出走向，全部为 false。
- speculation_by_option 只为 is_canonical 为 false 的选项写“如果按这个选择推演会怎样”，这是假设推演，不能写成剧中实际会发生的事。
- convergence_hint 一句：说明哪些局面已经不可逆、哪些仍有变数，只依据已播内容。
- 不要给观众打分、归类或总结他们的立场倾向。`;

// ------------------------------------------------------------------ symbols
const SYMBOLS_SCHEMA = obj({
  symbols: arr(obj({
    scene_id: S, symbol_id: S, category: en('costume', 'color_code', 'prop', 'composition', 'gesture', 'setting', 'creature', 'editing'),
    evidence_t: N, evidence_in_frame: S, meaning_zh: S, viewer_takeaway: S, deep_reading: S,
    confidence: en('high', 'medium', 'low'),
  })),
  symbol_analysis: arr(obj({ symbol_id: S, selection_basis: S, expressive_function: S })),
});

const SYMBOLS_TASK = `任务：整理本集的视觉符号（服饰、颜色、道具、构图、手势、场景、生物、剪辑）。
- 每个符号必须有画面证据：evidence_t 是视觉证据里那一秒（整集时间），evidence_in_frame 写画面里具体看得到的东西，30–80 字，不写解读。
- 只选有叙事或象征意义的，不要把普通布景都列上。同一符号在多场出现时，每场单独一条，symbol_id 保持一致（英文蛇形命名）。
- meaning_zh 一句话含义；viewer_takeaway 给观众的一句提示；deep_reading 两三句深入解读，只用到该场为止的内容。
- symbol_analysis：每个 symbol_id 一条，说明为什么选它、它在本集起什么表达作用。`;

// ------------------------------------------------------------------ dialogue riffs
const RIFFS_SCHEMA = obj({
  riffs: arr(obj({
    riff_id: S, scene_id: S, srt_index: { type: 'integer' }, speaker_id: SN,
    highlight: S, tags: arr(S), tier2_punch: S,
    why_meme: S, background: arr(S), why_it_matters_now: S,
  })),
});

const RIFFS_TASK = `任务：挑出本集 8–12 句最值得解读的关键台词（潜台词、双关、反讽、权力暗示、世界观背景）。
- 每句用 srt_index 指向证据表里的台词，speaker_id 用证据表里标注的说话人（未知填 null）。
- highlight 是这句里最关键的词组，必须逐字出自台词。
- riff_id 英文蛇形命名并以 _s01e05 之类的集数后缀结尾。tags 3 个短标签。
- tier2_punch 一句点出这句话的锋芒；why_meme 解释它为什么耐人寻味；background 2–3 条帮助理解的背景（可用一般世界观，不得透露人物未来）；why_it_matters_now 说明在这一刻它意味着什么，只用到这句台词为止已播出的内容。`;

// ------------------------------------------------------------------ assembly / validation
function sceneIndex(sceneKb) {
  return new Map(sceneKb.scenes.map(s => [s.scene_id, s]));
}

function assembleStoryline(data, { sceneKb, meta, issues }) {
  const byId = sceneIndex(sceneKb);
  const nodes = [];
  for (const n of data.nodes || []) {
    const scenes = n.scene_ids.map(id => byId.get(id)).filter(Boolean);
    if (scenes.length !== n.scene_ids.length) issues.push({ kind: 'storyline_unknown_scene', where: n.node_id, value: n.scene_ids.filter(id => !byId.has(id)) });
    if (!scenes.length) continue;
    scenes.sort((a, b) => a.start_time - b.start_time);
    nodes.push({
      node_id: n.node_id, title: n.title,
      start_time: scenes[0].start_time, end_time: scenes[scenes.length - 1].end_time,
      track: n.track, narrative_function: n.narrative_function, summary: n.summary, impact: n.impact,
      scene_ids: scenes.map(s => s.scene_id),
      related_node_ids: [], is_hidden: false, keyframe: scenes[0].keyframe,
    });
  }
  nodes.sort((a, b) => a.start_time - b.start_time);
  const ids = new Set(nodes.map(n => n.node_id));
  const relations = (data.relations || []).filter((r) => {
    const ok = ids.has(r.from_node_id) && ids.has(r.to_node_id) && r.from_node_id !== r.to_node_id;
    if (!ok) issues.push({ kind: 'storyline_bad_relation', where: `${r.from_node_id}>${r.to_node_id}` });
    return ok;
  });
  for (const r of relations) {
    const from = nodes.find(n => n.node_id === r.from_node_id);
    if (!from.related_node_ids.includes(r.to_node_id)) from.related_node_ids.push(r.to_node_id);
  }
  const side = (data.side_tracks || []).map(t => ({ ...t, node_ids: t.node_ids.filter(id => ids.has(id)) }))
    .filter(t => ids.has(t.after_node_id) && t.node_ids.length);
  const sideIds = new Set(side.flatMap(t => t.node_ids));
  return {
    _schema_version: 1,
    _notes: ['Seed 拉片草稿：节点时间由场景推导；relations 的揭示时间由叙事层按 payoff 结束时间控制。'],
    show: meta.show_id,
    season_canon: meta.episode.slice(0, 3),
    video_id: meta.video_id,
    main_track_node_ids: nodes.filter(n => !sideIds.has(n.node_id)).map(n => n.node_id),
    side_tracks: side,
    nodes,
    relations,
  };
}

// Writes within-episode setup/payoff pairs into the draft scene KB (legacy narrative builder
// turns them into links revealed only after the payoff scene ends).
function applyForeshadow(sceneKb, links, { issues }) {
  const byId = sceneIndex(sceneKb);
  for (const l of links || []) {
    const a = byId.get(l.setup_scene_id);
    const b = byId.get(l.payoff_scene_id);
    if (!a || !b || a.start_time >= b.start_time) {
      issues.push({ kind: 'foreshadow_rejected', where: `${l.setup_scene_id}>${l.payoff_scene_id}` });
      continue;
    }
    a.foreshadow.is_setup_for.push({ target_scene: b.scene_id, what: l.what });
    // agent.js resolves is_payoff_of entries as plain scene ids
    if (!b.foreshadow.is_payoff_of.includes(a.scene_id)) b.foreshadow.is_payoff_of.push(a.scene_id);
    if (!a.foreshadow.setup_hint) a.foreshadow.setup_hint = l.setup_hint;
  }
}

function assembleStance(data, { sceneKb, meta, issues }) {
  const byId = sceneIndex(sceneKb);
  const triggers = [];
  for (const t of data.triggers || []) {
    const sc = byId.get(t.scene_id);
    const canon = t.options.filter(o => o.is_canonical);
    if (!sc || t.options.length < 2 || canon.length > 1) {
      issues.push({ kind: 'stance_rejected', where: t.trigger_id, value: { scene: !!sc, options: t.options.length, canonical: canon.length } });
      continue;
    }
    const optIds = new Set(t.options.map(o => o.id));
    const by_option = {};
    for (const s of t.speculation_by_option || []) {
      const opt = t.options.find(o => o.id === s.option_id);
      if (opt && !opt.is_canonical && optIds.has(s.option_id)) by_option[s.option_id] = s.text;
    }
    triggers.push({
      trigger_id: t.trigger_id, type: t.type, timestamp: sc.end_time, scene_id: sc.scene_id,
      scene_label: t.scene_label, headline: t.headline, prompt_lines: t.prompt_lines,
      speculation: { convergence_hint: t.convergence_hint, by_option },
      options: t.options.map(o => (o.is_canonical ? o : { id: o.id, label: o.label, inner_voice: o.inner_voice })),
    });
  }
  triggers.sort((a, b) => a.timestamp - b.timestamp);
  return {
    _schema_version: 1,
    _notes: ['Seed 拉片草稿：触发时间 = 所在场景结束时间。'],
    video_id: meta.video_id, show_id: meta.show_id, episode: meta.episode, triggers,
  };
}

// A symbol is grounded when its evidence second sits inside its scene and near a recorded
// visual-evidence item there; otherwise it needs a video recheck.
function groundSymbols(data, { sceneKb, issues }) {
  const byId = sceneIndex(sceneKb);
  const grounded = [];
  const toCheck = [];
  for (const s of data.symbols || []) {
    const sc = byId.get(s.scene_id);
    if (!sc) { issues.push({ kind: 'symbol_unknown_scene', where: s.symbol_id, value: s.scene_id }); continue; }
    const inScene = s.evidence_t >= sc.start_time && s.evidence_t <= sc.end_time;
    const near = sc.visual_evidence.some(v => Math.abs(v.t - s.evidence_t) <= 4);
    if (inScene && near) grounded.push(s);
    else toCheck.push({ ...s, evidence_t: inScene ? s.evidence_t : r3((sc.start_time + sc.end_time) / 2) });
  }
  return { grounded, toCheck };
}

const RECHECK_SCHEMA = obj({
  checks: arr(obj({ check_id: S, visible: B, observed: S })),
});

function recheckPrompt(items, segStart) {
  return [
    '下面是对这段视频画面的若干描述，请逐条核对画面里是否真的能看到。时间是本段内的秒数。',
    '看得到：visible 为 true，observed 写你实际看到的（30–80 字）；看不到或不确定：visible 为 false，observed 说明看到了什么。',
    ...items.map(i => `- ${i.check_id}｜约 ${(i.evidence_t - segStart).toFixed(1)} 秒｜${i.evidence_in_frame}`),
  ].join('\n');
}

function assembleSymbols(symbols, analysis, { meta }) {
  const scenes = new Map();
  for (const s of symbols) {
    if (!scenes.has(s.scene_id)) scenes.set(s.scene_id, []);
    scenes.get(s.scene_id).push({
      symbol_id: s.symbol_id, confidence: s.confidence, evidence_in_frame: s.evidence_in_frame,
      evidence_t: s.evidence_t, source: s.source || 'seed_video_v1', meaning_zh: s.meaning_zh,
      viewer_takeaway: s.viewer_takeaway, deep_reading: s.deep_reading, category: s.category,
    });
  }
  const used = new Set(symbols.map(s => s.symbol_id));
  return {
    _schema_version: 1,
    _notes: ['Seed 拉片草稿：每条符号都有画面证据秒数；缺少证据的条目已回看视频核对。'],
    symbol_analysis: Object.fromEntries((analysis || []).filter(a => used.has(a.symbol_id))
      .map(a => [a.symbol_id, { selection_basis: a.selection_basis, expressive_function: a.expressive_function }])),
    video_id: meta.video_id,
    scenes: [...scenes.entries()].map(([scene_id, list]) => ({ scene_id, symbols: list })),
  };
}

function assembleRiffs(data, { sceneKb, cues, nameOf, cardNameOf, enNameOf, meta, issues }) {
  const cardName = cardNameOf || ((id) => nameOf(id));
  const byId = sceneIndex(sceneKb);
  const riffs = [];
  for (const r of data.riffs || []) {
    const cue = cues[r.srt_index];
    const sc = byId.get(r.scene_id);
    if (!cue || !sc || cue.start >= sc.end_time || cue.end <= sc.start_time) {
      issues.push({ kind: 'riff_bad_anchor', where: r.riff_id, value: { srt_index: r.srt_index, scene_id: r.scene_id } });
      continue;
    }
    if (!norm(cue.text).includes(norm(r.highlight))) {
      issues.push({ kind: 'riff_highlight_not_in_line', where: r.riff_id, value: r.highlight });
      continue;
    }
    riffs.push({
      riff_id: r.riff_id, video_id: meta.video_id, episode: meta.episode,
      anchor: {
        start_time: r3(cue.start), end_time: r3(cue.end), subtitle_en: null, subtitle_zh: cue.text,
        highlight: r.highlight, keyframe: sc.keyframe,
      },
      tags: r.tags, tier2_punch: r.tier2_punch,
      tier3: { why_meme: r.why_meme, background: r.background, why_it_matters_now: r.why_it_matters_now },
      social: null,
      card: {
        type: 'quote',
        speaker_zh: r.speaker_id ? cardName(r.speaker_id, cue.start) : null,
        speaker_en: r.speaker_id ? enNameOf(r.speaker_id) : null,
      },
    });
  }
  riffs.sort((a, b) => a.anchor.start_time - b.anchor.start_time);
  return {
    _schema_version: 1,
    _notes: ['Seed 拉片草稿：台词逐字取自中文字幕；social 留空，不编造互动数据。'],
    show: meta.show_id, season_canon: meta.episode.slice(0, 3), riffs,
  };
}

module.exports = {
  sceneDigest,
  STORYLINE_SCHEMA, STORYLINE_TASK, STANCE_SCHEMA, STANCE_TASK,
  SYMBOLS_SCHEMA, SYMBOLS_TASK, RIFFS_SCHEMA, RIFFS_TASK, RECHECK_SCHEMA,
  assembleStoryline, applyForeshadow, assembleStance, groundSymbols, recheckPrompt,
  assembleSymbols, assembleRiffs,
};
