# 2026-12-26 审批 gate 通用产物透传

## 背景

`confirm_delivery` 人工审批通过后，真实 AD `execute_delivery` 成功回执此前只留在 AutoLoop 回合事件中；Temporal 恢复人工 gate 时只写入 `approved/card_id/gate_id/digest`，下游 `closure` 拿不到真实回执。

## 通用层约定

- `dsh-acp-resume` 保持 100% 业务无关：不解析 `execute_delivery`、`plan_id`、`outcome/state` 等业务字段。
- `acp_plan` 的 `resume` 动作读取本次刚从 AD 获取的受信任上下文 `decision.artifacts`（沿用 AD 已签发的当前 gate 与 proof），把数组原样放入 Temporal `control` Signal 的 `artifacts` 字段；模型入参中的 `artifacts` 一律忽略。
- 既有控制凭据继续自动注入/校验：`card_id`、`answer`、`proof` 取自本次 gate；省略 `gateId` / `expectedGeneration` / `decisionId` 时按当前等待点与代次生成；显式过期值仍以 `invalid decision or stale gate` 拒绝。
- `status` 动作的安全投影同时隐藏 `proof` 与 `artifacts`，避免模型转述或改写可信事实。
- `decision.artifacts` 不是数组或含非对象元素时 fail closed（`invalid gate artifacts`），不发送 Signal。

## AD 需要提供的字段

`GET /execution/runs/:run_id/context` 在 `CanSignResume` 通过、签发 proof 的同一 gate 上附带 `decision.artifacts`。每个元素至少包含通用元数据 `artifact_key`、`type` 以及绑定本轮审批的 `gate_id`、`generation`、`digest`、`card_id`；业务回执内容或受信任引用可放在 `content` / `ref` 中，由 worker 校验绑定后透传到下游 gate 输出。

## 测试

- `npx vitest run tests/async-plan.spec.ts tests/temporal-bridge.spec.ts`：覆盖 human resume 自动注入 gate artifacts、忽略模型伪造的 proof/card/answer/artifacts、非法 artifacts 拒绝、`status` 隐藏 `artifacts`，以及既有自动绑定与过期拒绝回归。
