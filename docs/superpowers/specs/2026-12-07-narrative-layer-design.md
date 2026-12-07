# 时序叙事数据层｜设计文档（方案 B · 叠加层）

状态：待审阅 · 日期：2026-12-07 · 范围：仅 S1E5（house_of_dragon_05）

## 1. 为什么做

关系图、剧情时间线、立场追踪、AI 问答四个功能各读各的数据（`/api/agent/characters/relationship-graph` 读 characters.json，`/api/storyline` 读 storyline.json，`/api/stance/triggers` 读 stance.json，问答读检索切块），彼此之间没有共用的事件 ID，所以无法互相引用、互相增强。这层数据要成为它们共同的"底层叙事事实"，并且让每条事实都知道"观众什么时候才能看到它"。

调研了 9 个相近产品/项目（见第 9 节），没有一个同时具备：观众揭晓时间、观众视角防剧透、角色认知（谁知道什么）。这是本项目在 Seed 等通用视频理解模型之上真正的差异点。

## 2. 目标 / 非目标 / 反目标

目标
- 为 S1E5 建一份结构化叙事数据：事件、事实声明、事件关联、角色认知、未解疑问，每条都带揭晓时间和原片证据。
- 提供一个按观看进度读取的统一入口，保证未揭晓的内容任何渠道都拿不到。
- 问答先接入这层数据并用评测证明有效；之后关系图、时间线再迁过来。

非目标
- 不做跨集、跨季（本地只有 S1E5 和 S3E1，不连续）。
- 不迁移数据库（仍用 JSON）。不引入 Graphiti / Neo4j / PostgreSQL。
- 不做推理板 UI（后续单独设计，本层为它预留数据）。
- 不改关系图、剧情时间线的数据来源（第 7 节第 3 步另行设计：人物库是全剧共用的，含 S3E1，而本层只覆盖 S1E5，迁移需要单独处理两套数据的合并）。【设计者决定】
- 不做用户个性化。

反目标（做出来但等于失败的情况）
- 任何一条未揭晓的事实、关联、角色认知，通过问答、卡片、图谱、推荐问题泄露给观众。
- 把推断或角色台词当成剧情事实展示。
- 模型在没有证据时补全内容，而不是标"未确认"。
- 破坏现有功能：旧 JSON 文件和现有接口保持不变。

## 3. 约束

- 揭晓时间写法必须和现有检索切块一致：`available_from_episode`（"S01E05"）+ `available_from_time`（集内秒数），以便直接复用 `server/lib/retrieval/temporal-filter.js` 的 `filterEligible`。注意：它在没有进度时仍会放行不带时间的基线记录，所以 narrative 层的每条记录都必须带时间，不允许做成基线记录。
- 所有时间从 scene.json 的场景起止时间取，不手填。
- 所有知识库路径走 `server/lib/kb-paths.js`，新文件放在 `server/kb/videos/house_of_dragon_05/`。
- 数据契约在 `server/lib/narrative-schema.js` 上扩展（现有 Event / Relation / State 只有单元测试在用，可以安全修改）。
- 线上部署是 Vercel 静态前端 + 独立后端，新数据只走后端读取。

## 4. 方案比较（已选 B）

| 方案 | 做法 | 取舍 |
| --- | --- | --- |
| A 推倒重来 | 新建统一数据文件，旧文件全部由它生成 | 最干净，但四个功能的接口要同时改，改动面大、难以分步验证 |
| **B 叠加层（选定）** | 每集新增 narrative.json，用 ID 引用现有 scene_id / character_id / 剧情节点 ID / 符号 ID；旧文件不动 | 风险最小，每一步可以单独验证；代价是迁移期两套数据并存 |
| C 图数据库 | 直接上 Graphiti 或 PostgreSQL 时序图谱 | 一集几十个事件用不上；两份 Notion 方案都建议暂缓 |

关于开源：调研的 9 个里，可直接拿来用的开源项目只有 Graphiti（时序知识图谱）、Story Curves（叙事顺序可视化）和 MovieGraphs（数据集）；其余都是闭源产品。数据层自己写，借鉴它们的设计，不直接引入 Graphiti，原因：它是 Python 库、需要图数据库并在写入时调用 LLM，而本项目是 Node + JSON；它会自动用新信息推翻旧信息，没有角色认知和观众揭晓时间，用它反而要处处绕开。自写部分只有数据契约、校验脚本和读取函数，规模小。开源组件留给界面层：推理板 / 关系图可用 React Flow 或 Cytoscape.js，时间线可参考 Story Curves 的画法（许可证使用前核实）。

