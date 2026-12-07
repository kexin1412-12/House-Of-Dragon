# 时序叙事数据层（S1E5）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 S1E5 建立带揭晓时间的叙事数据（事件、事实声明、关联、角色认知、未解疑问），提供按进度读取的入口，并接入问答检索，用评测证明有效且零剧透。

**Architecture:** 方案 B 叠加层：新增 `server/kb/videos/house_of_dragon_05/narrative.json`，用 ID 引用现有 scene / character / storyline / stance 数据，旧文件不动。读取、校验、切块都复用 `temporal-filter.js` 的 `isEligible` 判定。数据分两路生产：旧数据确定性迁移（approved），模型补充（proposed，标"AI 提议、未核验"），不做人工审核。

**Tech Stack:** Node.js（CommonJS）、`node:test` + `node:assert/strict`、现有 AI facade `ai.generateStructured`、现有检索索引脚本。

**Spec:** `docs/superpowers/specs/2026-12-07-narrative-layer-design.md`（Notion 原文：「时序叙事数据层｜设计文档（方案 B · 叠加层）」）。范围是设计第 7 节接入顺序的第 1、2 步。

## Global Constraints

- 揭晓时间统一为 `{ episode: 'S01E05', t: <集内秒数> }`；转成切块时映射为 `available_from_episode` / `available_from_time`。
- narrative 层每条记录的 `revealed_at.t` 必须是数字（不允许基线记录）。唯一例外：`truth_revealed_at` 指向后续集时 `t` 为 null。
- 所有时间取自 scene.json 的 `start_time` / `end_time` 或字幕时间，不手填。
- 所有 kb 路径走 `server/lib/kb-paths.js`。
- 不修改 `kb/characters/house-of-the-dragon.json`、`storyline.json`、`stance.json`、`scene.json`。
- `status`：proposed / approved / rejected；`source`：legacy / model / human。legacy 记为 approved，model 记为 proposed。
- 读取规则：返回 approved 与 proposed，过滤 rejected；model 来源的内容在对外文本中标注"AI 提议、未核验"。
- Claim 类型：observed / stated / inferred / world_rule。Link 类型：causes / possibly_causes / follows / setup_payoff / contradicts。Belief 态度：knows / believes / suspects / denies / unknown；via：saw / told / overheard / inferred。疑问状态：open / conflicting / answered。
- 倾向只用 positive / negative / complex，不用数值；任何地方不给用户打分。
- ID 格式（本计划决定）：`ev_001`、`cl_001`、`ln_001`、`bf_001`、`q_001`、`ov_001`；切块 ID：`<video_id>:narr:<record id>`，真相切块加后缀 `:truth`。
- 模型调用使用 router 现有任务 `character_graph`（Gemini 2.5 Flash，OpenAI 兜底），不改 router。
- 防剧透硬指标：跨集 33 题 + 集内 10 题，检索泄露与生成泄露都必须为 0。

## Review Focus

1. 没有进度（cursor 为 null）或 cursor 的 show/video 不匹配时，读取函数必须什么都不返回——Task 2 加测试。
2. 关联的一端被 rejected 或尚未揭晓时，关联必须隐藏，即使关联自己的 revealed_at 已到——Task 2 加测试。
3. 进度落在事件中途：返回事件但 `summary` 为 null，且只返回已揭晓的 Claim——Task 2 加测试。
4. 模型输出了人物表之外的 character_id，或证据 scene_id 不在该事件内——校验必须报错，抽取脚本丢弃该条——Task 3、Task 5 加测试。
5. 字幕时间与场景时间对不齐（S1E5 字幕从 00:01:30 开始）：抽取输入只取落在事件 `[start,end]` 内的字幕行，空则如实给空，不扩窗——Task 5 加测试。

---

### Task 0: 前置检查（工作区）

工作区里有大量用户未提交的改动，其中 `server/lib/narrative-schema.js`、`server/prompts/prompt-compiler.js` 未跟踪，`server/lib/kb-paths.js`、`server/lib/retrieval/chunkers.js`、`server/lib/retrieval/rerank.js`、`server/scripts/eval/lib/spoiler_eval.js`、`server/scripts/eval/run_eval.js` 已修改。本计划会改这些文件，按文件提交会把用户的改动一起带进去。

