// What each recorded visual detail DOES in its scene (pass 2, text only), and which details
// across scenes are the same object or motif. The per-scene call sees only that scene plus
// summaries of earlier scenes, so a role can never lean on later plot; cross-scene links are
// made in a separate whole-episode call and each link is revealed at its later end.

const S = { type: 'string' };
const SN = { type: ['string', 'null'] };
const obj = (properties) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const arr = (items) => ({ type: 'array', items });
const en = (...values) => ({ type: 'string', enum: values });
const r3 = (x) => Math.round(x * 1000) / 1000;

const FUNCTIONS = ['plot_device', 'setup', 'stance_signal', 'character_state', 'relationship', 'power_move', 'setting', 'atmosphere'];

const ROLES_SCHEMA = obj({
  details: arr(obj({
    index: { type: 'integer' },
    function: en(...FUNCTIONS),
    role: S,
    surface: S,
    subtext: SN,
    craft: SN,
    character_ids: arr(S),
    basis: S,
    reveal_srt_index: { type: ['integer', 'null'] },
    confidence: en('high', 'medium', 'low'),
  })),
});

function sceneBlock(s, nameOf) {
  const who = s.characters.filter(c => c.on_screen.length || c.voice_only.length)
    .map(c => `${c.id}=${nameOf(c.id)}${c.action ? `（${c.action}）` : ''}`).join('；') || '无';
  return [
    `## 当前场景 ${s.scene_id} ${s.start_time.toFixed(1)}–${s.end_time.toFixed(1)}s ｜${s.title}｜${s.location}`,
    `事实：${s.plot.fact}`,
    `解读：${s.plot.reading}`,
    s.dramatic_goal ? `目标：${s.dramatic_goal}` : null,
    s.conflict ? `冲突：${s.conflict}` : null,
    `在场人物：${who}`,
    s.shot ? `镜头：${s.shot.framing}；${s.shot.camera}；${s.shot.light}；意图：${s.shot.intent}` : null,
    s.key_dialogue.length ? `台词：\n${s.key_dialogue.map(d => `  [#${d.srt_index} ${d.start.toFixed(1)}s] ${d.speaker_id ? nameOf(d.speaker_id) : '未知'}：${d.line.replace(/\n/g, ' / ')}`).join('\n')}` : null,
    s.subtitles.length ? `本场全部字幕：\n${s.subtitles.map(c => `  [${c.start.toFixed(1)}s] ${c.text.replace(/\n/g, ' / ')}`).join('\n')}` : null,
    s.knowledge_cues.length ? `认知线索：\n${s.knowledge_cues.map(k => `  [${k.t.toFixed(1)}s] ${nameOf(k.character_id)} ${k.kind}：${k.about}（${k.how}）`).join('\n')}` : null,
    '',
    '画面细节清单（index｜时间｜类别｜客观描述）：',
    ...s.visual_evidence.map((v, i) => `${i}｜${v.t.toFixed(1)}s｜${v.kind}｜${v.description}`),
  ].filter(x => x != null).join('\n');
}

function priorDigest(sceneKb, scene) {
  const prior = sceneKb.scenes.filter(s => s.scene_type === 'story' && s.end_time <= scene.start_time + 0.001);
  if (!prior.length) return '这是本集第一场戏，之前没有已播出的剧情。';
  return `之前已播出的场景（只用来理解前因）：\n${prior.map(s => `- ${s.scene_id} ${s.title}：${s.plot.fact}`).join('\n')}`;
}

function rolesPrompt(sceneKb, scene, nameOf) {
  return `${priorDigest(sceneKb, scene)}\n\n${sceneBlock(scene, nameOf)}`;
}

// Attaches accepted roles to scene.visual_evidence[*].role in place. Returns issues.
function acceptRoles(data, scene, { cues, knownIds }) {
  const issues = [];
  const seen = new Set();
  for (const d of data.details || []) {
    const v = scene.visual_evidence[d.index];
    if (!v || seen.has(d.index)) {
      issues.push({ kind: 'role_bad_index', where: scene.scene_id, value: d.index });
      continue;
    }
    seen.add(d.index);
    let revealedT = v.t;
    let revealIndex = null;
    if (Number.isInteger(d.reveal_srt_index)) {
      const cue = cues[d.reveal_srt_index];
      if (cue && cue.start < scene.end_time && cue.end > scene.start_time) {
        // the meaning is clear once the line is spoken, never before the detail is on screen
        revealedT = Math.max(v.t, r3(cue.start));
        revealIndex = d.reveal_srt_index;
      } else {
        issues.push({ kind: 'role_reveal_cue_outside_scene', where: `${scene.scene_id}#${d.index}`, value: d.reveal_srt_index });
      }
    }
    const badIds = d.character_ids.filter(id => !knownIds.has(id));
    if (badIds.length) issues.push({ kind: 'role_unknown_character', where: `${scene.scene_id}#${d.index}`, value: badIds });
    v.role = {
      function: d.function,
      role: d.role,
      surface: d.surface,
      subtext: d.subtext || null,
      craft: d.craft || null,
      character_ids: d.character_ids.filter(id => knownIds.has(id)),
      basis: d.basis,
      meaning_revealed_at: revealedT,
      reveal_srt_index: revealIndex,
      confidence: d.confidence,
      source: 'kb_analysis',
    };
  }
  scene.visual_evidence.forEach((v, i) => {
    if (!seen.has(i)) issues.push({ kind: 'role_missing', where: `${scene.scene_id}#${i}`, value: v.description });
  });
  return issues;
}

// ------------------------------------------------------------------ cross-scene tracking
const TRACK_SCHEMA = obj({
  objects: arr(obj({
    object_key: S,
    label_zh: S,
    kind: en('prop', 'costume', 'color', 'creature', 'setting', 'gesture', 'motif'),
    appearances: arr(obj({ ref: S, change: S })),
    arc: S,
  })),
});

const TRACK_TASK = `任务：把整集里指向同一个物件、服饰、生物或反复出现的意象的画面细节串起来。
- 每条细节的编号是 ref（形如 s004#3）。只把确实是同一个东西、或明确是同一意象的细节归到一起；只出现一次的不必列出，不为凑数硬串。
- object_key 用英文蛇形命名，label_zh 是不超过 10 字的中文名。
- appearances 按时间顺序列出每次出现：change 写这一次出现时它的状态或作用相对上一次有什么变化（第一次出现写它最初的样子和作用），只用到这一次出现为止已播出的内容。
- arc 用两三句话概括它在整集里的变化轨迹，这是后台分析材料，可以通看全集，但只依据输入证据，不使用后续集数、原著或记忆。
- 每个 ref 最多属于一个 object。`;

function trackPrompt(sceneKb) {
  const lines = [];
  for (const s of sceneKb.scenes) {
    if (!s.visual_evidence.length) continue;
    lines.push(`### ${s.scene_id} ${s.start_time.toFixed(0)}s ｜${s.title}`);
    s.visual_evidence.forEach((v, i) => {
      lines.push(`${s.scene_id}#${i}｜${v.kind}｜${v.description}${v.role ? `｜作用：${v.role.role}` : ''}`);
    });
  }
  return `${TRACK_TASK}\n\n${lines.join('\n')}`;
}

function acceptTracks(data, sceneKb) {
  const issues = [];
  const byId = new Map(sceneKb.scenes.map(s => [s.scene_id, s]));
  const used = new Set();
  const objects = [];
  for (const o of data.objects || []) {
    const apps = [];
    for (const a of o.appearances || []) {
      const m = /^(s\d+)#(\d+)$/.exec(a.ref);
      const sc = m && byId.get(m[1]);
      const v = sc && sc.visual_evidence[Number(m[2])];
      if (!v || used.has(a.ref)) {
        issues.push({ kind: 'track_bad_ref', where: o.object_key, value: a.ref });
        continue;
      }
      used.add(a.ref);
      apps.push({ scene_id: sc.scene_id, index: Number(m[2]), t: v.t, change: a.change });
    }
    apps.sort((x, y) => x.t - y.t);
    if (apps.length < 2) {
      issues.push({ kind: 'track_single_appearance', where: o.object_key });
      continue;
    }
    const key = String(o.object_key).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    objects.push({ object_key: key, label_zh: o.label_zh, kind: o.kind, appearances: apps, arc: o.arc, arc_revealed_at: apps[apps.length - 1].t });
    for (const a of apps) byId.get(a.scene_id).visual_evidence[a.index].object_key = key;
  }
  return { objects, issues };
}

module.exports = { FUNCTIONS, ROLES_SCHEMA, TRACK_SCHEMA, rolesPrompt, acceptRoles, trackPrompt, acceptTracks };