## 5. 数据设计

文件：`server/kb/videos/house_of_dragon_05/narrative.json`，顶层 `{ schema_version, video_id, show_id, episode, events, claims, links, beliefs, questions }`。

公共字段（每条记录都有）
- `id`、`status`：proposed / approved / rejected（沿用 narrative-schema 的 RECORD_STATUS）
- `source`：legacy（从旧数据迁移）/ model / human
- `revealed_at`：`{ episode, t }`，观众最早能看到这条记录的时间
- `evidence`：数组，每项 `{ kind: subtitle|visual|knowledge_base, scene_id, start, end, quote, precision: exact|approx }`
- 没有依据的字段一律 `null` 并在 `unconfirmed` 里写明缺什么，不让模型补

### 5.1 Event 事件
一个"社交情境"算一个事件（参考 MovieGraphs，平均约 44 秒），S1E5 预计 40–60 个。
- `scene_ids`（连续场景）、`start` / `end`（取首尾场景时间）
- `participants`：`[{ character_id, role: actor|target|witness }]`
- `summary`：只写能观察到的内容
- `story_order`：整数序号（故事内先后），未知为 null；`story_order_revealed_at`：观众何时得知真实先后（闪回本身可能是剧透）
- `legacy_refs`：对应的 storyline node_id / stance trigger_id / symbol_id
- 播到一半时的可见性【设计者决定】：事件在开始时间揭晓，此时只返回参与人物和已揭晓的事实声明（每条 Claim 按自己证据的时间揭晓）；`summary` 到事件结束时间才返回。这样立场触发点落在事件中途时，仍能查到对应事件，又不会提前看到整段摘要。

### 5.2 Claim 事实声明
可以单独核验的一句话。
- `type`：observed（画面/字幕可见）、stated（角色说的，不代表真相，带 `speaker_id`）、inferred（推断）、world_rule（世界规则，如"维斯特洛没有离婚"）
- `statement`、`about_event_ids`
- `truth`：true / false / unknown；`truth_revealed_at`：观众何时得知真假（早于此时一律按 unknown 返回）
- 本集之外揭晓的真相【设计者决定】：允许 `truth_revealed_at` 指向后续集（如 S01E08），此时 `t` 为 null，表示从该集开头起可见。真相只能来自现有人工整理的知识库（如 characters.json 的状态时间线，证据 kind=knowledge_base），不让模型凭记忆补；没有可靠来源时保持 unknown。

### 5.3 Link 关联
- `type`：causes、possibly_causes、follows、setup_payoff、contradicts
- `from` / `to`：类型签名限定。causes / possibly_causes / follows / setup_payoff 只连 Event→Event；contradicts 只连 Claim↔Claim
- 可见规则：两端都已揭晓，且 link 自身的 `revealed_at` ≤ 当前进度
- 矛盾的说法同时保留，不互相覆盖（与 Graphiti 的"新信息自动推翻旧信息"相反）

### 5.4 Belief 角色认知
- `character_id`、`claim_id`、`attitude`：knows / believes / suspects / denies / unknown
- `from_event_id`（在哪个事件得知）、`via`：saw / told / overheard / inferred
- 没有证据证明知情时用 unknown，不断言"不知道"

### 5.5 OpenQuestion 未解疑问（参考 StoryTeardown）
- `question`、`related_event_ids`
- `status_timeline`：`[{ from: {episode,t}, status: open|conflicting|answered, evidence_claim_ids }]`，同一疑问随进度变化
- 状态只用描述，不打分；同时是将来调查板上的"疑问卡"

### 5.6 现有人物状态与关系
不迁移，也不改 characters.json（它是全剧共用的，S3E1 和关系图接口都在读）。【设计者决定】在 narrative.json 里加叠加表 `character_overlays`：每项用 `{ character_id, state_index }` 或 `{ relationship_source, relationship_target, timeline_index }` 指向原记录，补上本集内的秒级 `revealed_at`（取 `triggered_by_scene_id` 的场景时间）、`triggered_by_event_id`，以及可选的倾向 positive / negative / complex（不用数值）。

## 6. 数据生产流程（S1E5）