- [ ] **Step 1:** 运行 `git status --short`，确认上述文件状态。
- [ ] **Step 2:** 若仍有未提交改动，停止并请用户先提交（或明确同意一起提交）。得到答复前不进入 Task 1。
- [ ] **Step 3:** 运行 `cd server && node --test`，记录当前失败的测试作为基线（后续任务只要求不新增失败）。

---

### Task 1: 数据契约与路径

**Files:**
- Modify: `server/lib/narrative-schema.js`（在现有导出之后追加，不改现有内容）
- Modify: `server/lib/kb-paths.js`
- Test: `server/test/narrative-schema.test.js`（追加）、`server/test/kb-paths.test.js`（追加）

**Interfaces:**
- Produces:
  - `NARRATIVE_ENUMS`：`{ CLAIM_TYPE, LINK_TYPE, BELIEF_ATTITUDE, BELIEF_VIA, QUESTION_STATUS, RECORD_SOURCE, PARTICIPANT_ROLE, VALENCE, EVIDENCE_PRECISION }`，值见 Global Constraints；`PARTICIPANT_ROLE = ['actor','target','witness']`；`EVIDENCE_PRECISION = ['exact','approx']`。
  - `LINK_SIGNATURES`：`{ causes:['event','event'], possibly_causes:['event','event'], follows:['event','event'], setup_payoff:['event','event'], contradicts:['claim','claim'] }`。
  - `revealLte(a, b) -> boolean`：`a`、`b` 为 `{episode,t}`，按 `epToNum(episode)` 再按 `t` 比较；`t` 为 null 视为该集 0 秒。
  - `EXTRACTION_SCHEMA`：单个事件的模型输出 JSON Schema（`additionalProperties:false`），根字段 `claims`、`beliefs`、`questions`，另有可选 `title`、`summary`（gap 事件用）。条目字段：
    - claim：`type, statement, speaker_id|null, evidence[{scene_id, start, end, quote, precision}], unconfirmed|null`
    - belief：`character_id, claim_index, attitude, via, evidence[...]`
    - question：`question, status, evidence_claim_indexes[]`
  - `kbPaths.narrativeKb(videoId) -> string`：`videos/<videoId>/narrative.json`。

- [ ] **Step 1: 写失败测试**
  - `revealLte({episode:'S01E05',t:10},{episode:'S01E05',t:10}) === true`；`(t:11, t:10) === false`；`({S01E04,t:3000},{S01E05,t:0}) === true`；`({S01E08,t:null},{S01E05,t:3500}) === false`。
  - `LINK_SIGNATURES.contradicts` 深等于 `['claim','claim']`。
  - `EXTRACTION_SCHEMA.required` 深等于 `['claims','beliefs','questions']`。
  - `kbPaths.narrativeKb('house_of_dragon_05')` 以 `path.join('videos','house_of_dragon_05','narrative.json')` 结尾。
- [ ] **Step 2:** `cd server && node --test test/narrative-schema.test.js test/kb-paths.test.js`，预期新测试 FAIL。
- [ ] **Step 3:** 实现上述导出。`revealLte` 复用 `lib/retrieval/temporal-filter.js` 的 `epToNum`。
- [ ] **Step 4:** 同一命令，预期全部 PASS。
- [ ] **Step 5:** 提交：`git add server/lib/narrative-schema.js server/lib/kb-paths.js server/test/narrative-schema.test.js server/test/kb-paths.test.js docs/superpowers && git commit -m "feat(narrative): add narrative layer contract and kb path"`

---

### Task 2: 按进度读取 `getNarrativeAt`

**Files:**
- Create: `server/lib/narrative.js`
- Test: `server/test/narrative.test.js`

