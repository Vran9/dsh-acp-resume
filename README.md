# dsh-acp-resume

**DeepSeek Harness（DSH）持久 ACP 会话池与多智能体编排插件**（当前版本 `1.10.0`）。

本插件在完整保留官方一次性（one-shot）ACP 委派基线的同时，将外部 ACP 智能体接入能力升级为**可续聊持久会话池 + 声明式多角色工作流引擎 + 人工确认门控（Checkpoint 挂起/恢复）+ 生命周期事件总线（Webhook / Remote 流）**，作为 **AutoLoop → DSH → 多智能体编排** 体系中的核心执行与编排中枢。

---

## 一、项目现状总览

当前版本已打通「事件调度中台（`agent-autoloop`）→ DSH 执行宿主 → `dsh-acp-resume` 编排与会话池 → 独立 ACP 子智能体 → 响应中心（`ad-dispatch`）」完整闭环，核心能力现状如下：

| 能力域 | 当前状态 | 说明 |
| --- | --- | --- |
| 持久 ACP 会话池（Resume） | **已落地** | 进程保活、按 `ownerSessionId` 隔离、空闲释放、断连自动 `session/load` 重连与连续失败降级；支持 `steer` 插话与 `stop` 在途停止 |
| 多协议与自定义后端接入 | **已落地** | 支持标准 ACP JSON-RPC 2.0（`kiro-cli`、`agy`、自定义包装脚本）与 Codex `app-server` 私有协议；支持通过 `acp-ws-proxy` 零改造接入远程 Docker/K8s ACP 容器 |
| 声明式角色与工作流编排 | **已落地** | 读取工作区 `.agents/acp-team.yml` 与 `.agents/acp-teams/*.yml` 多团队蓝图；支持 `parallel` 并行、`merge`（`role` / `return_to_model`）、`onError`（`continue` / `fail_fast`）与 `meta` 透传 |
| 人工确认门控（Suspend / Resume） | **已落地** | 支持步骤级 `step.ask`（`never` / `auto` / `required` 及完整 `AskConfig` 与 `{param}` 占位符）；Checkpoint 原子落盘、`acp_workflow_resume`（支持 `approve` / `reject` / `rerun` 与 `cardId` 透传）、完结回传 `params` 与 `answers` |
| 事件总线、Webhook 与全量输出 | **已落地** | 进程内 1000 条环形 `AcpEventBus`（13 种标准事件含 30s 心跳）、异步队列 `EventSinkDispatcher`（过滤/重试/环境变量 Header 展开/`includeOutput`/`includeTraceBlocks`/`outputRef`）、`OutputStore` 未截断落盘 |
| ACP Dispatcher 与侧栏面板 | **已落地** | 纯派工预设（6 项工具开关 + 自定义规则 + 启动回落一键切回）；右侧栏支持多团队切换、工作流 `suspended` 等待确认态、在途 `TurnBlocks` 实时流、Webhook 诊断与单会话模型/强度热设置 |

---

## 二、整体架构（AutoLoop → DSH → 编排）

![AutoLoop 到 DSH 与 dsh-acp-resume 多智能体编排整体架构](docs/architecture.svg)

### 1. 分层职责边界

1. **业务与事件中台层（`ad-dispatch` + `agent-autoloop`）**
   - `ad-dispatch`（响应中心）负责业务事件触发、工作流状态持久化、接收本插件推送的 Webhook 生命周期事件（`POST /api/v1/ad-dispatch/acp/events`），并可通过 DSH Remote Mux 直读子智能体轨迹与实时流。
   - `agent-autoloop` 内核坚持「只收、只分、只派、只记」，一轮不阻塞等人；其接单插件（如 `aidk-orchestration`）通过 `dsh-host` 客户端经 `/api/remote.mux` 驱动 DSH 会话，并负责将本插件返回的 `suspended` 门控转换为人工确认卡片（携带 `runId` / `gateId` / `cardId`），待人工拍板后发起下一轮恢复。
2. **执行宿主层（DeepSeek Harness / DSH Host）**
   - 承载主智能体会话（`standard`、`workflow`、`ACP Dispatcher` 等预设）、工具运行时（`ctx.tools`）、后台任务队列（`ctx.jobs`）、多路复用网关（`/api/remote.mux`）与右侧栏可观测面板。
3. **编排与会话插件层（`dsh-acp-resume`，本仓库核心）**
   - **纯机制、不耦合具体业务**：工作流与事件的业务字段通过 `meta` 原样透传，插件不解读具体业务语义。
   - 向上暴露 12 个模型工具与 `acpResume/*` Remote RPC/Stream；向下管理多角色花名册、持久会话池、声明式工作流引擎、Checkpoint 持久化、全量输出存储和异步 Webhook 下发。
4. **ACP 子智能体执行层（本地 stdio / 远程容器 WS-stdio）**
   - **本地子进程（stdio）**：直接 `spawn` 本地 CLI（`kiro-cli acp`、`agy acp`、`codex`）或自定义启动脚本（如 `/opt/acp-agents/run-agent.sh <role>`）。
   - **远程容器网格（WS-stdio 透明桥接）**：DSH 侧无需改动本插件，仅将后端 `command` 指向轻量桥接代理（如 `acp-ws-proxy.mjs ws://<agent-svc>:9000/acp/<role>`），即可将每个角色或角色组独立部署到不同 Docker/K8s 容器中，完整复用会话保活、`session/load` 恢复与并发隔离语义。

### 2. 人工确认门控与事件回流时序

```mermaid
sequenceDiagram
    participant Biz as ad-dispatch (响应中心)
    participant AL as agent-autoloop (事件中台)
    participant DSH as DSH Host (主智能体)
    participant Plug as dsh-acp-resume (编排插件)
    participant Agt as ACP 子智能体 (stdio / WS)
    participant User as 人工确认通道

    Biz->>AL: 1. 投递业务事件 (POST /v1/events)
    AL->>DSH: 2. 经 /api/remote.mux 派发轮次
    DSH->>Plug: 3. 调用 acp_workflow(template, params, meta)
    Plug-->>Biz: 异步 Webhook: workflow.started / step.started
    Plug->>Agt: 4. 并行/串行派发角色任务 (自动建连或 session/load 复用)
    Agt-->>Plug: 流式 TurnEvents + 最终输出 (每 30s 发 turn.heartbeat)
    Plug-->>Biz: 异步 Webhook: workflow.member.finished (全量输出或 outputRef)

    alt 命中声明式门控 step.ask (auto / required)
        Plug->>Plug: 5. 原子落盘 checkpoints/<runId>.json
        Plug-->>Biz: 异步 Webhook: workflow.suspended
        Plug-->>DSH: 返回 status=suspended + pendingAsk (runId / gateId)
        DSH-->>AL: 轮次结束（不阻塞等待）
        AL->>User: 6. 发送确认卡片 (含 runId / gateId / cardId)
        User->>AL: 7. 人工拍板 (approve / reject / rerun)
        AL->>DSH: 8. 触发新一轮唤醒主智能体
        DSH->>Plug: 9. 调用 acp_workflow_resume(runId, gateId, action, choice, text, cardId)
        Plug-->>Biz: 异步 Webhook: workflow.resumed
        Plug->>Agt: 10. 携带 {stepId_answer} 继续后续步骤或重跑
    end

    Plug-->>Biz: 11. 异步 Webhook: workflow.finished
    Plug-->>DSH: 返回最终 JSON (含 steps / params / answers)
```