1. 迁移脚本（不调模型）：10 个剧情节点、10 个立场触发点、人物状态变化中带 `triggered_by_scene_id` 的记录 → 初始 Event（source=legacy）；scene.json 中 48 个场景共 118 条伏笔引用（setup/payoff）→ 去重后归属到事件，生成 setup_payoff Link。
2. 补齐事件：把剩余场景按"连续、同地点、同一组人物"合并成候选事件，由模型命名摘要（status=proposed）。
3. 模型抽取 Claim / Belief / OpenQuestion：输入单个事件的场景 `plot.fact`、字幕和人物表；只能用当前事件及之前的材料（防止离线整集分析把后文混进前文）。当前用 Gemini，Provider 可换 Seed。
4. 不做人工审核（用户决定，2026-12-07）：迁移来的旧数据（source=legacy，原本就是人工整理的）直接记为 approved；模型新抽取的记录保持 proposed，也对观众可见，但界面上必须标"AI 提议、未核验"，问答引用时同样注明。rejected 状态保留给以后补审核时使用。暂不开发审核界面。
5. 校验脚本（必须全部通过才能发布）：
   - ID 引用完整；Link 类型签名合法
   - `revealed_at` ≥ 证据在屏幕上出现的时间；Link 的 revealed_at ≥ 两端
   - `truth_revealed_at` ≥ `revealed_at`
   - 用现有 33 道防剧透诱导题跑一遍，泄露数为 0（这批题主要测跨集剧透）
   - 【设计者决定】新增 10 道集内诱导题：在某事件揭晓前几秒提问该事件或其后果，泄露数必须为 0

## 7. 读取接口与接入顺序

- `server/lib/narrative.js` 提供 `getNarrativeAt(videoId, cursor)`：只返回未被否决（approved 或 proposed）且已揭晓的记录，每条带上 status 和 source，供界面标注"AI 提议、未核验"；Claim 的 truth 在 truth_revealed_at 前返回 unknown；OpenQuestion 返回当前进度对应的状态。复用 `filterEligible` 的判定。
- 接入顺序：
  1. 数据 + 校验 + 读取函数
  2. 检索切块新增 `narrative_event` / `narrative_claim` 两类知识，问答受益；新增 10–15 道因果、角色认知评测题，与现状做对比。【设计者决定】不预设及格分数，报告逐题对比和典型失败；防剧透是硬指标（0 泄露）
  3. 关系图、剧情时间线改为从同一读取函数取数（"统一底层"真正落地）
  4. 推理板（另行设计）

### 不审核带来的风险与对策

- 模型的事实错误会直接显示给观众（参考 Prime Video X-Ray 因事实错误下架）。对策：所有模型记录标"AI 提议、未核验"；校验脚本是唯一的硬门槛；推断类 Claim 必须带证据，否则校验不通过。
- 剧透错误是最严重的错误类型，靠第 6 节的两组诱导题（跨集 33 道 + 集内 10 道）兜底，泄露数必须为 0。
- 作品集或对外展示时需说明：模型抽取部分未经人工核验。
- 以后要补审核时，只需加一个 approve / reject 界面，并把读取规则改成"只返回 approved"，数据结构不用改。

## 8. 留给实现者决定的

- 事件合并的具体启发式和阈值
- 模型抽取的 Prompt 写法与分批方式
- Studio 审核视图的具体样式
- narrative.json 内部数组排序、ID 命名格式

## 9. 参考产品与借鉴点

| 来源 | 借鉴 | 不借鉴 |
| --- | --- | --- |
| StoryTeardown | 观察/解读/覆盖局限分开；未解疑问线索表；时间码"约"标记 | 无观众进度概念 |
| Graphiti | 关联类型签名校验；失效不删除；人物别名三步合并（后续接新集时用） | 新信息自动推翻旧信息；按写入时间当揭晓时间（我们是离线整集分析） |
| MovieGraphs | 事件粒度=社交情境；Reason→inferred Claim；关系起止点 | — |
| Story Curves | 故事顺序用序号；故事顺序也要有揭晓时间 | 全序排列（我们用偏序） |
| Dramaturg / PersonaMatrix | 关系按时间段记录、随进度累计 | 数值化正负倾向 |
| CtrlMovie Atlas | world_rule 类事实 | 预设角色弧线模板 |
| Scriptoplay | 推测节点样式、因果边动画（留给推理板） | 推演"并回正史" |
| Prime Video X-Ray Recaps | 按进度分档回顾、暂停时入口；其 2025-12 事实错误下架说明"可追溯证据"必要 | 只靠生成后审查防剧透 |

未核实：PersonaMatrix 的数据模型与客户；Scriptoplay 只有前端演示数据；X-Ray 防剧透审查规则。