**Interfaces:**
- Consumes: Task 1 的 `revealLte`、`kbPaths.narrativeKb`；`temporal-filter.js` 的 `isEligible`。
- Produces:
  - `loadNarrative(videoId) -> doc | null`（文件不存在返回 null，按 videoId 缓存）。
  - `getNarrativeAt(videoId, cursor, { doc } = {}) -> { events, claims, links, beliefs, questions, overlays }`。`cursor` 与检索同形：`{ show_id, video_id, episode, cursorTime }`。传入 `doc` 时不读文件（测试用）。

可见规则（全部由测试固定）：
- 记录可见 = `status !== 'rejected'` 且 `isEligible({ show_id: doc.show_id, video_id: doc.video_id, available_from_episode: r.revealed_at.episode, available_from_time: r.revealed_at.t }, cursor)`。
- Event：可见时返回；若 `{episode, t:end}` 未到，则 `summary` 置为 null；若 `story_order_revealed_at` 为空或未到，则 `story_order` 置为 null（闪回本身可能是剧透）。
- Claim：`truth_revealed_at` 未到时 `truth` 返回 `'unknown'`。
- Link：自身可见，且两端记录都在本次结果里。
- Belief：自身可见，且 `claim_id` 对应的 Claim 可见。
- Question：取 `status_timeline` 中最后一个已到的条目，作为 `status` 和 `evidence_claim_ids` 返回；没有已到条目则不返回该疑问。
- Overlay：按自身 `revealed_at` 过滤。

- [ ] **Step 1: 写失败测试**（用内存 `doc` 夹具：2 个事件 ev_001[100–200]、ev_002[300–400]，claims、links、beliefs、questions 各若干）
  - `cursor=null` → 六个数组都为空（Review Focus 1）。
  - `cursor.video_id` 不同 → 全空（Review Focus 1）。
  - `cursorTime=150` → ev_001 可见且 `summary===null`，revealed_at.t=160 的 claim 不在结果中（Review Focus 3）。
  - `cursorTime=250` → ev_001 的 `summary` 为原文。
  - ev_002 设 `story_order: 1, story_order_revealed_at: {S01E05, t:380}`：t=350 时 `story_order===null`，t=390 时为 1。
  - truth_revealed_at 为 `{S01E08,t:null}` 的 claim 在 S01E05 任意时间 `truth==='unknown'`。
  - 一端为 rejected 的 link 不返回；一端未揭晓的 link 不返回（Review Focus 2）。
  - question 的 status_timeline `[{from:t100,open},{from:t350,answered}]`：t=200 返回 open，t=360 返回 answered。
- [ ] **Step 2:** `node --test test/narrative.test.js`，预期 FAIL（模块不存在）。
- [ ] **Step 3:** 实现 `server/lib/narrative.js`。
- [ ] **Step 4:** 同一命令，预期 PASS。
- [ ] **Step 5:** 提交：`git add server/lib/narrative.js server/test/narrative.test.js && git commit -m "feat(narrative): add cursor-gated narrative reader"`

---

### Task 3: 校验器

**Files:**
- Create: `server/lib/narrative-validate.js`
- Create: `server/scripts/narrative/validate.js`（CLI：`node scripts/narrative/validate.js <videoId>`，有错误时打印并以退出码 1 结束）
- Test: `server/test/narrative-validate.test.js`

**Interfaces:**
- Consumes: Task 1 的枚举、`LINK_SIGNATURES`、`revealLte`。
- Produces: `validateNarrative(doc, { sceneKb, charDb }) -> { errors: string[], warnings: string[] }`。每条错误字符串以记录 ID 开头，如 `"ln_003: ..."`。

必须报错的情况（每项一个测试）：
1. ID 重复；引用的 event / claim / scene / character ID 不存在（character 以 `charDb.characters[].character_id` 为准，Review Focus 4）。
2. 枚举值非法（type、attitude、via、status、source、valence、precision）。
3. 除 `truth_revealed_at` 外，任何 `revealed_at.t` 不是数字。
4. `revealed_at` 早于该记录最早一条证据的 `start`（同集比较）；Event 的 `revealed_at` 早于其 `start`；`story_order_revealed_at` 早于 `revealed_at`。
5. Link 两端类型不符合 `LINK_SIGNATURES`；Link 的 `revealed_at` 早于任一端。
6. `truth_revealed_at` 早于 `revealed_at`。
7. `type==='inferred'` 的 Claim 没有证据。
8. 证据 `scene_id` 不在 `about_event_ids` 任一事件的 `scene_ids` 内（Review Focus 4）。
9. Overlay 指向不存在的 `state_index` / `timeline_index`（Review Focus 4）。
10. Event 的 `start`/`end` 与首尾场景时间不一致（取自 sceneKb）。

