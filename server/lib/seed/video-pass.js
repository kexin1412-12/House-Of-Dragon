// Pass 1 (Seed watches one segment): schema + user prompt. All times the model sees and
// returns are SEGMENT-RELATIVE seconds; code adds the segment start afterwards.

const { compilePrompt } = require('../../prompts/prompt-compiler');
const { rosterText } = require('./roster');

const S = { type: 'string' };
const SN = { type: ['string', 'null'] };
const N = { type: 'number' };
const obj = (properties) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const arr = (items) => ({ type: 'array', items });
const en = (...values) => ({ type: 'string', enum: values });
const interval = { type: 'array', items: N, minItems: 2, maxItems: 2 };

const PHASES = ['setup', 'rising', 'development', 'turning', 'climax', 'resolution'];

const VIDEO_FACTS_SCHEMA = obj({
  scenes: arr(obj({
    local_id: S,
    start: N,
    end: N,
    type: en('story', 'non_story', 'title_sequence', 'transition'),
    continues_from_previous: { type: 'boolean' },
    continues_to_next: { type: 'boolean' },
    boundary_reason: S,
    title: S,
    location: S,
    dramatic_goal: SN,
    conflict: SN,
    plot_fact: S,
    plot_reading: S,
    narrative: obj({ phase: en(...PHASES), importance: N, tension: N, role: S }),
    characters: arr(obj({
      id: S,
      on_screen: arr(interval),
      voice_only: arr(interval),
      evidence: arr(en('face', 'voice', 'named_in_dialogue', 'costume', 'context')),
      confidence: en('high', 'medium', 'low'),
      role_in_scene: en('main', 'supporting', 'background'),
      action: SN,
      emotion: SN,
      note: SN,
    })),
    key_dialogue: arr(obj({
      srt_index: { type: ['integer', 'null'] },
      t: N,
      speaker_id: SN,
      line: S,
      speaker_basis: en('on_screen_mouth', 'voice', 'context', 'unknown'),
    })),
    shot: obj({ framing: S, camera: S, light: S, intent: S, emotion: S, editing_pattern: S }),
    shots: arr(obj({ t: N, framing: S, note: S })),
    visual_evidence: arr(obj({
      t: N,
      kind: en('costume', 'color', 'prop', 'composition', 'gesture', 'setting', 'creature', 'other'),
      description: S,
      character_ids: arr(S),
    })),
    knowledge_cues: arr(obj({
      t: N,
      character_id: S,
      kind: en('learns', 'reveals', 'hides', 'suspects', 'lies', 'misreads', 'witnesses'),
      about: S,
      how: S,
      srt_index: { type: ['integer', 'null'] },
    })),
    tags: arr(S),
  })),
  coverage_check: obj({
    covers_full_input_range: { type: 'boolean' },
    has_time_gaps: { type: 'boolean' },
    has_overlaps: { type: 'boolean' },
    notes: SN,
  }),
});

function videoSystemPrompt({ showId, episode }) {
  // seasonState null: later-arc labels from the season file must not reach the model.
  return compilePrompt({ task: 'seed_video_facts', showId, episode, seasonState: null }).system;
}

function fmt(t) {
  return Number(t).toFixed(1);
}

function buildVideoUserPrompt({ episode, segment, segmentCount, cues, roster, previousTail }) {
  const len = segment.end - segment.start;
  const subs = cues.length
    ? cues.map(c => `[#${c.srt_index}] ${fmt(c.start)}–${fmt(c.end)}  ${c.text.replace(/\n/g, ' / ')}`).join('\n')
    : '（本段无字幕）';
  const prev = previousTail
    ? `上一段最后一场（仅供判断是否延续，不要重复输出）：${previousTail.title}｜地点 ${previousTail.location}｜人物 ${previousTail.characters.join('、') || '无'}`
    : '这是本集第一段。';
  return [
    `剧集：${episode}，第 ${segment.index}/${segmentCount} 段。`,
    `本段视频时长 ${fmt(len)} 秒。所有时间都用本段内的秒数（视频从 0 开始），范围 0–${fmt(len)}。`,
    prev,
    '',
    '人物名单（characters[].id、speaker_id、knowledge_cues.character_id 只能用这些 ID；认不出的人用 unknown_1、unknown_2……并在 note 写外貌与身份线索，同一个陌生人在本段内保持同一编号）：',
    rosterText(roster),
    '',
    '本段字幕（[#编号] 开始–结束 秒，已换算到本段时间）：',
    subs,
  ].join('\n');
}

module.exports = { VIDEO_FACTS_SCHEMA, PHASES, videoSystemPrompt, buildVideoUserPrompt };
