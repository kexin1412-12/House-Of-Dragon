const { compilePrompt } = require('../../../prompts/prompt-compiler');

function buildSceneSlicingSystemPrompt(options = {}) {
  return compilePrompt({ task: 'scene_slicing', ...options }).system;
}

function buildSceneSlicingUserPrompt({
  videoId = 'unknown-video',
  episode = '',
  clipIndex = null,
  clipStartTime = null,
  clipEndTime = null,
  subtitles = '',
  candidateBoundaries = [],
  frameNotes = [],
  clipBoundaryContext = null,
} = {}) {
  const clipLabel = clipIndex == null ? '全片或当前片段' : `片段 ${clipIndex}`;
  const range =
    clipStartTime == null || clipEndTime == null
      ? '未提供'
      : `${clipStartTime} - ${clipEndTime} 秒`;

  return `
请为下面的${clipLabel}做剧情场景切片。

基本信息：
- video_id: ${videoId}
- episode: ${episode}
- 当前片段在整集中的绝对时间范围: ${range}

候选切点：
${candidateBoundaries.length ? JSON.stringify(candidateBoundaries, null, 2) : '[]'}

关键帧/画面备注：
${frameNotes.length ? JSON.stringify(frameNotes, null, 2) : '[]'}

分包边界说明（仅描述传输分包，不代表剧情场景边界）：
${clipBoundaryContext ? JSON.stringify(clipBoundaryContext, null, 2) : '无'}

字幕：
${subtitles || '（未提供字幕）'}

请输出如下 JSON：
{
  "video_id": "${videoId}",
  "episode": "${episode}",
  "clip_index": ${clipIndex == null ? 'null' : JSON.stringify(clipIndex)},
  "clip_start_time": ${clipStartTime == null ? 'null' : Number(clipStartTime)},
  "clip_end_time": ${clipEndTime == null ? 'null' : Number(clipEndTime)},
  "scenes": [
    {
      "scene_id": "tmp_s001",
      "start_time": 0,
      "end_time": 96,
      "type": "non_story | story | transition | title_sequence",
      "title": "简短中文标题",
      "location": "地点，如不明确写 null",
      "core_characters": ["角色1", "角色2"],
      "dramatic_goal": "这个场景里人物想达成什么",
      "conflict": "这个场景的主要冲突或张力",
      "plot_fact": "客观发生了什么，不要解读过度",
      "plot_reading": "这一段在叙事上的意义，可以分析人物关系、权力变化、伏笔、主题",
      "boundary_reason": "为什么这里开始/结束是一个场景边界",
      "continues_from_previous": false,
      "continues_to_next": false,
      "key_dialogue": [
        {
          "time": 250,
          "speaker": "角色名或 unknown",
          "line": "关键台词"
        }
      ],
      "visual_notes": [
        "重要画面、道具、构图、颜色、沉默、动作"
      ],
      "tags": ["政治", "家庭", "战争", "伏笔"]
    }
  ],
  "coverage_check": {
    "covers_full_input_range": true,
    "has_time_gaps": false,
    "has_overlaps": false,
    "notes": []
  }
}

检查要求：
1. 覆盖当前输入片段的全部时间范围。
2. 场景之间不要时间重叠。
3. 明显过长的场景要拆分。
4. 明显过短且无叙事意义的场景要合并。
5. 如果当前片段的开头/结尾显然接着前后片段，设置 continues_from_previous / continues_to_next。
`.trim();
}

const SCENE_SLICING_SCHEMA = {
  type: 'object',
  required: ['video_id', 'episode', 'scenes', 'coverage_check'],
  properties: {
    video_id: { type: 'string' },
    episode: { type: 'string' },
    clip_index: { type: ['number', 'string', 'null'] },
    clip_start_time: { type: ['number', 'null'] },
    clip_end_time: { type: ['number', 'null'] },
    scenes: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'scene_id',
          'start_time',
          'end_time',
          'type',
          'title',
          'plot_fact',
          'plot_reading',
          'boundary_reason',
          'continues_from_previous',
          'continues_to_next',
        ],
        properties: {
          scene_id: { type: 'string' },
          start_time: { type: 'number' },
          end_time: { type: 'number' },
          type: { type: 'string', enum: ['non_story', 'story', 'transition', 'title_sequence'] },
          title: { type: 'string' },
          location: { type: ['string', 'null'] },
          core_characters: { type: 'array', items: { type: 'string' } },
          dramatic_goal: { type: ['string', 'null'] },
          conflict: { type: ['string', 'null'] },
          plot_fact: { type: 'string' },
          plot_reading: { type: 'string' },
          boundary_reason: { type: 'string' },
          continues_from_previous: { type: 'boolean' },
          continues_to_next: { type: 'boolean' },
          key_dialogue: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                time: { type: 'number' },
                speaker: { type: 'string' },
                line: { type: 'string' },
              },
            },
          },
          visual_notes: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    coverage_check: {
      type: 'object',
      properties: {
        covers_full_input_range: { type: 'boolean' },
        has_time_gaps: { type: 'boolean' },
        has_overlaps: { type: 'boolean' },
        notes: { type: 'array', items: { type: 'string' } },
      },
    },
  },
};

module.exports = {
  buildSceneSlicingSystemPrompt,
  SCENE_SLICING_SCHEMA,
  buildSceneSlicingUserPrompt,
};