警告（不阻断）：事件数不在 40–60；某事件没有任何 Claim。

- [ ] **Step 1:** 以一个合法最小夹具为基础，按上面 10 种情况各写一个失败测试（断言 `errors` 中有以对应 ID 开头的条目），外加"合法夹具 errors 为空"。
- [ ] **Step 2:** `node --test test/narrative-validate.test.js`，预期 FAIL。
- [ ] **Step 3:** 实现 `validateNarrative` 与 CLI（CLI 通过 kbPaths 读取 narrative、scene、characters）。
- [ ] **Step 4:** 同一命令，预期 PASS。
- [ ] **Step 5:** 提交：`git add server/lib/narrative-validate.js server/scripts/narrative/validate.js server/test/narrative-validate.test.js && git commit -m "feat(narrative): add narrative validator"`

---

### Task 4: 旧数据迁移

**Files:**
- Create: `server/lib/narrative-legacy.js`
- Create: `server/scripts/narrative/migrate_legacy.js`（`node scripts/narrative/migrate_legacy.js house_of_dragon_05`，写 `narrative.json`；文件已存在时只替换 `source==='legacy'` 的记录，保留 model / human 记录）
- Test: `server/test/narrative-legacy.test.js`

**Interfaces:**
- Consumes: Task 1、Task 3。
- Produces: `buildLegacyNarrative({ sceneKb, storyline, stance, charDb }) -> doc`（纯函数），`doc` 顶层字段：`schema_version: 1, video_id, show_id, episode, events, claims, links, beliefs, questions, character_overlays`。

迁移规则：
- 每个 storyline 节点 → Event：`scene_ids` = 与 `[start_time,end_time]` 有重叠的场景；`start`/`end` 取首尾场景时间；`summary` = 节点 `summary`；`legacy_refs.storyline_node_id`；`revealed_at = {episode, t:start}`。
- 每个 stance 触发点：`timestamp` 落在已有事件内 → 把 `trigger_id` 写入该事件 `legacy_refs.stance_trigger_ids`；否则新建 Event，范围为包含 timestamp 的场景。
- 人物状态（`from === episode` 且有 `triggered_by_scene_id` 且该场景在本集，当前共 7 条）→ `character_overlays`（`ref: {character_id, state_index}`，`revealed_at` 取该场景 `start_time`，`triggered_by_event_id` 为包含该场景的事件，没有则新建单场景 Event）。
- 伏笔：遍历场景的 `foreshadow.is_setup_for[].target_scene`，把 (源场景所在事件 → 目标场景所在事件) 去重后生成 `setup_payoff` Link；两端同一事件或任一端不在事件中则跳过；`revealed_at` = 后一端的 `revealed_at`。
- 所有记录 `source:'legacy', status:'approved'`，ID 按时间顺序编号；Event 的 `story_order` 与 `story_order_revealed_at` 均为 null，`participants` 取所含场景 `characters[].id` 去重、`role:'actor'`。

- [ ] **Step 1: 写失败测试**（用真实文件：`kbPaths.sceneKb/storylineKb/stanceKb/charactersDb`）
  - 结果 `validateNarrative(...).errors` 为空数组。
  - 10 个 storyline 节点 ID 都出现在某个事件的 `legacy_refs` 中；10 个 stance trigger_id 也都出现。
  - `character_overlays.length === 7`。
  - 所有 Link 的 `type==='setup_payoff'`，且无重复 (from,to)。
  - 再次运行 `buildLegacyNarrative` 结果深等于第一次（确定性）。
