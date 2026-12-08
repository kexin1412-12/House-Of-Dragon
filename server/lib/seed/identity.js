// Identity completion: people the video pass could not match to the character DB
// (unknown_*) are grouped across the whole episode and named from on-screen evidence only —
// subtitles that address or name them, on-screen text, who they talk to. A name is kept only
// when a subtitle cue actually contains it; otherwise the person keeps a relational label
// ("雷娅的堂兄"). Every name carries the time it is first revealed, so readers before that
// time can be shown the label instead.

const S = { type: 'string' };
const SN = { type: ['string', 'null'] };
const obj = (properties) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const arr = (items) => ({ type: 'array', items });
const en = (...values) => ({ type: 'string', enum: values });

const norm = (s) => String(s || '').replace(/[\s\-—–·,，。.!！?？:：;；"'“”‘’…、/]/g, '');
const UNKNOWN_RE = /^unknown_/;

const IDENTITY_SCHEMA = obj({
  people: arr(obj({
    person_key: S,
    entry_keys: arr(S),
    roster_id: SN,
    name_zh: SN,
    name_en: SN,
    name_srt_index: { type: ['integer', 'null'] },
    label_zh: S,
    house: SN,
    evidence: S,
    confidence: en('high', 'medium', 'low'),
  })),
});

function collectUnknowns(sceneKb, cues) {
  const entries = [];
  for (const s of sceneKb.scenes) {
    for (const c of s.characters) {
      if (!UNKNOWN_RE.test(c.id)) continue;
      const spoken = s.key_dialogue.filter(d => d.speaker_id === c.id).map(d => `[#${d.srt_index}] ${d.line}`);
      const t0 = Math.min(...[...c.on_screen, ...c.voice_only].map(iv => iv[0]), s.start_time);
      entries.push({
        key: `${s.scene_id}:${c.id}`, scene_id: s.scene_id, id: c.id, t: t0,
        note: c.note, action: c.action, role: c.dramatic_position, spoken,
        scene: `${s.title}｜${s.location}`,
        with: s.characters.filter(x => !UNKNOWN_RE.test(x.id)).map(x => x.id),
        subtitles: cues
          .map((cue, i) => ({ cue, i }))
          .filter(({ cue }) => cue.start < s.end_time && cue.end > s.start_time)
          .map(({ cue, i }) => `[#${i}] ${cue.text.replace(/\n/g, ' / ')}`),
      });
    }
  }
  return entries;
}

function identityPrompt(entries, roster) {
  const scenes = new Map();
  for (const e of entries) {
    if (!scenes.has(e.scene_id)) scenes.set(e.scene_id, { scene: e.scene, subtitles: e.subtitles, people: [] });
    scenes.get(e.scene_id).people.push(e);
  }
  const blocks = [...scenes.entries()].map(([sid, v]) => [
    `### ${sid} ${v.scene}`,
    ...v.people.map(p => `- 条目 ${p.key}（约 ${p.t.toFixed(0)} 秒）：${p.note || '无外貌描述'}${p.action ? `；动作：${p.action}` : ''}；同场：${p.with.join('、') || '无'}${p.spoken.length ? `；他说的台词：${p.spoken.join(' ')}` : ''}`),
    `本场字幕：${v.subtitles.join(' ') || '无'}`,
  ].join('\n'));
  return [
    '任务：下面是本集里没能对上主角色库的人物条目（每个条目是某一场里的一个陌生人）。请把同一个人的条目归到一起，并根据证据确定他是谁。',
    '- 证据只能来自：字幕里对他的称呼或点名、他自己的台词、他和谁说话、画面里的文字、服饰纹章和场景。不要使用原著、后续剧情或你对这部剧的记忆补名字。',
    '- name_zh：只有字幕里明确叫出或提到这个人的名字时才填，并在 name_srt_index 写出现名字的那条字幕编号（取最早的一条）；否则 name_zh、name_en、name_srt_index 都填 null。',
    '- label_zh：无论有没有名字都要填，用剧中可见的关系或身份描述他，例如“雷娅的堂兄”“婚宴上的骑士”“红堡侍女”，不超过 12 字，不剧透。',
    '- roster_id：如果这个条目其实是主角色库里的人（被视频阶段漏认），填对应 ID，否则 null。',
    '- person_key：英文蛇形命名；字幕里有名字才用名字（拼音或英文），没名字一律用身份（如 rhea_cousin），不要用你记忆中的人名。',
    '- label_zh 用剧中关系、职务或场合描述，不得用肤色、种族、体貌特征作标签。',
    '- 背景群众、无法区分的士兵仆人可以不归组（不列出即可），不要为了凑数硬起名。',
    '- confidence：high 表示有字幕点名或明确称呼；medium 表示关系或身份清楚但没有名字；low 表示只是推测。',
    '',
    `主角色库：${roster.map(r => `${r.id}=${r.name_zh}`).join('；')}`,
    '',
    ...blocks,
  ].join('\n');
}

// Validates the model's grouping and returns { people, assign, issues }.
//   assign: entry key → new character id (roster id or guest_<key>)
function acceptIdentities(data, { entries, cues, rosterIds, episode }) {
  const issues = [];
  const byKey = new Map(entries.map(e => [e.key, e]));
  const taken = new Set();
  const assign = new Map();
  const people = [];
  const usedIds = new Set();
  for (const p of data.people || []) {
    const keys = p.entry_keys.filter(k => byKey.has(k) && !taken.has(k));
    if (keys.length !== p.entry_keys.length) issues.push({ kind: 'identity_bad_entry', where: p.person_key, value: p.entry_keys.filter(k => !keys.includes(k)) });
    if (!keys.length) continue;
    if (p.confidence === 'low') {
      issues.push({ kind: 'identity_low_confidence', where: p.person_key, value: { label: p.label_zh, entries: keys, evidence: p.evidence } });
      continue;
    }
    let name = p.name_zh;
    let revealed = null;
    if (name) {
      const cue = Number.isInteger(p.name_srt_index) ? cues[p.name_srt_index] : null;
      const nameCore = norm(name).slice(0, 2);
      if (!cue || !nameCore || !norm(cue.text).includes(nameCore)) {
        issues.push({ kind: 'identity_name_not_in_subtitles', where: p.person_key, value: { name, srt_index: p.name_srt_index } });
        name = null;
      } else {
        revealed = { episode, t: Math.round(cue.start * 1000) / 1000 };
      }
    }
    let id;
    if (p.roster_id) {
      if (!rosterIds.has(p.roster_id)) {
        issues.push({ kind: 'identity_bad_roster_id', where: p.person_key, value: p.roster_id });
        continue;
      }
      id = p.roster_id;
    } else {
      const base = `guest_${String(p.person_key).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'person'}`;
      id = base;
      for (let n = 2; usedIds.has(id); n++) id = `${base}_${n}`;
      usedIds.add(id);
      people.push({
        character_id: id,
        display_name_zh: name,
        canonical_name: name ? (p.name_en || null) : null,
        label_zh: p.label_zh,
        house: p.house || null,
        name_revealed_at: revealed,
        first_seen: { episode, t: Math.min(...keys.map(k => byKey.get(k).t)) },
        evidence: p.evidence,
        confidence: p.confidence,
        source: 'seed_identity',
        status: 'proposed',
      });
    }
    for (const k of keys) {
      taken.add(k);
      assign.set(k, id);
    }
  }
  for (const e of entries) if (!taken.has(e.key)) issues.push({ kind: 'identity_unresolved', where: e.key, value: e.note });
  return { people, assign, issues };
}

// Rewrites unknown ids in the scene KB in place.
function applyIdentities(sceneKb, assign) {
  for (const s of sceneKb.scenes) {
    const local = new Map();
    for (const c of s.characters) {
      // keys are `<scene_id>:<unknown id>` or the bare unknown id (stable across re-merges)
      const id = assign.get(`${s.scene_id}:${c.id}`) || assign.get(c.id);
      if (id) local.set(c.id, id);
    }
    if (!local.size) continue;
    const re = (id) => local.get(id) || id;
    const merged = [];
    for (const c of s.characters) {
      const id = re(c.id);
      const prev = merged.find(x => x.id === id);
      if (prev) {
        prev.on_screen.push(...c.on_screen);
        prev.voice_only.push(...c.voice_only);
        prev.evidence = [...new Set([...prev.evidence, ...c.evidence])];
      } else {
        merged.push({ ...c, id, identified_from: c.id !== id ? c.id : undefined });
      }
    }
    s.characters = merged;
    for (const d of s.key_dialogue) if (d.speaker_id) d.speaker_id = re(d.speaker_id);
    for (const v of s.visual_evidence) v.character_ids = v.character_ids.map(re);
    for (const k of s.knowledge_cues) k.character_id = re(k.character_id);
  }
}

// Unknown ids are unique per episode (unknown_s<segment>_<n>), so assignments are stored by
// bare id when every scene agrees — scene ids shift whenever the merge rules change.
function stableAssignments(assign) {
  const byId = new Map();
  for (const [key, id] of assign) {
    const u = key.includes(':') ? key.split(':')[1] : key;
    if (!byId.has(u)) byId.set(u, new Set());
    byId.get(u).add(id);
  }
  const out = {};
  for (const [key, id] of assign) {
    const u = key.includes(':') ? key.split(':')[1] : key;
    out[byId.get(u).size === 1 ? u : key] = id;
  }
  return out;
}

module.exports = { stableAssignments, IDENTITY_SCHEMA, collectUnknowns, identityPrompt, acceptIdentities, applyIdentities };