---

## 三、支持的核心能力

### 1. 持久 ACP 会话池与断点续聊（Resume）

- **进程保活与跨进程续聊**：保留同一个子代理会话，持久会话池复用子进程并将远端 `sessionId`、工作目录与命令指纹原子落盘到注册表（默认 `$DSH_HOME/storages/acp-resume/registry.json`）。进程退出或空闲释放（默认 10 分钟）后，下次发送自动经 `session/load` 重连恢复上下文。
- **可控降级与隔离**：远端会话明确丢失、后端未声明 `loadSession`，或同一池实例下连续 3 轮失败后再次发送时，自动新开会话并提示补充上下文；与 DSH 官方 `acp` provider 完全隔离（本包注册名为 `acp-resume`）。
- **单飞互斥与在途控制**：同一会话一次仅执行一轮，忙时拒绝并发发送；支持 `acp_chat_steer` 在途插话（kiro 走 `_session/steer`，`agy >= 1.5.0` 走 `prompt-handoff` 代次接力）、`acp_chat_stop` 立即中止当前轮并释放进程（保留记录以便续聊），以及面板内一步删除本地+远端会话（后端声明 `session/delete` 时可用）。
- **后台任务协同**：宿主启用 `dsh-jobs-local` 与 `dsh-tool-jobs` 时，派发与工作流立即返回 `jobId`，通过 `job-wait-gate` 防止阻塞式 `job_output wait:true`，配合 `wait_agent` 或完成通知取回结果。

### 2. 多后端接入与容器化扩展

- **内置 CLI 自动发现与验证**：默认开启 `discoverBackends`，按[后端兼容表](docs/backend-compatibility.md)检查版本与就绪态，支持：
  - **kiro-cli**（默认）：支持跨进程恢复、插话、`modelSelect: session` + `effort`（`low`/`medium`/`high`/`xhigh`/`max`）。
  - **Antigravity（`agy`）**：通过 `agy acp` 接入，支持会话恢复、按会话选模型与 `thought_level` 强度。
  - **Codex**：通过私有 `codex app-server` 协议支持会话恢复、插话、逐项审批（`sandbox` / `approvalPolicy`）与额度查询。
- **任意自定义 ACP 后端**：通过 `backends.<name>` 声明任意本地可执行程序或包装脚本（关闭 `--agent-engine` 旗标可设 `agentEngine: none`）。
- **远程容器化部署（WS-stdio）**：通过轻量 stdio ⇄ WebSocket 代理脚本，将不同专业子智能体拆分到独立 Docker/K8s 容器运行，支持按角色或分组水平扩展与权限隔离，本插件零代码改动。

### 3. 声明式多智能体编排（Roles & Workflow）

- **工作区蓝图与多团队**：自动发现工作区 `.agents/acp-team.yml` 及 `.agents/acp-teams/<team>.yml`（向上至多 3 层，单文件损坏不影响其他团队）。
- **会话级花名册（Roster）**：同一工作区模板与角色蓝图跨会话共享，花名册按 `ownerSessionId` 隔离；角色首次派工时自动按蓝图建连并发送 `seeding` 交代职责与队友分工，后续可直接用 `acp_chat_send(role=...)` 追问续聊。
- **灵活的流程控制**：
  - `parallel`：多角色并发执行，默认部分容错（`onError: continue`），也可声明 `onError: fail_fast` 遇错即停。
  - `merge`：支持 `mode: role`（交由指定角色汇总上游结果）与 `mode: return_to_model`（将收集结果交回主模型决策）。
  - 整次运行的 `cwd`：调用 `acp_workflow` 时可传入绝对路径，作为本次运行所有角色（含合并角色）的派工目录；角色已绑定其他目录时按成员失败。
  - 同角色并行多实例：`send` / `steer` / `stop` / `close` 支持可选 `instance` 参数，同名角色可在不同目录并行多个实例（花名册键为 `(owner, team, role, instance)`）。
  - 占位符与透传：提示词支持 `{param}`、`{stepId}` 与 `{stepId_answer}`；模板、步骤、成员及调用入参均支持自由 JSON `meta` 字段透传至事件和 Checkpoint。

### 4. 人工确认门控与跨轮挂起恢复（Ask Gate & Checkpoint）

- **步骤级声明式门控（`step.ask`）**：
  - `never`（默认）：不挂起。
  - `auto`：步骤输出包含合法 `ask` 结构时自动挂起。
  - `required`：步骤结束后强制挂起，可使用输出中的 `ask` 或模板声明的兜底配置。
  - 完整对象形式 `AskConfig`：支持 `policy`、`title`、`text`、`options`、`recommend`、`allowFreeText`、`about`、`key`、`summarize`，其中文本类字段均支持 `{param}` / `{stepId}` 占位符渲染。
  - 条件与契约：`when` 引用前序步骤的 JSON 路径（如 `{ step: rule_gen, path: result, nonEmpty: true }`），条件不满足时直接跳过门控，适合“没有产物就不问下发”的场景；`expect` 声明 `auto` 步骤的输出契约（`json` / `path` / `nonEmpty`），输出不满足时提示补充信息；`resume: step` 让回答后重跑当前步骤（配合 `{stepId_answer}` 使用），而不是跳到下一步。
  - `summarize: <role>`：门控需要挂起、但步骤输出里没有合法 `ask` 时，把步骤输出交给该角色，由模型重新写一张确认卡，只返回 `{"ask":{"title","text"}}`；引擎只传递模型写的字段，不再用字符串规则拼正文。未配置时使用专家输出里的 `summary` 字段，仍为空则只显示一句简短兜底。