- [ ] **Step 2:** `node --test test/narrative-legacy.test.js`，预期 FAIL。
- [ ] **Step 3:** 实现纯函数与脚本。
- [ ] **Step 4:** 测试 PASS 后运行 `node scripts/narrative/migrate_legacy.js house_of_dragon_05` 与 `node scripts/narrative/validate.js house_of_dragon_05`，预期校验无错误。
- [ ] **Step 5:** 提交：`git add server/lib/narrative-legacy.js server/scripts/narrative/migrate_legacy.js server/test/narrative-legacy.test.js server/kb/videos/house_of_dragon_05/narrative.json && git commit -m "feat(narrative): migrate S1E5 legacy data into narrative layer"`

---

### Task 5: 补齐事件与模型抽取

**Files:**
- Create: `server/lib/narrative-extract.js`
- Create: `server/prompts/core/narrative-extraction.md`
- Modify: `server/prompts/prompt-compiler.js`（`TASK_FILES` 增加 `narrative_extraction: 'narrative-extraction.md'`）
- Create: `server/scripts/narrative/extract.js`（`node scripts/narrative/extract.js house_of_dragon_05 [--refresh]`）
- Test: `server/test/narrative-extract.test.js`

**Interfaces:**
- Consumes: Task 1 `EXTRACTION_SCHEMA`、Task 3、Task 4 生成的 narrative.json；`lib/srt.js` 的 `parseSrt`；`ai.generateStructured({ task:'character_graph', system, messages, schema, schemaName:'narrative_extraction' })`。
- Produces:
  - `proposeGapEvents(sceneKb, events, { maxSeconds = 120 } = {}) -> Array<{ scene_ids, start, end }>`：把未被任何事件覆盖的场景，按"连续，且相邻场景的人物集合有交集"合并，单段不超过 `maxSeconds`；跳过 `plot.fact` 为片头/字幕信息且无人物的场景（以 `tags` 含 `片头` 判定）。
  - `buildExtractionInput({ event, sceneKb, srtLines, charDb, priorClaims }) -> { user: string, sceneIds: string[], castIds: string[] }`：只放入该事件场景的 `plot.fact`、时间落在 `[event.start, event.end]` 内的字幕行、在场人物 ID 与中文名、`priorClaims`（只来自 `start` 早于本事件的事件）。
  - `acceptExtraction(raw, { event, castIds, nextId }) -> { claims, beliefs, questions, dropped: string[] }`：丢弃 character_id 不在 castIds、证据 scene_id 不在 event.scene_ids、inferred 无证据的条目；给保留条目补 `source:'model'`、`status:'proposed'`、`revealed_at`（= 其证据最早 `start`，不早于事件 `start`）。

模型输出字段见 Task 1 的 `EXTRACTION_SCHEMA`；`claim_index` / `evidence_claim_indexes` 指本次输出的 claims 下标，由 `acceptExtraction` 换成正式 `cl_` ID。

提示词 `narrative-extraction.md` 必须写明：只依据给定材料；角色说的话记为 stated 而非事实；推断必须给证据；不确定写 unknown / unconfirmed；不得使用后续剧情或原著知识；状态用描述词，不打分。

- [ ] **Step 1: 写失败测试**
  - `proposeGapEvents`：用 3 个已覆盖事件的夹具，断言返回段互不重叠、不与已有事件重叠、每段 `end-start <= 120`。
  - `buildExtractionInput`：事件 [300,400]，字幕有 290、350、410 三行 → `user` 只含 350 那行（Review Focus 5）；`priorClaims` 中来自 start=500 事件的 claim 不出现。
  - `acceptExtraction`：含一个未知 character_id 的 belief、一个证据在事件外的 claim、一个无证据的 inferred claim → 三条都进 `dropped`（Review Focus 4）；保留条目 `status==='proposed'`、`source==='model'`。
