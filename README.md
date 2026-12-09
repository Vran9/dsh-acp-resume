# dsh-acp-resume

**DeepSeek Harness（DSH）持久 ACP 会话池与多智能体编排插件**（当前版本 `1.0.2`）。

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
   - 向上暴露 11 个模型工具与 `acpResume/*` Remote RPC/Stream；向下管理多角色花名册、持久会话池、声明式工作流引擎、Checkpoint 持久化、全量输出存储和异步 Webhook 下发。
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
  - 占位符与透传：提示词支持 `{param}`、`{stepId}` 与 `{stepId_answer}`；模板、步骤、成员及调用入参均支持自由 JSON `meta` 字段透传至事件和 Checkpoint。

### 4. 人工确认门控与跨轮挂起恢复（Ask Gate & Checkpoint）

- **步骤级声明式门控（`step.ask`）**：
  - `never`（默认）：不挂起。
  - `auto`：步骤输出包含合法 `ask` 结构时自动挂起。
  - `required`：步骤结束后强制挂起，可使用输出中的 `ask` 或模板声明的兜底配置。
  - 完整对象形式 `AskConfig`：支持 `policy`、`title`、`text`、`options`、`recommend`、`allowFreeText`、`about`、`key`，其中文本类字段均支持 `{param}` / `{stepId}` 占位符渲染。
  - 条件与契约：`when` 引用前序步骤的 JSON 路径（如 `{ step: rule_gen, path: result, nonEmpty: true }`），条件不满足时直接跳过门控，适合“没有产物就不问下发”的场景；`expect` 声明 `auto` 步骤的输出契约（`json` / `path` / `nonEmpty`），输出不满足时把角色原文当作问题挂起；`resume: step` 让回答后重跑当前步骤（配合 `{stepId_answer}` 使用），而不是跳到下一步。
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

## 四、安装与配置

### 安装

需要 DSH `>=0.2.2-rc.3`（推荐 `~0.2.2-rc.5`）、Node.js 24+，以及至少一个可用的 ACP 后端。

```sh
# 方式 1：从 npm 安装到指定 DSH profile
dsh plugin --profile <name> add dsh-acp-resume

# 方式 2：离线环境从预构建的 .tgz 包安装
npm install -g --prefix /opt/dsh ./dsh-acp-resume-1.0.2.tgz
# 或安装到 profile
dsh plugin --profile <name> add ./dsh-acp-resume-1.0.2.tgz
```

> ⚠️ **不要直接从 Git 地址安装源码仓库。** 仓库不含预编译 `lib/` 产物，离线部署请使用 `pnpm build && npm pack` 生成的 `.tgz` 包。

插件随包提供 **ACP Resume Docs** 使用文档（`acp-resume-docs` skill），标准模式或开启 `readOnlyFs: true` 的 Dispatcher 可直接加载查阅。[市场详情与安装步骤](docs/detail.zh.md#安装)

---

<a id="配置"></a><a id="后端支持等级"></a>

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
| **kiro-cli**（默认） | `kiro-cli acp` 与 v3 引擎，支持会话恢复、插话；`modelSelect: session` + `effort`（`low`/`medium`/`high`/`xhigh`/`max`） |
| **Antigravity（`agy`）** | `agy acp` 自动接入，支持会话恢复、按会话选模型与 `thought_level` 强度 |
| **Codex** | 私有 `codex app-server` 协议，支持会话恢复、插话、逐项审批与额度查询 |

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
      codex:
        protocol: codex
        command: codex
        model: gpt-6.2-astra
        effort: high
        sandbox: read-only
        approvalPolicy: on-request
        permission: ask
```

**后端路由优先级**：1）`acp_chat_start` 显式传入 `backend` → 2）配置项 `defaultBackend` → 3）顶层 `default`（开启 `discoverBackends` 且宿主确认找不到顶层 `kiro-cli` 时，依次自动回退至就绪且版本兼容的 Codex、`agy`）。

### ACP Dispatcher 预设配置

在 `cordis.patch.yml` 顶层配置 `acp-dispatcher-settings` 控制纯派工模式工具面与自定义规则：

```yaml
- id: acp-dispatcher-settings
  name: dsh-acp-resume/dispatcher-preset
  config:
    dispatcherTools:
      readOnlyFs: true # 允许只读查文件与加载 skill
      todo: true
    dispatcherPrompt:
      extraRules: |
        Assign one owner per deliverable.
      overrideRules: false
```

| `dispatcherTools` 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `readOnlyFs` | `false` | 只读查文件、搜索与加载 skill（保持写入/编辑/补丁关闭） |
| `web` | `true` | 轻量联网查证（含 fetch） |
| `present` | `true` | 展示交付物 |
| `todo` | `true` | 维护任务清单 |
| `askUser` | `true` | 向用户发起澄清提问 |
| `compaction` | `true` | 上下文压缩与工具结果裁剪 |

---

## 五、接口与存储参考

### 1. 模型工具清单（11 个）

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

---

## 六、开发与验证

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