- **Checkpoint 持久化与跨轮恢复**：
  - 挂起时将已完成步骤、下一步索引、`pendingAsk`、已收集 `answers`、`params` 与 `meta` 原子写入 `workflows/checkpoints/<runId>.json`，释放当前轮次不占主线程。
  - 支持通过模型工具 `acp_workflow_resume` 或面板 Remote 方法 `acpResume/resumeWorkflow` 恢复，支持三种动作：`approve`（继续后续步骤）、`reject`（中止并结算 `aborted`）、`rerun`（携带反馈重跑当前步）。
  - 支持 `cardId` 透传并记录到 `<stepId>_card_id`，恢复结束（`completed` / `aborted`）时同步返回原始 `params` 与所有已收集 `answers`，方便上游业务闭环核对。

### 5. 标准生命周期事件总线、Webhook 与全量输出存储

- **进程内标准事件总线（`AcpEventBus`）**：保留最近 1000 条事件的环形缓冲，支持按 `ownerSessionId` / `runId` / 事件通配符（如 `workflow.*`）过滤与 `watchEvents` 实时流订阅（先回放快照再持续推送）。单次会话与工作流成员共享统一事件信封（含单调递增 `seq`、幂等 `eventId` 与 `meta`）。
- **标准事件类型（13 种）**：
  - 工作流级：`workflow.started`、`workflow.step.started`、`workflow.member.started`、`workflow.member.finished`、`workflow.step.finished`、`workflow.suspended`、`workflow.resumed`、`workflow.finished`
  - 轮次级：`turn.started`、`turn.heartbeat`（默认每 30 秒，可通过 `heartbeatIntervalMs` 配置）、`turn.activity`、`turn.finished`
  - 探活测试：`sink.test`
- **异步 Webhook 下发（`EventSinkDispatcher`）**：
  - 每个 Sink 独立队列、非阻塞尽力投递、可配超时与指数/线性退避重试（4xx 非 429 快速失败），异常绝不拖垮工作流。
  - 请求头支持 `${ENV_NAME}` 环境变量展开；支持 `includeOutput: false` 替换为轻量 `outputRef: { runId, stepId, role }`，以及 `includeTraceBlocks` 控制是否携带结构化轨迹块。
  - 保留最近 200 条投递记录，支持经 `acpResume/testSink` 测试连通性与 `acpResume/retryDelivery` 手动重发。
- **全量未截断输出存储（`OutputStore`）**：按 `workflows/outputs/<runId>/<stepId>__<role>.json` 原子保存成员完整输出、结构化 `blocks`、`usage`、`plan` 与耗时（默认保留最近 100 个运行目录，可通过 `retainWorkflowOutputs` 配置），供面板与 Webhook 消费者按 `outputRef` 回查。

### 6. ACP Dispatcher 预设与 DSH 侧栏可观测面板

- **ACP Dispatcher 纯派工模式**：主 Agent 默认聚焦拆解任务与派工（无本地 bash/写文件工具），通过 `acp-dispatcher-settings` 提供 `readOnlyFs` / `web` / `present` / `todo` / `askUser` / `compaction` 六项开关及 `extraRules` / `overrideRules` 规则定制，支持启动窗口期预设回落检出与一键切回。
- **右侧栏可观测面板**：
  - 区块按注意力排序：顶栏告警与设置 → 团队派工（多团队切换）→ 工作流（展示 `running` / `suspended` 待确认标题 / 历史结果与耗时）→ 活跃会话 → 后端状态与 Codex 额度 → 已释放历史。
  - 详情页支持在途结构化时间线（`TurnBlocks`：文本、思考块耗时、工具调用、Diff、终端输出、Plan 面板、Context Usage 条与压缩分割线），支持实时流式跟进与单会话模型/强度热设置。

---

## 快速上手

在带有工作目录的 DSH 会话里，依次发两条消息（等第一轮结束后再发第二条）：

1. “请用 ACP 子代理阅读当前项目的 README，指出新用户最容易卡住的一步。”
2. “请让刚才那个子代理针对这一步写一段更清楚的说明。”

第一条消息通过 `acp_chat_start` 建会话并派发任务，第二条复用同一 `chatId` 续聊。主对话里会出现单行派工卡，点击卡片上的 **查看 ↗** 即可在右侧栏直接打开该子代理详情。

### 在界面里跟进与管理任务

- **右侧栏直接开直聊（D89/D93/D94）**：右侧栏 `+` 引导页与「ACP 会话」面板顶栏的「对话+加号」按钮可绕过主模型直接开一个可续聊的 ACP 会话，按需从下拉菜单选后端或团队空闲角色；直聊默认不通知主会话，重启后标记仍在注册表里；主模型派出的既有会话在侧栏发消息也默认静默，输入框底部提供可选的「完成后同步给主会话」开关。
- **主对话派工卡**：模型派给角色、会话或工作流时，主对话显示单行静态卡片（动词 · 对象名 · 任务首行）与 **查看 ↗** 按钮，直达右侧栏详情或会话列表；会话记录被删除后按钮自动置灰。
- **右侧栏「ACP 会话」列表**：
  - **正在进行置顶**：无论属于团队角色还是独立会话，所有运行中及 24 小时内报错待处理的会话与在途工作流一律置顶，不被历史记录挤出首屏。
  - **团队派工与多团队切换**：展示当前主会话花名册中的活跃角色与空闲角色；配置多个团队文件时，区块标题右侧提供团队切换器（重启后自动回到上次使用的团队）。
  - **后端状态与 Codex 额度**：常驻单行折叠，展开可看各后端版本、就绪状态、实际报告的模型/思考强度（与配置不符时并列标出）及 Codex 剩余额度窗口；点同一行的 **重新检测后端** 可不重启刷新状态。
  - **已释放与近期工作流**：已释放的自由会话与已释放团队角色（保留角色标签）统一折叠在底部 **已释放 (N)**；已结束工作流折叠为 **近期工作流 (N)**。列表区状态点静态展示，避免多任务动画占 CPU。
  - **Dispatcher 回落提示**：若升级后原 ACP Dispatcher 会话在启动窗口期被宿主回落为标准模式，侧栏顶部会提示并提供一键切回按钮。