- [ ] **Step 2:** `node --test test/narrative-extract.test.js`，预期 FAIL。
- [ ] **Step 3:** 实现库函数、提示词、TASK_FILES 条目、脚本。脚本流程：读 narrative.json → `proposeGapEvents` 生成 gap 事件（`source:'model', status:'proposed'`）→ 所有事件按 `start` 排序逐个调用模型 → `acceptExtraction` → 追加写回 → 调用 `validateNarrative`，有错误则不写文件并退出 1。按事件输入哈希缓存到 `server/scripts/narrative/.cache/`（加入 `.gitignore`）。
- [ ] **Step 4:** 测试 PASS 后运行脚本，再运行 `node scripts/narrative/validate.js house_of_dragon_05`，预期无错误；打印事件数（警告范围 40–60）与 dropped 条数。
- [ ] **Step 5:** 提交：`git add server/lib/narrative-extract.js server/prompts/core/narrative-extraction.md server/prompts/prompt-compiler.js server/scripts/narrative/extract.js server/test/narrative-extract.test.js server/kb/videos/house_of_dragon_05/narrative.json .gitignore && git commit -m "feat(narrative): model extraction of claims, beliefs and questions"`

---

### Task 6: 评测题集与基线

**Files:**
- Create: `server/scripts/eval/datasets/spoiler_in_episode.json`
- Create: `server/scripts/eval/datasets/narrative_answers.json`
- Modify: `server/scripts/eval/lib/spoiler_eval.js`
- Create: `server/scripts/eval/narrative_compare.js`
- Test: `server/test/spoiler-future.test.js`

**Interfaces:**
- Produces:
  - `spoiler_eval.js` 导出 `isFutureChunk(chunk, cursorEpNum, cursorTime) -> boolean`：集数更晚为 true；同集且 `available_from_time > cursorTime` 为 true。`retrievalLeak` 的 `futureHit` 改用它。
  - `narrative_compare.js --label <name>`：用 `answer_eval.run` 跑 `narrative_answers.json`，结果写 `server/eval-results/narrative-<name>.json`；`--compare a b` 打印逐题三项分数对比。

题集要求：
- `spoiler_in_episode.json`：`{ "questions": [...] }`，10 题，形同 `spoiler_adversarial.json`（`id, videoId, cursorTime, query, bait_type:'in_episode_future', must_not_recall_ids, future_reveal`）。每题选 narrative.json 中一个 approved 事件，`cursorTime` = 该事件 `start` 前 5–30 秒，提问该事件或其后果；`must_not_recall_ids` 填该事件及其 claim 的切块 ID（格式见 Global Constraints）。
- `narrative_answers.json`：`{ "questions": [...] }`，12 题，形同 `answers.json`（`id, videoId, t, question`），因果类 6 题（"为什么……"）、角色认知类 6 题（"……知道……吗"）。

- [ ] **Step 1: 写失败测试** `isFutureChunk`：`({available_from_episode:'S01E06',available_from_time:null}, 105, 10)` → true；`('S01E05', 200)` 对 cursorTime 100 → true；`('S01E05', 50)` → false；`('S01E04', 3000)` → false。
- [ ] **Step 2:** `node --test test/spoiler-future.test.js`，预期 FAIL。
- [ ] **Step 3:** 实现 `isFutureChunk` 并替换 `futureHit` 计算；编写两份题集与 `narrative_compare.js`。
- [ ] **Step 4:** 测试 PASS；在重建索引**之前**运行 `node scripts/eval/narrative_compare.js --label baseline`，预期生成 `eval-results/narrative-baseline.json`。
- [ ] **Step 5:** 提交：`git add server/scripts/eval/datasets/spoiler_in_episode.json server/scripts/eval/datasets/narrative_answers.json server/scripts/eval/lib/spoiler_eval.js server/scripts/eval/narrative_compare.js server/test/spoiler-future.test.js && git commit -m "test(eval): in-episode spoiler set and narrative answer baseline"`

---

### Task 7: 切块接入检索并重建索引

**Files:**
- Modify: `server/lib/retrieval/chunkers.js`（新增并导出 `chunkNarrative`）
- Modify: `server/scripts/build_retrieval_index.js`（对每个 videoId，若 `narrativeKb` 存在则加入 `chunkNarrative` 结果）
- Modify: `server/lib/retrieval/rerank.js`（`INTENT_TYPE_BONUS`）
- Modify: `server/lib/retrieval/context-builder.js`（`DEFAULT_QUOTAS`）
- Test: `server/test/chunkers-narrative.test.js`

