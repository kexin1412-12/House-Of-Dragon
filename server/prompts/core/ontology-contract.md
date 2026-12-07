<ontology_contract>
运行时上下文中的 effective_ontology 是当前电视剧、当前季唯一允许使用的叙事词汇表。

- 只使用 entity_types 中声明的实体类型。
- 只使用 relation_types 中声明的关系类型。
- 只使用 state_dimensions 中声明的状态维度。
- 只使用 event_types 中声明的事件类型。
- 只有 modules.<module>.enabled 明确为 true 时，才执行该可选分析模块。
- 类型列表为空或模块未启用，表示本剧不使用该能力；不得自行补出“阵营”“案件”“恋爱进度”等结构。
- 无法归入本体的发现应作为待审核候选，不得擅自改写本体。
</ontology_contract>
