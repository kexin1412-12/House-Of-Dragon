# AI Prompt 分层

## Core Prompt / Show Profile / Season State

新生成链路使用 `prompt-compiler.js` 统一编译，组合顺序固定为：

1. `core/*.md`：跨电视剧复用的任务、证据、剧透和输出原则。
2. `kb/shows/<show_id>/show-profile.json`：作品标题、类型、分析重点、语言风格、可信来源及本剧 ontology。
3. `kb/shows/<show_id>/seasons/Sxx/season-state.json`：本季叙事弧、活动群体、关系/状态关注点和人工审批规则。
4. 调用时的 season、episode、cursor：只描述本次运行边界。

稳定的 Core 放在最前，动态配置放在最后。调用方继续通过 Structured Output Schema 约束 JSON 结构，Prompt 不复制整份 Schema。没有 Show Profile 的新电视剧会使用通用 profile，而不会回落到《龙之家族》。旧的 `kb/episodes/<show>.season-<n>.json` 仍可作为 Season State 的兼容读取源。

每部电视剧拥有自己的动态本体。Show Profile 的 `ontology` 声明实体类型、关系类型、状态维度、事件类型和可选分析模块；Season State 的 `ontology_delta` 可以按季增加、移除或覆盖这些定义。Prompt Compiler 会计算 `effective_ontology`，所有 Agent 和动态 Structured Output Schema 共同使用它。需要人工审批时，只有 `ontology_delta.status=approved` 的变更才进入生产运行。`group_dynamics`、`investigation`、`romance_progression` 等都是可选模块，未启用时 Agent 不得自行生成对应结构。

新电视剧可以先运行 `npm run ontology-propose -- --show <show_id> --season 1 --description-file intro.txt --subtitle episode.srt`。流程依次调用 Show Classifier、Module Planner，并根据 `kb/ontology/module-catalog.json` 确定性地产生 `status=proposed` 的初始本体。处理更多剧集后，可以通过 `--review-observations observations.json` 调用 Ontology Review Agent。两种模式都只写入 `kb/shows/<show_id>/proposals/`，不会自动修改生产配置。

Show Profile 可以通过 `prompt_overlay` 引用作品级写作规则，通过 `voice_profile` 引用角色内心声音与观众立场词典。动态人物卡的标签和主角 id 也由 Show Profile 决定，因此非政治剧不必使用“阵营”等字段。

当前已接入统一编译器的入口包括：

- 实时文字陪看与多模态视觉陪看；
- 动态人物卡、人物档案、角色内心起手与持续对谈；
- 平行世界线起手、继续推演与观众立场总结；
- Scene Analyst、符号 Hotspot、人脸识别与 Evidence Gate；
- 整集标注、逐场景增强、角色校对、字幕知识提炼、lore 提炼与 recap 时间标注；
- 检索相关性、回答质量和剧透安全评测。

新增电视剧时至少创建 `show-profile.json`。只有确实需要作品专属语气时才增加 `prompt-overlay.md`；只有启用多声部角色内心功能时才增加 `voice-profile.json`。缺少后两者时编译器和声音加载器会使用通用配置。

当前解析 prompt 分成三类入口：

1. `server/agent.js`：播放器旁边的实时问答入口。
2. `server/lib/scene_analyst/agent.js`：批量生成 scene 结构化解读。
3. `server/lib/scene_analyst/hotspot_agent.js`：单个符号热点生成。

通用规则放在 `common/`，入口只负责组合。

## Common（跨入口规则）

- `common/anti-bloat.js`：反废话、Lore-first、视觉描述剥离、空话黑名单。
- `common/companion-role.js`：资深剧友人设与“只解释当下”的目标。
- `common/spoiler-boundary.js`：统一的当前 cursor 防剧透边界。
- `common/evidence-priority.js`：身份识别与关系解读分离后的证据优先级。
- `common/power-subtext.js`：试探、软威胁、信息差、第二层与按需解读角度。
- `common/companion-style.js`：陪看语气、允许句式、禁用开头与不确定表达。
- `common/companion-core.js`：组合以上公共层，供文字与视觉入口共同复用。

所有实时问答、scene 解读、热点生成都应复用这里的规则，不要在各入口复制一份。

## 实时视觉解读

## System（长期规则）

`vision/index.js` 按顺序组合以下层，随后由 `agent.js` 追加 `common/anti-bloat.js` 与 `answer-spec.js`：

- `vision/identity.js`：角色与任务边界
- `vision/grounding.js`：防剧透、证据优先级、事实纪律
- `vision/analysis.js`：对白与视觉解读流程
- `vision/literary.js`：深挖档的论断、意象、反差与收束
- `vision/style.js`：语言风格与禁止项
- `answer-spec.js`：一句、简明、深挖三档输出契约

## User（本轮输入）

`vision/user.js` 只组装当前图片、用户问题与运行时 JSON。运行时数据不会写进 System，也不携带固定分析规则。

`agent.js` 负责准备本轮数据，并调用以上模块；普通文字问答由 `dialogue.js` 组合公共陪看层与文字入口运行规则，不再在 `agent.js` 内维护一份并行大 Prompt。

## Scene / Hotspot 生成

- `scene_analyst/agent.js`：保留结构化字段、工具调用和防剧透规则；写作层复用 `common/anti-bloat.js`。
- `scene_analyst/hotspot_agent.js`：保留单热点输出契约；写作层复用 `common/anti-bloat.js`。

后续如果要调整“不要啰嗦 / Lore-first / 禁止句式”，优先改 `common/anti-bloat.js`。