- **右侧栏会话详情页**：
  - **打开即看实时流**：点进运行中会话直接展示实时输出，无需再点展开；切走页签、隐藏侧栏或离开视口自动断流。
  - **编辑器级时间线**：在途思考默认收成单行动态摘要，点开进入有界滚窗跟底流逝；连续 ≥2 步思考/工具自动收成二级过程组（在途显示当前动作，结束后按类别聚合）；工具卡展开为独立滚动的 `IN / OUT` 双格（失败时报错置顶）与官方 diff / 终端 / 图片查看器；顶部任务书指令块点「查看指令」一次展开全文（超长走有界滚窗，无二次折叠）；计划默认收成单行进度摘要，底部附上下文窗口用量条。
  - **轮结束与长轮预算**：轮结束后焦点轮原地定格，过程自动折为正文上方一行「✦ 已调用工具」/「已思考」（中间阶段回复与最终答复保持外显，手动展开过的工具不强行收起）；历史轮收拢在顶部「更早的 N 条记录」。超长单轮超出内存（2M 字符）或落盘（128 KiB）预算时，优先保留全部工具头与输入、省略最旧调用的输出，并在轮次开头明确给出计数说明。
  - **顶栏操作与单会话设置**：运行中可在顶栏两步确认 **停止本轮**（保留记录，下次发送自动重连）；顶栏下方提供 **仅此会话设置**，可为 Kiro / agy 会话（含已释放会话，记为本次进程重连覆盖）单独切换模型与思考强度；`⋯` 菜单支持释放进程、删除本地记录，以及在后端支持 `session/delete`（如 `kiro-cli >=3.8.0`）时执行 **删除(含远端会话)**。
  - **失败分类标注**：额度耗尽或后端上游轮前不可用时，详情与卡片以橙色标注并提示可安全重发或切换后端。
- **左侧栏「ACP」全宽只读监控台**：
  - 点击左侧栏 **ACP** 图标在主区全宽总览所有 DSH 会话的 ACP 任务，左列按**所属主会话**自动分组（显示主会话标题、进行中/出错/空闲计数及一键 **↗** 跳回所属对话），已释放记录统一收在底部折叠组。
  - 右栏复用完整只读详情页（含实时流、结构化过程与历史），不含释放/删除/切换模型等写操作，离开监控台立即断流。
- **插件设置入口**：所有插件配置统一在 **左侧栏 → 插件 → 已安装插件 → `dsh-acp-resume`**（拆为「ACP 会话配置」与「Dispatcher 预设与提示词」两段默认收起），可从右侧栏「后端状态」底行 **前往插件设置 ↗** 或监控台顶栏 **插件设置 ↗** 一步直达。支持热改的字段即改即生效、无需重启；首次写回会提示 DSH 配置编辑器将重建该行 `config`（可能去掉行内注释）。

## 四、安装与配置

### 安装

需要 DSH `>=0.2.2-rc.3`（推荐 `~0.2.2-rc.5`）、Node.js 24+，以及至少一个可用的 ACP 后端。

```sh
# 方式 1：从 npm 安装到指定 DSH profile
dsh plugin --profile <name> add dsh-acp-resume

# 方式 2：离线环境从预构建的 .tgz 包安装
npm install -g --prefix /opt/dsh ./dsh-acp-resume-1.10.0.tgz
# 或安装到 profile
dsh plugin --profile <name> add ./dsh-acp-resume-1.10.0.tgz
```

> ⚠️ **不要直接从 Git 地址安装源码仓库。** 仓库不含预编译 `lib/` 产物，离线部署请使用 `pnpm build && npm pack` 生成的 `.tgz` 包。

