# 2026-12-15 可编辑编排引擎本地变更说明

- 上下文只保留统一标准包络：`[wf:<workflow_id>:<step_key>]` + `inputs[{key,title,format,data}]` + 自动附带全部有效上游 artifacts、人工决定、本步补充；不再解析模板 `params`，旧模板带 `params` 会报错。
- 检查点 v2 增加不可变 `plan` 摘要、修订号/锁、请求幂等记录/租约、选做 `pendingSelection` 与限额计数；恢复时校验计划摘要，不再支持已执行步骤中途插入。
- 选做步骤使用 `pauseKind=selection` 暂停（无人工 ask 卡），由 `acp_workflow_resume(action=select, decisionId, selectedMemberIds, reason, requestId)` 决策；必做与选中选做同快照并行；全可选空选记录 skipped。
- 调用工具支持独立 `call_id`、最多 3 次调用及 blocked/needs_input/failed 事实事件；历史失效产物/决策保留并标记 `valid:false`。
- `acp_workflow` 支持 `version` + `manifestHash`，从 `.agents/orchestrate-versions/vN` 读取并校验版本模板。
- 版本升级至 1.9.3；目标测试见 `tests/workflow-hardening.spec.ts`、`tests/workflow-selection.spec.ts`、`tests/workflow-ledger.spec.ts` 等。

未验证：真实 DSH 宿主进程加载、真实模型执行与外部工具授权查询。

## 2026-12-15 156 联调修复

- 修复混合必做+可选节点未选可选时误跳过必做成员的问题：`noneSelected` 改为仅当所有成员都既非必做又未被选中时才跳过；`workflow-selection.spec.ts` 新增“必做-only 选择仍执行必做成员”用例（5 tests 通过）。
- 156 宿主 `acp-resume-lib` 已同步修复后的 `lib/` 并验证真实流程：选择 `m_intel + m_exposure_optional` 后两个成员并行执行成功。