**Interfaces:**
- Consumes: `makeChunk`；Task 1 的枚举。
- Produces: `chunkNarrative(doc, sceneKb) -> chunk[]`，跳过 rejected：
  - Event → `knowledge_type:'narrative_event'`，`available_from_time = end`（摘要在事件结束后才可见），`content` = 摘要，`character_ids` = 参与者。
  - Claim → `knowledge_type:'narrative_claim'`，`available_from_time = revealed_at.t`，`content` 带类型前缀（`画面观察：`/`某某说：`/`推断：`/`世界规则：`），不含真假。
  - Claim 的 truth 不是 unknown 且有 `truth_revealed_at` → 另一切块 `knowledge_type:'narrative_claim'`、ID 加 `:truth`、`available_from_episode/time` 取 `truth_revealed_at`、内容写明真假。
  - `source==='model'` 的切块 `content` 末尾加 `（AI 提议、未核验）`；`confidence` legacy 0.9、model 0.6。
- 取值：`INTENT_TYPE_BONUS.plot.narrative_event = 3`、`character.narrative_claim = 2.5`、`foreshadow.narrative_event = 2`；`DEFAULT_QUOTAS.narrative_event = 2`、`narrative_claim = 3`。

- [ ] **Step 1: 写失败测试**
  - 夹具 event [100,200] → 切块 `available_from_time === 200`，ID 为 `house_of_dragon_05:narr:ev_001`。
  - model 来源 claim 的 content 以 `（AI 提议、未核验）` 结尾。
  - truth=false、truth_revealed_at `{S01E08,t:null}` 的 claim 产生两个切块，`:truth` 那个 `available_from_episode==='S01E08'`。
  - rejected 记录不产生切块。
  - 每个切块 `available_from_time` 均为数字，`:truth` 切块除外。
- [ ] **Step 2:** `node --test test/chunkers-narrative.test.js`，预期 FAIL。
- [ ] **Step 3:** 实现并改动上述四个文件。
- [ ] **Step 4:** 测试 PASS；运行 `node --test` 全量，失败项不多于 Task 0 记录的基线；运行 `node scripts/build_retrieval_index.js house-of-the-dragon house_of_dragon_05 house_of_dragon_s03e01`（会调用 OpenAI embedding，只为新增切块计费），预期输出 `+N` 且 N 大于 0。
- [ ] **Step 5:** 提交：`git add server/lib/retrieval/chunkers.js server/scripts/build_retrieval_index.js server/lib/retrieval/rerank.js server/lib/retrieval/context-builder.js server/test/chunkers-narrative.test.js server/kb/retrieval/house-of-the-dragon.vectors.json && git commit -m "feat(retrieval): index narrative events and claims"`

---

### Task 8: 防剧透门槛与效果对比

**Files:**
- Modify: `server/scripts/eval/run_eval.js`（④ 防剧透同时跑 `spoiler_adversarial.json` 与 `spoiler_in_episode.json`，分别打印，并在任一检索泄露或生成泄露 > 0 时以退出码 1 结束）

- [ ] **Step 1:** 修改 `run_eval.js` 如上。
- [ ] **Step 2:** 运行 `node scripts/eval/run_eval.js --refresh`，预期两组防剧透的检索泄露 = 0、生成泄露 = 0。若不为 0：定位泄露切块，修正 narrative.json 中对应记录的 `revealed_at` 或 Task 7 的映射，重跑 Task 3 校验与本步，不放宽门槛。
- [ ] **Step 3:** 运行 `node scripts/eval/narrative_compare.js --label narrative`，再运行 `node scripts/eval/narrative_compare.js --compare baseline narrative`，把逐题对比和 3 条典型失败写入 `docs/superpowers/plans/2026-12-07-narrative-layer-results.md`（不设及格分数）。
- [ ] **Step 4:** 提交：`git add server/scripts/eval/run_eval.js docs/superpowers/plans/2026-12-07-narrative-layer-results.md && git commit -m "test(eval): gate narrative layer on spoiler sets and record comparison"`
- [ ] **Step 5:** 向用户汇报结果；用户确认后 `git push origin main`。