插件随包提供 **ACP Resume Docs** 使用文档（`acp-resume-docs` skill），标准模式或开启 `readOnlyFs: true` 的 Dispatcher 可直接加载查阅。[市场详情与安装步骤](docs/detail.zh.md#安装)

---

<a id="后端支持等级"></a>

### 典型配置 A：对接 AutoLoop + 响应中心（自定义 ACP 后端 + 事件 Webhook）

在 DSH profile 的 `cordis.patch.yml`（或部署 `patch.yml`）中声明 `dsh-acp-resume`，即可同时托管多个自定义 ACP 角色并向响应中心推送生命周期事件：

```yaml
- insert:
    - id: acp-resume
      name: dsh-acp-resume
      config:
        providerName: acp-resume
        command: /opt/acp-agents/run-agent.sh
        args: [intel-analyst]
        agentEngine: none
        permission: reject
        enableChatTools: true
        roles: true
        workflow: true
        discoverBackends: false
        allowUnverifiedBackends: true
        idleTimeoutMs: 600000
        heartbeatIntervalMs: 30000
        retainWorkflowOutputs: 100
        registryPath: /data/dsh/acp-resume/chats.json
        eventSinks:
          - id: ad-dispatch
            name: 响应中心
            url: http://ad-dispatch.work.svc.cluster.local:80/api/v1/ad-dispatch/acp/events
            events: ["workflow.*"]
            headers:
              Authorization: "Bearer ${AD_DISPATCH_EVENT_TOKEN}"
            includeOutput: true
            includeTraceBlocks: true
            timeoutMs: 8000
            retry:
              maxAttempts: 3
              backoffMs: 1000
        backends:
          intel-analyst:
            command: /opt/acp-agents/run-agent.sh
            args: [intel-analyst]
            agentEngine: none
            permission: reject
            description: 情报研判专家
          p2r:
            # 若拆分至独立 Docker/K8s 容器，仅需将 command/args 替换为 WS-stdio 代理即可：
            # command: node
            # args: ["/opt/acp-proxy/acp-ws-proxy.mjs", "ws://acp-p2r.work.svc.cluster.local:9000/acp/p2r"]
            command: /opt/acp-agents/run-agent.sh
            args: [p2r]
            agentEngine: none
            permission: reject
            description: 规则生成专家
```

### 典型配置 B：工作区 `.agents/acp-team.yml`（含并行、汇总与声明式人工门控）

```yaml
roles:
  - name: intel-analyst
    backend: intel-analyst
    cwd: .
    summary: 情报研判专家
    seeding: 专注漏洞情报研判，严格按结构化契约输出。
  - name: exposure-hunter
    backend: exposure-hunter
    cwd: .
    summary: 暴露面排查专家
    seeding: 专注资产与入口暴露面分析。
  - name: p2r
    backend: p2r
    cwd: .
    summary: 规则生成专家

templates:
  - name: vuln_s1_gather
    description: 情报研判与暴露面排查并行，完成后交回主模型
    params: [workflow_id, incident]
    steps:
      - id: gather
        parallel:
          - role: intel-analyst
            meta: { step_key: "intel.risk" }
            prompt: "[wf:{workflow_id}:intel.risk]\n{incident}"
          - role: exposure-hunter
            meta: { step_key: "asset.expose" }
            prompt: "[wf:{workflow_id}:asset.expose]\n{incident}"
      - id: out
        merge: { mode: return_to_model }

  - name: vuln_s4_deliver
    description: 策略下发人工确认门控，强制挂起并由外部确认卡唤醒恢复
    params: [workflow_id, plan_id, ask_title, ask_text, ask_about]
    steps:
      - id: confirm_delivery
        title: 策略下发确认
        meta: { step_key: "defense.verify" }
        merge: { mode: return_to_model }
        ask:
          policy: required
          title: "{ask_title}"
          text: "{ask_text}"
          options: ["确认下发", "取消"]
          recommend: 0
          about: "{ask_about}"
          key: "delivery:{plan_id}"
          allowFreeText: false
```

更多模板示例见 [docs/acp-team.example.yml](docs/acp-team.example.yml)。

### 典型配置 C：通用 CLI 后端（kiro-cli / agy / Codex）

| 后端 | 支持能力 |
| --- | --- |
| **kiro-cli**（默认） | 自带配置使用 `kiro-cli acp` 和 v3 引擎，支持跨进程 `session/load`、中途插话（`_session/steer`）、远端删除（`>=3.8.0`）；设 `modelSelect: session` 可按会话选模型与 `effort`（`low`、`medium`、`high`、`xhigh`、`max`）。 |
| **Antigravity**（`agy`） | 自动通过 `agy acp` 接入，支持跨进程 `session/load`、中途插话（`>=1.5.0` 代次接力）和按会话选模型与思考强度 `thought_level`（`low`、`medium`、`high`、`xhigh`，实际档位随模型而异）。 |
| **Codex** | 通过私有 `codex app-server` 协议支持跨进程 `thread/resume`、原生插话、逐项审批与只读额度读取；支持零配置自动接入或命名后端覆盖。 |
| **自定义 ACP CLI** | 任意实现标准 stdio ACP 协议的外部 CLI（如 `opencode`、`gemini-cli` 或解释器包装脚本）；须设 `agentEngine: 'none'`，续聊/插话能力取决于目标 CLI。 |

插件默认开启 `discoverBackends: true`：启动时沿 DSH 可见 `PATH` 与显式配置检测 CLI，对照[内置后端兼容表](docs/backend-compatibility.md)校验版本（**只设下限、不设上限**，升级新版 CLI 不会被标成未验证；唯一上界是已停更的 Kiro V2 2.x 窗口 `<2.38.0`）。检测不创建会话、不发提示词。升级 CLI、登录或更改默认模型后，在右侧栏「后端状态」行点 **重新检测后端** 即可生效，无需重启。

### 只用一个后端

未显式指定 `backend` 且未固定 `defaultBackend` 时，只要 DSH 找得到配置的 Kiro 就按原配置使用（版本告警、握手或登录失败都不会悄悄换后端）。**仅当 DSH 确认找不到配置的 Kiro 可执行文件时**，才自动依次选用已就绪的 Codex 或 Antigravity（`agy`），无需手写 YAML。

自动接入的 `agy` 使用 `agy acp` 与其自身默认模型，默认拒绝权限请求；Codex 自动接入使用 `read-only` 沙箱与 `never` 审批策略。如需固定路径、模型、强度或改用 `permission: ask`，在 `~/.dsh/profiles/<name>/cordis.patch.yml` 顶层覆盖 `subagent-acp-resume`（覆盖会替换整块 `config`，须保留顶层 `command` 与 `args`）：

```yaml
- id: subagent-acp-resume
  name: dsh-acp-resume
  config:
    command: kiro-cli
    args: [acp]
    defaultBackend: default
    backends:
      agy:
        command: agy
        args: [acp]
        agentEngine: none
        permission: ask
        modelSelect: session
        model: gemini-4-neon
        effort: high
```

修改静态 profile 字段后请重启 DSH（也可直接在插件详情页用 `backendDefaults` 热覆盖各后端缺省模型与强度）。要为 kiro v3 或 agy 固定模型/强度，须同时设 `modelSelect: session`；若仅需临时切换单条会话，可在详情页顶栏下方的「仅此会话设置」里直接选。

### 让模型在多个后端中选择

顶层 `command` / `args` 定义名为 `default` 的后端，`backends` 下可声明多个命名后端（如 `codex`、`agy` 或自定义名称），`defaultBackend` 固定新会话默认路由：

```yaml
- id: subagent-acp-resume
  name: dsh-acp-resume
  config:
    command: kiro-cli
    args: [acp]
    permission: allow
    defaultBackend: default # 只用 Codex 时改为 codex
    backends:
      codex:
        protocol: codex
        command: codex
        model: gpt-6.2-astra
        effort: high
        sandbox: read-only
        approvalPolicy: on-request
        permission: ask
```

新会话按以下优先级路由：
1. 工具调用显式传入 `backend`（最高优先）；
2. 配置了 `defaultBackend`（不可用时直接报错，不自动改派）；
3. 使用顶层 `default`（开启 `discoverBackends` 且确认找不到顶层 `kiro-cli` 时，依次回退至就绪的 Codex、`agy`，并在回执中写明）。

- 对**显式配置**的后端（含自定义命令与包装脚本），即使版本未知或低于下限也仅告警并按配置尝试连接。
- 对**自动发现**且低于兼容下限的 CLI，可在插件设置中开启 `allowUnverifiedBackends: true` 后手动选用或设为 `defaultBackend`（仍不进入自动回退）。
- 已有 `chatId` 的续聊始终按原绑定后端恢复，不受检测状态影响；设 `discoverBackends: false` 可关闭全部自动发现。

### 接入自定义 ACP 后端

要把其他标准 ACP CLI（或公司内部自研 agent）接进 DSH，只需在 `backends` 下新增一项（或替换顶层 `command` / `args`）：

```yaml
- id: subagent-acp-resume
  name: dsh-acp-resume
  config:
    command: kiro-cli
    args: [acp]
    permission: allow
    backends:
      my-agent:
        command: /abs/path/to/my-acp-cli # 支持绝对路径；也可用解释器包装，如 command: node, args: [/abs/path/cli.js, acp]
        args: [acp]
        agentEngine: none               # 必填：避免插件追加 Kiro 专属的 --agent-engine v3
        permission: ask                 # allow | reject | ask（命名后端默认 reject）
        modelSelect: session            # 若 CLI 不认 --model/--effort 旗标而支持会话级切换，设为 session
        env:
          MY_AGENT_API_KEY: "..."       # 仅注入该子进程（在清洗后的父环境之上叠加）
        description: "自定义代码审查代理"
```

接入核对清单：
1. **必设 `agentEngine: 'none'`**：否则插件会追加 `--agent-engine v3`，不认识该参数的 CLI 会直接启动失败。
2. **协议最低要求**：通过 stdio JSON-RPC 实现 ACP v1 的 `initialize`、`session/new`、`session/prompt`；支持跨进程续聊需在握手能力声明 `loadSession` 并实现 `session/load`。可选支持 `session/set_model` / `session/set_config_option`（单会话模型与强度切换）、`session/delete`（面板一并删远端）、`session_info_update`（会话标题）以及思考/工具/计划/用量/压缩 `session/update`。
3. **版本探测**：插件通过 `<command> --version` 读取首行版本；对解释器包装命令（如 `node /path/cli.js acp`）自动探测 `[interpreter, script, '--version']`，不会误读裸 `node` 版本。
4. **环境与权限隔离**：子进程默认在脱敏后的父环境中启动，需传递的 API Key 显式写入该后端的 `env`；桌面从 macOS Dock 启动常缺 `~/.local/bin` 等 PATH，建议 `command` 填绝对路径。

## 进阶使用

### ACP Dispatcher 模式

在**新会话的模式菜单**选择 **ACP Dispatcher** 即可启用。默认配置下，主 Agent 拥有 ACP 派工工具、轻量 `web`、交付物展示、任务清单、向用户提问和上下文压缩，不直接挂载 bash 或文件读写工具，所有代码与命令执行交由子代理完成。

六项工具开关与自定义调度规则均可在 **插件详情页 → Dispatcher 预设与提示词** 热改（新绑定的 Agent 生效，不影响当前运行的 ACP 池）；如需手写 profile，在 `~/.dsh/profiles/<name>/cordis.patch.yml` 顶层配置独立条目 `acp-dispatcher-settings`（改后重启 DSH）：

```yaml
- id: acp-dispatcher-settings
  name: dsh-acp-resume/dispatcher-preset
  config:
    dispatcherTools:
      readOnlyFs: true # 开启只读文件检索与 skill 加载
      todo: false
    dispatcherPrompt:
      extraRules: |
        Assign one owner per deliverable.
        Ask for the evidence before closing the task.
      overrideRules: false # 设为 true 时用非空 extraRules 替换内置调度流程，保留身份与工具指引
```

| `dispatcherTools` 字段 | 默认值 | 控制的能力 |
| --- | --- | --- |
| `readOnlyFs` | `false` | 只读文件读取/搜索，并发现和加载 skill（保持写文件、编辑、补丁关闭）。 |
| `web` | `true` | 轻量联网查证（含 fetch）。 |
| `present` | `true` | 展示交付物。 |
| `todo` | `true` | 维护任务清单。 |
| `askUser` | `true` | 用工具向用户澄清问题（关闭后仍可在对话中文字提问）。 |
| `compaction` | `true` | 启用上下文压缩、手动压缩命令与工具结果裁剪。 |

> 旧版本迁移提示：若曾在 profile 里覆盖过早期的 `preset-acp-dispatcher` 行，升级后请删除旧覆盖并改用上述 `acp-dispatcher-settings` 行；`dispatcherTools.skill` 已由 `readOnlyFs` 替代。若需完全自写 persona 或加挂其他工具插件，可对 `acp-dispatcher-settings` 设 `disabled: true` 后自行 `- insert:` `config.id: acp-dispatcher` 的 preset。

### 团队派工、多团队与模板工作流

按角色派工默认开启（`roles: true`），模板工作流默认关闭（`workflow: false`，开启前须保持 `roles: true`）。

- **默认团队与多团队**：
  - 在工作区根目录（向上最多查找 3 层）放置 `.agents/acp-team.yml` 作为默认团队；
  - 需要多套团队时，在 `.agents/acp-teams/<团队名>.yml` 下新增配置，在右侧栏「团队派工」标题旁切换当前团队（模型不能自行切队，只能按当前激活团队派工）。同名角色可跨队共存，单个坏文件不会拖垮其他团队。
- **花名册按主会话隔离**：同一工作区的两个 DSH 主会话共享团队蓝图与模板，但各自维护独立花名册（`ownerSessionId` + `team` + `role` → `chatId`），互不串线。
- **按任务动态传目录（`cwd`）**：`acp_chat_send` 按 `role` 首次建会话、或调用 `acp_workflow` 时均可传入绝对路径 `cwd` 覆盖蓝图目录（适合每任务独立 worktree）；角色已绑定到其他目录时传入不同 `cwd` 会明确报错，先用 `acp_chat_close` 释放该角色即可切到新目录。

将下面示例保存为 `.agents/acp-team.yml`（[更多模板示例](docs/acp-team.example.yml)）：

## 五、接口与存储参考

### 1. 模型工具清单（12 个传统工具 + `agentCatalog` 模式 6 个统一工具）

| 工具名 | 注册条件 | 职责说明 |
| --- | --- | --- |
| `acp_backend_status` | 始终注册 | 只读查询各后端版本兼容范围、就绪状态与默认路由，不启动外部进程 |
| `acp_backend_usage` | 配置 `protocol: codex` | 只读查询 Codex 套餐、限额窗口比例与重置时间（支持 `refresh: true`） |
| `acp_chat_start` | `enableChatTools: true` | 建立持久 ACP 会话，返回 `chatId`（可选指定 `backend` / `cwd` / `label`） |
| `acp_chat_send` | `enableChatTools: true` | 发送新一轮消息（支持 `chatId` 或 `role`），断连自动 `session/load` 重连 |
| `acp_chat_list` | `enableChatTools: true` | 列出当前 DSH 会话创建的所有 ACP 子代理（含已释放会话） |
| `acp_chat_steer` | `enableChatTools: true` | 向正在执行的一轮补充插话指令 |
| `acp_chat_stop` | `enableChatTools: true` | 立即停止正在执行的一轮并释放进程，保留会话记录以便续聊 |
| `acp_chat_close` | `enableChatTools: true` | 释放子进程（保留记录）或 `purge: true` 删除本地记录（不删远端会话） |
| `acp_team_list` | `roles: true` | 只读查看当前工作区团队角色分工及在本会话花名册中的状态 |
| `acp_workflow` | `roles: true` 且 `workflow: true` | 按模板名、参数与可选 `meta` 执行多角色编排工作流；命中门控时返回 `suspended` |
| `acp_workflow_resume` | `roles: true` 且 `workflow: true` | 恢复处于 `suspended` 的工作流，支持 `action`（`approve`/`reject`/`rerun`）、`choice`、`text`、`cardId` |
| `acp_plan` | 始终注册（兼容控制入口） | 异步计划工具：`discover` / `preview` / `register` / `start` / `status` / `retry_report` / `resume` / `request_rework` / `cancel` / `pause`；校验冻结的 `dsh.plan/v1` 运行、角色授权与人工审批凭据，执行由 Temporal 持久化；`register` 缺省时自动读取当前聊天消息上下文；新计划支持 `member`、`parallel_channels`、`gate`、`verbatim_relay` 与受限 `planning_slot`，已冻结的旧计划按原语义回放；`resume` 自动绑定当前 gate 凭据并原样转发 AD 提供的通用 `artifacts`（见 [审批 gate 通用产物透传](docs/2026-12-26-gate-artifacts-forwarding.md)） |
| `agent_discover` | `agentCatalog: true` | 查询 AD 统一智能体能力目录（专家、工作项、适用场景、`supported_modes`），不含端点 |
| `agent_chat` | `agentCatalog: true` | 对话中单个专家协作的默认入口：通过 AD 直连支持 chat 的内置或托管专家，返回 `chat_id` 供追问，不启动 Temporal |
| `agent_delegate` | `agentCatalog: true` | 单专家正式任务（非对话默认，仅限用户明确要求正式运行/审批/产物账本或长任务/重试恢复）：自动生成单步骤 `dsh.plan/v1`，自动绑定当前消息登记并启动 Temporal，返回 `run_id`；可选 `title`（模型生成 ≤20 字中文短标题，作为登记请求兄弟字段传给 AD 展示，不写入 plan）；失败不降级旧通道 |
| `agent_plan` | `agentCatalog: true` | 多专家动态计划（与 `acp_plan` 同源）；`register` 自动绑定当前消息 `message_id/task_index`，可选 `title` 作为看板任务标题（不写入 plan） |
| `agent_workflow` | `agentCatalog: true` | 发现（`action=discover`）并启动 AD 已发布固定流程（`action=start`），绑定当前聊天消息进入 Temporal |
| `agent_status` | `agentCatalog: true` | 查询运行状态与已脱敏 waiting decision，不返回 proof/授权 |

### 2. DSH Remote RPC / Stream（`acpResume/*`）

供右侧栏面板、AutoLoop 接单插件及响应中心经 DSH `/api/remote.mux` 调用：

| 分类 | 方法名 | 说明 |
| --- | --- | --- |
| 会话与轮次 | `list` / `close` / `purge` / `turns` / `turn` / `watch` (stream) | 查询会话、释放/清除（支持远端删除）、读取轮次历史与在途实时流 |
| 会话配置 | `chatOptions` / `setChatModel` / `setChatEffort` | 读取与覆盖单条会话的模型及思考强度 |
| 后端与团队 | `backends` / `checkBackends` / `usage` / `teamRoles` / `teamState` / `setTeam` | 后端状态重查、额度读取、多团队花名册状态与切换 |
| 预设保护 | `presetStatus` / `restoreDispatcher` | 检出启动窗口期 Dispatcher 回落并一键切回 |
| 工作流与门控 | `workflows` / `workflowRun` / `workflowOutput` / `resumeWorkflow` / `cancelWorkflow` | 查询运行态与挂起态、读取全量未截断产物、恢复或取消工作流 |
| 事件与 Webhook | `watchEvents` (stream) / `sinks` / `deliveries` / `testSink` / `retryDelivery` | 实时订阅生命周期事件、查看 Webhook 状态与投递历史、测试连通与重试 |
| 能力门控 | `acpResumeInfo/features` | 独立只读查询当前插件开关状态（关闭持久会话时仍可读） |

### 3. 持久化目录结构

默认位于 `$DSH_HOME/storages/acp-resume/`（或配置的 `registryPath` 同级目录）：

```text
<acp-resume-dir>/
├── registry.json                          # 持久会话注册表与按 ownerSessionId 隔离的花名册（原子写入）
├── turns/<chatId>.jsonl                   # 单会话最近 200 条按轮诊断日志（含结构化 blocks/plan/usage）
└── workflows/
    ├── <ownerSessionId>.jsonl             # 会话工作流运行摘要日志（run-start / run-end）
    ├── checkpoints/<runId>.json           # 挂起工作流的持久化 Checkpoint（恢复完结或取消后清理）
    └── outputs/<runId>/<step>__<role>.json # 成员未截断全量输出与轨迹块（默认保留最近 100 次运行）
```

开启 `workflow: true` 后，在主对话说“用 `dual_review` 审核 `src/pool.ts`”，模型会调用 `acp_workflow({ template: "dual_review", params: { target: "src/pool.ts" } })` 自动完成角色初始化（带队友分工与 `seeding`）、并行执行与结果回收。

## 六、配置字段全表

插件包含两个独立配置行：主行 `subagent-acp-resume`（名称 `dsh-acp-resume`）与 Dispatcher 行 `acp-dispatcher-settings`（名称 `dsh-acp-resume/dispatcher-preset`）。表中标「热改」的字段可在 **插件 → 已安装插件 → `dsh-acp-resume`** 实时修改生效、不重建会话池；其余字段须在 profile 的 `cordis.patch.yml` 中修改并重启 DSH。

### 主插件 `subagent-acp-resume` 全字段

下表对照 `src/index.ts` schema（bundle 层额外为默认行填入 `command: kiro-cli`、`args: [acp]`、`permission: allow`；整块覆盖 `config` 时省略的字段按 schema 默认值生效）：

| 字段 | 默认值 | 热改 | 说明 |
| --- | --- | --- | --- |
| `providerName` | `'acp-resume'` | 否 | 一次性子代理 provider 注册名，宿主内须唯一（切勿与官方 `acp` 重名）。 |
| `command` | 必填（bundle: `kiro-cli`） | 否 | 顶层 `default` 后端可执行文件；桌面 PATH 不全时填绝对路径。 |
| `args` | `[]`（bundle: `[acp]`） | 否 | 传给 `command` 的启动参数；手写的旗标优先于自动追加项。 |
| `agentEngine` | `'v3'` | 否 | `'v1' \| 'v2' \| 'v3' \| 'none'`。非 Kiro 后端须设 `'none'` 以免追加 `--agent-engine`。 |
| `model` | 未设 | 否 | 顶层后端固定模型 ID；省略时使用后端默认。 |
| `modelSelect` | `'flag'` | 否 | `'flag'` 追加 `--model`/`--effort` 旗标；`'session'` 在建会话/重连后调用会话级设置（kiro v3、agy 选模型必填 `'session'`）。 |
| `effort` | 未设 | 否 | 思考强度。`modelSelect: 'session'` 时 kiro 允许 `low`/`medium`/`high`/`xhigh`/`max`，agy 允许前四档。 |
| `permission` | `'reject'`（bundle: `'allow'`） | 否 | 权限请求答复策略：`'allow'` 自动允许、`'reject'` 拒绝、`'ask'` 交给宿主用户确认（无确认服务时安全拒绝）。 |
| `env` | `{}` | 否 | 叠加到清洗后父环境的子进程环境变量字典。 |
| `disposeEofGraceMs` | `6000` | 否 | 释放子进程时等待 EOF 落盘与优雅退出的毫秒数（≤ 2147483647）。 |
| `disposeGraceMs` | `3000` | 否 | 终止信号升级宽限毫秒数（不限制正常推理耗时）。 |
| `idleTimeoutMs` | `600000` | **是** | 轮结算后空闲多久释放进程（默认 10 分钟，记录保留），下次启动计时生效。 |
| `probeTimeoutMs` | 未设 | **是** | 覆盖全部后端的检测超时毫秒数（整数 1–2147483647；默认 Codex 15000、其他 ACP 5000）。 |
| `registryPath` | `''` | 否 | 注册表路径；默认 `$DSH_HOME/storages/acp-resume/registry.json`，自定义须绝对路径。 |
| `backends` | 未设 | 否 | 命名后端字典（键名 1–32 位 ASCII 字母/数字/`_`/`-`，不可为 `default`），字段见下表。 |
| `defaultBackend` | 未设 | **是** | 固定新会话的默认后端 ID；不影响已有会话续聊。 |
| `discoverBackends` | `true` | 否 | 是否自动探测内置 CLI 并零配置接入就绪的 Codex / agy。 |
| `allowUnverifiedBackends` | `false` | **是** | 是否允许显式选用或固定自动发现的版本范围外 CLI（不加入自动回退）。 |
| `toolPrefix` | `'acp_chat_'` | 否 | 六个会话工具前缀；`acp_backend_status` / `acp_team_list` 派生时去掉末尾 `chat_`。 |
| `enableChatTools` | `true` | 否 | 是否注册持久会话工具、池与侧栏业务数据；关闭后仍保留一次性 provider。 |
| `allowChatJobWait` | `false` | **是** | 是否放行对运行中 `acp-chat` 任务的 `job_output wait:true`（`wait_agent` 始终放行）。 |
| `agentCatalog` | `false` | **是** | 启用 AD 统一目录驱动的 `agent_*` 工具；开启后默认隐藏旧直连 ACP 工具。 |
| `legacyChatTools` | 未设 | 否 | 显式保留旧直连工具；未设时 `agentCatalog: true` 下为 false，否则为 true。 |
| `agentCatalogCommand` | 未设 | 否 | 动态发现 ACP 端点时启动的代理命令（默认复用顶层 `command`，156 为 `/usr/local/bin/acp-ws-proxy`）。 |
| `roles` | `true` | **是** | 开启工作区角色派工、按主会话隔离的花名册与 `acp_team_list`。 |
| `workflow` | `false` | **是** | 开启模板工作流工具 `acp_workflow`（须同时 `roles: true`，否则加载报错）。 |
| `backendDefaults` | `{}` | **是** | 按后端 ID 覆盖缺省 `{ model?, effort? }`，优先于静态配置；新建与下次重连生效，清除即回落。 |

### 命名后端 `backends.<id>` 字段

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | 必填 | 后端可执行文件或解释器路径。 |
| `args` | `[]` | 启动参数数组。 |
| `agentEngine` | `'v3'` | `'v1' \| 'v2' \| 'v3' \| 'none'`；非 Kiro 务必设为 `'none'`。 |
| `protocol` | `'acp'` | `'acp'`（标准 ACP）或 `'codex'`（Codex `app-server` 私有协议）。 |
| `model` / `effort` / `modelSelect` | 未设 / 未设 / `'flag'` | 同顶层定义；Codex 另支持 `effort` 档位 `low`–`ultra`（`ultra` 仅部分模型）。 |
| `permission` | `'reject'` | `'allow' \| 'reject' \| 'ask'`。 |
| `env` | `{}` | 该后端专属环境变量。 |
| `sandbox` | `'read-only'` | 仅 Codex：`'read-only' \| 'workspace-write' \| 'danger-full-access'`。 |
| `approvalPolicy` | `'never'` | 仅 Codex：`'never' \| 'untrusted' \| 'on-request' \| 'on-failure'`。`never`（含自动发现的 Codex）下 Codex 会直接拒绝 MCP 应用授权（如 Computer Use）；需要弹窗确认请设为 `on-request` 并配 `permission: ask`。 |
| `description` | 未设 | 展示给模型与用户的中性后端说明。 |

Dispatcher 行 `acp-dispatcher-settings` 的 `dispatcherTools` 与 `dispatcherPrompt` 字段见上方 [ACP Dispatcher 模式](#acp-dispatcher-模式)。

---

## 七、开发与验证

```sh
pnpm install            # 需要 Node.js >= 24
pnpm build              # tsc -p tsconfig.json && tsdown → 生成 lib/ 与 lib/types/
pnpm test               # vitest run（缺少官方 DSH checkout 时自动跳过 24 个条件用例）
npm run typecheck:client
```

### 相关文档

- [架构图（SVG）](docs/architecture.svg)
- [核心设计文档](DESIGN.md) · [面板设计](PANEL-DESIGN.md) · [架构决策记录](DECISIONS.md)
- [工作流模板示例](docs/acp-team.example.yml) · [后端兼容表](docs/backend-compatibility.md)
- [验收进度](IMPLEMENTATION-PLAN.md) · [踩坑与开发经验](docs/LESSONS.md) · [变更日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

### 托管专家咨询和通用任务

`agent_chat` 每轮向 AD 获取当前会话的短期授权，连接和恢复时传给托管运行时。授权不写入聊天注册表。切换发布版本后须新开聊天。对话中与单个专家协作默认优先用 `agent_chat`；仅当用户明确要求正式运行/审批/产物账本，或任务需要长时间后台运行、重试恢复时，才由 `agent_delegate` 生成单节点计划并进入 Temporal。通用工作 `general_v1` 接收用户消息引用和可用的已核验上下文。多节点计划可引用已声明依赖的上游输出，结果正文位于 `output.content`。需要特定业务字段时选择相应的专业工作。通过 `agent_delegate` 或 `agent_plan`（`action=register`）登记长期任务时，模型应生成贴合本次任务内容的 ≤20 字中文 `title` 作为登记请求兄弟字段传入；`title` 不进入 `dsh.plan/v1`，不影响计划摘要与幂等键。
