# 2026-12-25 dsh.plan/v1 模式退役与研判元数据透传

## 新计划准入

- 新计划不允许 `team_of_reviewers`、`council_of_models`、`best_of_n`、`builder_verifier` 四种已退役模式；`compilePlan` 默认按新计划校验并拒绝，`discover` 的 `patterns` 只返回 `combined_pipeline`、`parallel_channels`、`verbatim_relay`。
- `planning_slot.allowed_patterns` 在新计划中只允许 `member`、`parallel_channels`；子图编译器同样只接受槽位白名单内的保留模式。
- 与 AD 的 `ValidatePlan` / `ValidateNewPlan` 分流一致：`plan-schema.ts` 仍与 AD 历史 `plan.schema.json` 逐字节一致，用于读取旧快照；新准入在编译器内完成。

## 旧冻结计划回放

- `planRequest({ action: "start" })` 对 AD 冻结的快照使用 `compilePlan(..., { legacy: true })`：旧阶段模式按原语义编译，旧槽位的 `allowed_patterns` 白名单仍可在子图编译时生效。
- `preview` / `register` 等新计划入口保持默认严格校验，不接受旧模式。

## 研判元数据透传

- AD 冻结的 `grant.meta.expert_review_by_job` 形如 `{ [job_id]: { version: 1, mode: "off" | "auto" | "required", perspectives: [...], max_tasks, max_parallel, max_requests, timeout_ms } }`。
- 编译时按阶段选定的 `job_id`（缺省时使用授权默认 `job_id`）取出对应条目，校验结构与正整数上限后写入成员 `meta.expert_review`；其他授权元数据原样保留，整个 `expert_review_by_job` 映射不再进入任何成员 meta，避免跨岗位串用。
- 元数据只来自授权快照；计划输入/模型输入不能设置 `expert_review`。旧授权没有该字段时不生成 `expert_review`，行为不变。

## 测试

- `npx vitest run tests/plan-contract.spec.ts tests/plan-golden.spec.ts tests/async-plan.spec.ts`：36 passed（新准入、旧快照回放、槽位白名单、元数据按岗位选择/剔除/非法失败、模型无法注入）。
- `npm run typecheck`：通过。
