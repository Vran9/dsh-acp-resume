# 更新日志

本文件记录每个版本对使用者可见的变化。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),版本号遵循语义化版本。

## [1.11.2] - 2026-12-26

### 加了
- **审批 gate 通用产物透传**：`acp_plan resume` 读取本次从 AD 获取的受信任上下文 `decision.artifacts`，原样放入 Temporal control Signal 的 `artifacts` 字段；忽略模型入参中的 `artifacts`，非法结构 fail closed；`status` 安全投影隐藏 `proof` 与 `artifacts`。

[1.11.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.11.1...v1.11.2

## [1.11.1] - 2026-12-25

### 改了
- **新计划退役四种外层模式**：`team_of_reviewers`、`council_of_models`、`best_of_n`、`builder_verifier` 不再用于新计划，新计划 `planning_slot.allowed_patterns` 只允许 `member`、`parallel_channels`；编译错误会指出被停用的模式。已冻结的旧快照仍按 `legacy` 语义回放，`discover` 的 `patterns` 不再列出已退役模式。
- **专家研判元数据透传**：编译冻结授权时，按阶段选定 `job_id` 读取 `grant.meta.expert_review_by_job[job_id]`，校验后写入该成员 `meta.expert_review`；其余授权元数据照常透传，整个 `expert_review_by_job` 映射会被剔除，避免跨岗位串用。未携带该字段的旧授权行为不变；模型输入无法设置或扩权。

[1.11.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.11.0...v1.11.1

## [1.10.0] - 2026-12-18

### 加了
- **异步计划工具 `acp_plan` 与 `dsh.plan/v1`**：在 `DSH_PLAN_ENABLED=1|drain` 时注册，DSH 主 Agent 可以 `discover` 授权角色、`preview` 编译模板、`register` 登记动态聊天任务、按冻结 `runId` 异步 `start` / `resume` / `request_rework` / `pause` / `cancel` 执行，并支持 `status` 与 `retry_report`。
- **`dsh.plan/v1` 计划编译器与严格校验**：支持 `parallel_channels`、`team_of_reviewers`、`verbatim_relay`、`builder_verifier`、`best_of_n`、`council_of_models` 与 `planning_slot`；校验显式输入投影、`job_id`、角色授权、只读/隔离/模型家族和审批绑定。
- **Temporal 持久执行桥接**：通过稳定 Workflow ID + `planHash` memo 接回已有执行，拒绝已终结工作流复用；支持审批 proof/卡片答复透传、控制信号、状态查询与上报重试；角色目录与上下文地址可通过 `DSH_EXECUTION_*` 配置。

### 改了
- 新增 `ajv` 依赖用于 `dsh.plan/v1` Schema 校验；`SdkTemporalClient` 与执行后端 URL/头解析辅助函数导出，供异步计划工具复用。

[1.10.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.9.2...v1.10.0

## [1.9.2] - 2026-12-10

### 加了
- **工作流专家受阻反馈与 `workflow.blocked` 事件**：解析专家输出中的 `status: "blocked" | "needs_input" | "failed"` 结构化反馈，受阻时自动落盘检查点（含 `blocked` 详情、`pendingAsk.gateId` 与 `nextStepId` 锚点）并发布 `workflow.blocked` 事件，由协调者决策返工或转交人工。
- **返工次数护栏与会话重置**：模板与步骤支持 `maxRework` 返工上限护栏；`acp_workflow_resume(action="rework")` 支持 `freshSession` 释放目标角色旧会话，并从第 2 次返工起默认开启防历史污染。

### 改了
- **确认卡与检查点增强**：支持确认卡文案由总结角色生成（模板显式文案优先于总结角色），保留配置 `about` 的 gate 标记，并在检查点记录 `nextStepId` 锚点。

[1.9.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.9.1...v1.9.2

## [1.9.1] - 2026-12-09

### 加了
- **工作流门控条件与输出契约**:步骤 `ask` 新增 `when`(按前序步骤的 JSON 输出决定是否发起确认,条件不满足则跳过)、`expect`(auto 门控检查步骤输出是否满足 JSON / 路径非空契约,不满足时以输出内容发起确认)与 `resume: step`(确认后重跑当前步骤,让角色看到答案);被跳过的门控不再残留 `{stepId_answer}` 占位符。

[1.9.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.9.0...v1.9.1

## [1.9.0] - 2026-12-09

并入上游 1.8.0 的界面与编排改进，同时合入本分支自 1.0.2 起独立演进的编排增强（此前未随上游发布）。

### 加了
- **工作流人工确认门控与挂起恢复**:工作流步骤可声明 `ask: auto | required`,步骤结算后按需挂起为一次待确认;检查点落盘到 `workflows/checkpoints/<runId>.json` 并跨进程存活,`acp_workflow_resume` 支持带 cardId 的 approve / reject / rerun 恢复。
- **工作流事件总线与 Webhook 下发**:进程内 13 类生命周期事件(`workflow.*` / `turn.*` / `sink.test`),面板可 watch 实时事件流;可配置 Webhook sink 按事件过滤异步下发(含 `${ENV}` 请求头展开、退避重试与最近投递记录)。
- **steer 双队列**:`acp_chat_steer` 新增可选 `queue` 参数——`steering` 在当前步边界生效,`followUp` 在本轮结束后继续;后端不支持时明确说明。
- **通用返工**(1.0.2 起):`acp_workflow_resume(action="rework", targetStep=...)` 对模板任何步骤成立,从目标步截断已完成结果、注入打回原因,只重跑该步及下游。

### 改了
- `workflow.started` 事件携带全量 `plan`(每个 role 一项),面板据此显示尚未执行的步骤;挂起 / 恢复 / 打回等手工事件补齐 `checkpoint.meta`。

[1.9.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.8.0...v1.9.0

## [1.8.0] - 2026-12-09

### 改了
- **侧栏发消息默认静默，不再意外唤醒主模型或被冷会话拦截（D94，修订 D85）**：
  - 无论直聊还是主模型派出的既有 ACP 会话，在右侧栏输入框直接发起新轮（非运行中插话）现在统一默认不挂载主会话后台任务——主会话空闲时不会被唤醒乱接手调度，重启后的冷会话也能直接继续追问；运行中的插话仍沿用原派工任务不变。
  - **已派工会话新增「完成后同步给主会话」轻开关**：位于输入框底部提示行右侧，默认不勾选、发送后自动复位（直聊会话不显示此开关）。仅在需要让主模型知晓本次结果时勾选；主会话未运行时诚实提示无法同步，可取消勾选直接发送或回所属对话操作。
  - **显式同步通知清晰区分「用户主动对话」与「模型派工」**：勾选同步后挂载独立的 `acp-user-chat` 任务，标题前缀标明 `[用户主动对话·仅同步]`，输出首行与 ACP Dispatcher 提示词同步声明「非派工任务、仅背景同步，除非明确要求否则不要自行继续派工」。

[1.8.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.7.1...v1.8.0

## [1.7.1] - 2026-12-09

### 修了
- **Codex 请求额外权限时,「允许」真的会生效**:Codex 申请网络 / 文件权限(`item/permissions/requestApproval`)要求的回复格式和命令审批不同,以前插件按命令审批的格式回,Codex 解析失败后当作拒绝,所以用户点了允许也没有授予。现在按 Codex 要求的格式回:允许只授予它申请的那部分、只在本轮有效;拒绝不授予任何权限。这种请求只给「允许(本轮)」和「拒绝」两个选项,因为它没法取消整轮。
- **直聊重启后仍是直聊**:从右侧栏直接开的 ACP 对话,以前在 DSH 重启或改设置重载后会丢掉「直聊」标记,之后在侧栏发消息会去通知主会话(主会话没开时直接报错)。现在标记存进会话记录,重启后照旧不通知主会话。
- **没有工作区时不再在 DSH 配置目录里启动后端**:查不到当前会话的工作区时,直聊改在用户主目录启动,不再落到 DSH 的配置目录。
- **改模型/强度的同时发消息不再悄悄丢掉**:设置还在切换时从侧栏发消息,现在会提示失败并保留草稿,不再显示已发送却什么也没发生。
- **右侧栏引导页不再空转**:「新建 ACP 对话」卡片只在展开下拉菜单时读取后端和会话列表,引导页停在侧栏里(包括折叠时)不再每隔几秒请求宿主。
- **「更多」菜单打开的新建页签只开一个会话**:启动过程中切到别的会话再切回来,不会再多开一个后端进程。

### 改了
- **顶栏直聊入口与提示更清晰（D93 UX）**：
  - `ACP 会话` 面板顶栏新建按钮改用与引导卡一致的「对话+加号」图标，不再与 DSH 页签条的 `+` 按钮撞形。
  - 引导卡在不增加后台轮询的前提下展示已缓存的默认后端名称（默认后端已知未就绪时点击卡片直接展开选择菜单）；持久会话关闭时在说明行直接告知。
  - 后端选择菜单保留未就绪后端为禁用态并附原因（如「需登录」「待配置」「未验证」「不可用」），报错与无可用后端时提供「查看后端状态」一键跳转；重新打开菜单自动清除旧报错。
  - 通过团队空闲角色启动直聊时显示「正在初始化角色（首轮引导）…」与已用时长；「更多」菜单打开的新建页签启动失败时支持直接「换个后端」或查看后端状态。
  - 列表、详情与监控台的「直聊」标签补充悬停说明，解释不会通知主会话。

[1.7.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.7.0...v1.7.1

## [1.7.0] - 2026-12-09

### 加了
- **右侧栏顶部页签直接开 ACP 对话，不经过主模型调度（D89，方案 C+）**：
  - **右侧栏 `+` 引导页新增「新建 ACP 对话」启动卡**：复刻官方终端启动卡交互——点击卡片直接按默认就绪后端开启可续聊 ACP 会话并原地切入详情页签（`replaceTab: true`）；点击标题旁 `▾` 下拉菜单可按需选择任意已就绪后端（默认后端置顶）或工作区中尚未绑定的团队空闲角色。
  - **`ACP 会话` 面板顶栏同步提供 `[+]` 快捷入口**：位于顶栏刷新按钮旁，复用同一套后端/角色菜单，一键创建并打开直聊详情页。
  - **直聊默认不通知主模型，空白主会话也能直接聊**：由 `acpResume/start` 新建的直聊会话在发送消息时默认 `notifyOwner: false`——直调 `pool.send` 并经实时流展示进度，不再强挂主会话后台 job，空白/未激活的主会话也能立刻发消息且不唤醒主模型；同时完整保留 D44 归属校验、D6 单飞保护、`permission: ask`（活会话桥接、冷会话 fail-closed）与已有 `仅此会话设置` 选模型/强度能力。从主模型派出的既有会话仍保持 D85 行为不变（默认 `notifyOwner: true` 通知主会话）。
  - **轻标区分「直聊」**：直聊会话在右侧栏详情顶栏、会话列表卡与跨会话监控台正常归属当前主会话并附轻量化「直聊」标签，底部输入框同步提示不通知主会话；`registry.json` 存储格式零改动。

[1.7.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.6.0...v1.7.0
## [1.6.1] - 2026-12-09

### 修了
- **接入 Codex MCP 授权请求（`mcpServer/elicitation/request`，D91）**：
  - 修复 Codex 0.170.0 在 `approvalPolicy: on-request` 下触发 Computer Use 或其他 MCP 应用授权（`mcpServer/elicitation/request`）时被适配器回 `-32601 Method not found` 的问题，按 Codex `McpServerElicitationRequestResponse` 协议返回 `{ action, content, _meta }`。
  - 复用既有单选用户确认桥（`userQuestionPermissionResolver`，无需改造 ask 桥）：空表单确认（如 Codex 内置 Computer Use / MCP 工具审批）在 `allow` / `reject` / `ask` 下正确返回 `accept`（`content: {}`）/ `decline` / `cancel`；单选枚举表单（如 DSH `cua-mcp` 的 `decision` 选项）将每个选项直接呈现给宿主用户并在接受时回填对应 `content`（`allow` 下无 schema 默认值时 fail-closed 为 `decline`）；URL 授权模式仅在 `ask` 下展示安全 `http:`/`https:` 链接（`allow` 不代为确认）；需要自由文本或多字段输入的复杂表单 fail-closed 为 `decline`。
  - 在自动发现 Codex 后端卡片、工具后端说明与 README 中补充提示：`approvalPolicy: never` 下 Codex 会直接拒绝 MCP 应用授权，需要弹窗授权请为命名 Codex 后端配置 `approvalPolicy: on-request` 与 `permission: ask`。

[1.6.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.6.0...v1.6.1

## [1.6.0] - 2026-12-08

### 加了
- **同角色并行多实例（D90）**：同一主会话内可为同一个团队角色显式开启多个独立并行实例（如同一 `reviewer` 同时审两个不同项目目录）：
  - **独立 `instance` 参数**：`acp_chat_send` / `steer` / `stop` / `close` 在 `roles` 开启时新增可选参数 `instance`（校验沿用 1–32 字符 `NAME_PATTERN`，仅配 `role` 使用，配 `chatId` 报错）；省略时仍指向该角色的默认实例，兼容既有单实例行为。
  - **按实例隔离花名册、单飞锁与工作区**：花名册唯一键扩为 `(owner, team, role, instance)`，仅新增可选字段 `instance?`（缺省写盘省略，旧单实例 `registry.json` 读写逐字节不变）；D64 `cwd` 校验改为按实例生效，不同目录冲突报错补充提示可传 `instance` 开启独立实例。
  - **全界面清晰展示 `role · instance`**：派工卡（`AcpToolView`）、右侧栏团队区（`TeamSection`）、已释放徽标（`ChatsPanel`）、监控台（`MainMonitor`）与会话详情标题（`ChatDetail`）统一用共享 `<MetaDot />` 展示 `reviewer · repo-b`（零 `' · '` 字符拼接，守 D88 静态 lint）；同一角色一旦已有任意实例（默认或命名，无论运行、活跃或已释放），团队区不再额外显示该角色的待命卡。`acp_chat_list` 在 `role` 列透出 `(instance <名>)`。

[1.6.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.5.2...v1.6.0

## [1.5.2] - 2026-12-08

### 修了
- **全站清除渲染态 `' · '` 字符拼接与裸像素字号，并加静态 lint 规则防再犯（D88）**：
  - **渲染态零 `' · '` 字符**：将剩余全部渲染态中点拼接统一替换为共享 2×2 圆形点 `<MetaDot />`（带 `data-shimmer-decoration`）——覆盖后端额度行（保留 D28「剩 X%」文案）、工作流运行行与无成员步骤、监控台顶栏统计「N 运行中 · 共 N 个」及分组计数、团队切换器下拉菜单项（`MenuItem.label` 为 `ReactNode`）、`PlanPanel` 进度摘要（同步去重本地圆点）、`ChatDetail` 过程总控/截断提示/重连事件行、`ChatSettings` 未提供提示、`ProfileSettings` 字段帮助说明，以及 `ProcessGroupRow` 实时活动行（拆出 `title` + `collapsedContent` 省略详情）。仅原生 HTML `title` / `aria-label` 与纯字符串时间格式化函数保留纯文本拼接并显式注释豁免。
  - **统一「已释放 (N)」等折叠区两层字阶**：`ChatsPanel`（后端状态、近期工作流、已释放）、`MainMonitor`（底部「已释放 (N)」补齐展开/收起副文与共享圆点）及 `TeamSection`（空闲角色）统一沿用 D86 两层模式——标题走 `.acp-config-title`（次阶 13px/24px `label-secondary` 500），收起副文走次阶 13px/24px `label-tertiary` 400。
  - **全站字阶统一走 DSH token 阶梯（零裸 `fontSize: 11/12/13/14`）**：核实 DSH 仅提供 body（`--dsh-content-font-size` 14px）、secondary（`--dsh-content-font-size-secondary` 13px）与 small（`--dsw-font-markdown-small-font-size` 12px）无 tertiary token；在 `panel-chrome.tsx` 导出 `FONT_SIZE_BODY` / `FONT_SIZE_SECONDARY` / `FONT_SIZE_SMALL` / `FONT_SIZE_MICRO` 与 `SECONDARY_INLINE_TEXT_STYLE` 统一全客户端样式，并将 `PlanPanel` 头部进度条与 `MainMonitor` 顶栏摘要升至 13px 次阶。
  - **CI 静态守卫（`pnpm check:client-style`）**：新增 `scripts/check-client-style.mjs` 并接入 `.github/workflows/ci.yml` 与 `prepack`，拦截 `src/client/**` 新引入的未豁免 `' · '` 拼接与裸数字 `fontSize`。

[1.5.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.5.1...v1.5.2

## [1.5.1] - 2026-12-08

### 加了
- **三端统一上下文占用条并接入 Kiro 私有上下文指标（D87）**：
  - **补齐 Kiro 上下文窗口展示**：对接 Kiro CLI 经 `session_info_update._meta.kiro`（`kind: "context_usage"`）上报的 `usagePercentage` 与 `summarizationThreshold`，在连接级保留开会话后下发的自动压缩阈值并在轮内合并输出，彻底解决 Kiro 此前 0% 上报上下文的问题。
  - **展示层对齐 DSH `ContextMeter`**：三端（`agy`、`codex`、`kiro`）统一以 4px 从左到右填充进度条 + 单一已用百分比读数呈现（中文「`上下文已用 48%`」、英文「`48% of context used`」，`<10%` 保留 1 位小数以便 1M 窗口早期轮次可辨）；去掉原先反向的「剩 xx%」读数。`agy`/`codex` 悬停 `title` 保留原始 token 计数（及费用）；Kiro 在进度条 80% 位置绘制自动压缩阈值细刻度（悬停提示「到 80% 自动压缩」）并在达到阈值时提前切警告色。旧日志里无 `kind` 字段的用量记录继续无缝兼容显示。

### 修了
- **插件设置页收起摘要与侧栏次阶信息行字阶/分隔符统一（D86 补完，对齐 D76）**：
  - 插件详情页「ACP 会话配置」与「Dispatcher 预设与提示词」两段收起态摘要改用 DSH 次阶字号（`--dsh-content-font-size-secondary`，13px / 24px 行高轴）与弱化三级色（`--dsw-alias-label-tertiary`），标题通过 `.acp-config-title` 保持次级色与中等字重（`label-secondary` / `500`）形成清晰两层层次；`·` 字符分隔符全部替换为与「仅此会话设置」（D76）共享的 DSH 2×2 圆形点（`MetaDot`，带 `data-shimmer-decoration`）。
  - 同步清查侧栏 `ChatsPanel` 同类次阶摘要行：顶栏状态统计、后端状态收起摘要与底部「已释放 (N)」展开行均改用次阶 13px 字阶与共享 2×2 圆点（零 `·` 字符）；后端状态卡片底部「前往插件设置 ↗」复用无边框扁平 ghost 文字链样式。

[1.5.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.5.0...v1.5.1

## [1.5.0] - 2026-12-08

### 加了
- **右侧栏详情页支持直接对话与在途插话（D85）**：在当前所属主会话打开的 ACP 会话详情页底部新增输入框（跨会话监控台与非本会话视图继续保持只读，守 D44）：
  - **在途插话（steer）**：子代理运行中可直接在底部发送插话，跳过主模型直达 ACP 进程并沿用当前后台任务通知；后端不支持插话时自动禁用并给出提示。
  - **空闲 / 已释放续聊（自动重连 + 主会话通知一条线）**：会话空闲或已释放时直接发送消息，自动通过 `session/load` 重连并挂载所属主会话的 `acp-chat` 后台任务，完成后照常通知主会话；任务输出首行附 `[用户从右侧栏直接发送] 指令：…` 让主模型知晓触发上下文。若所属主会话已不活跃无法挂载后台任务，则明确拒绝并附「回所属对话 ↗」按钮，不静默丢通知。
  - **插话统一留痕（修订 D18）**：无论从右侧栏还是经主模型 `acp_chat_steer` 发起的已受理插话，都会以「用户插话」叙事块出现在实时流并写入按轮历史，不被过程组折叠隐藏。

### 修了
- **从「插件设置 ↗」跳转自动展开并滚到配置区，并统一监控台顶栏文字链样式（D86）**：监控台左列「插件设置 ↗」与右栏「回所属对话 ↗」统一改为无边框扁平 ghost 文字链；从监控台或右侧栏「前往插件设置 ↗」跳入插件详情页时，自动展开「ACP 会话配置」并滚动定位到该配置区（从左侧「插件」列表直接进入仍保持默认收起以先看组件与版本）。

[1.5.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.4.4...v1.5.0

## [1.4.4] - 2026-12-08

### 修了
- **工具调用展开态全面对齐 DSH 主对话 `ToolRow`（D84）**：
  - **命令执行类工具（`execute`）统一收为单张终端卡**：不再同时渲染裸 `CommandText`（「命令」区带灰色横向滚动条）、重复的 `rawInput` JSON 树与 14px 正文字体输出，改为单个官方 `TerminalBlock`（命令与输出均自动换行零横滚、统一 `12px/18px` 等宽字号、224px 输出限高配内缩细滚动条、剥离冗余 `输出:` 标题行、展示层按 `cwd` / `~/` 缩写路径而复制保留原文、自带复制按钮与退出码）；输出被内存预算省略（D75）时自动退回仅横幅模式，不再矛盾显示「无输出」。
  - **通用工具 `IN / OUT` 展开卡统一字阶与排版**：去掉 DevTools 风格紫键红值 `JsonTree`、嵌套折叠块与外层左竖线，改用统一 `12px/18px` 等宽字阶的卡片（无冒号 `输入` / `输出` 静音标签独占首行，2 空格格式化 JSON/纯文本另起满宽不与标签挤在同一行；展示层缩写路径、悬停 `title` 查看原文；零横滚、150px 限高配内缩圆角滚动条、零 `sticky`），纯文本工具输出同样归入 `OUT` 格不再以 14px 正文 Markdown 排版；失败调用继续将红色错误输出置顶。
- **去掉详情页与侧栏卡片的 3px 彩色左竖条（D84）**：移除 `StatusRail` 与 `PanelCard` 左侧蓝/红/橙 3px 彩色竖条——在途工作区、焦点轮、历史轮、连接事件行及侧栏会话/团队/工作流/后端卡片统一以行首 `StateDot` 与状态标签表达状态，不再与圆点/文字三重冗余或抢夺视觉重心。

[1.4.4]: https://github.com/Tureen/dsh-acp-resume/compare/v1.4.3...v1.4.4

## [1.4.3] - 2026-12-08

### 加了
- **严格校验 `clientInfo` 的 ACP agent（如字节跳动豆包 CLI）现在能直接接入（D82，PR #2）**：ACP `initialize` 握手（会话、探测、管理连接）与 Codex 传输层统一携带包名与版本号作为 `clientInfo`，不再需要外部 stdio 中间层补字段即可直连严格校验 `Implementation` 结构的后端。

[1.4.3]: https://github.com/Tureen/dsh-acp-resume/compare/v1.4.2...v1.4.3

## [1.4.2] - 2026-12-08

### 改了
- **全宽监控台左列按所属主会话分组（D81）**：活跃与运行中的 ACP 会话不再跨主会话扁平混排，改为按所属 DSH 主会话自动成组。组头展示主会话标题（通过 DSH `sessions` 服务按需反查并缓存，缺失或已删除时回退 `owner <短 ID>`）、省略零值的状态计数（进行中 / 出错 / 空闲）以及一键「↗」跳回该主会话；组间按「含运行中 > 含报错 > 仅活跃」及最新活动倒序排列，组内按「运行中 > 报错 > 空闲」排序；有在途或报错的分组默认展开，卡片行去掉与组头重复的 `owner` 标识并保留多团队标签与静态状态点。仅含已释放会话的历史主会话不生成空分组，所有已释放记录继续收在底部默认折叠的「已释放 (N)」中；无所属主会话的旧记录统一归入末尾「未归属」分组。

[1.4.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.4.1...v1.4.2

## [1.4.1] - 2026-12-08

### 改了
- **右侧栏与监控台背景对齐主对话（D79）**：详情页、监控台和会话列表根底统一改用 `--dsw-alias-bg-base`（亮暗双主题自动随宿主切换），脱掉焦点轮、在途工作区与历史轮次外层的全高灰底卡片壳——正文、思考与工具流直接铺在页面底色上，仅异常/运行中保留左侧细竖线，历史条目改用细分隔线；任务书指令块改为 `--dsw-alias-card-fill` + `--dsw-alias-border-l2` 浮于页面底色之上，侧栏局部小卡保留浅灰填充并将描边收细至 `0.5px`。
- **指令块去掉二次折叠，展开一次看全**：点击「查看指令」后直接显示全部指令与字段清单，不再叠加「展开全文 / 收起全文」第二层把末尾要求折掉；超长指令改由无框有界滚窗（`min(360px, 45vh)`、上下静态渐隐、`overscroll-behavior-y: auto` 衔接外层，零 `sticky`）兜底，与思考块一致。

### 修了
- **很长的一轮不再悄悄丢掉早期步骤**:以前一轮超过 64 个工具调用,最早的会整个消失,历史记录里更是只剩三十来个,只留一行看不懂的「部分过程未保留」。现在每个工具调用都会列出;为控制内存和记录大小,较早的调用只保留标题和输入、省略输出,点开能看到「输出已省略」。
- **提示说清丢了什么、放在轮次开头**:例如「为控制内存和记录大小,本轮较早的 12 个工具调用只保留了标题和输入,输出已省略」,不再贴在某个思考块上方让人以为那一块坏了。
- **详情页顶栏三行与在途空窗态样式统一**:在途刚派工尚未收到首块输出时,不再显示裸黑字「等待会话输出…」,改为对齐过程行的次阶 13px 灰字思考图标行「正在思考…」(带可见门控微光),实时流报错行同步改用次阶灰字并移除已失效的折叠重连指引;顶栏元信息行与「仅此会话设置」摘要行统一走 DSH 次阶 13px 字阶与 2×2 圆形点分隔符,消除混用中点字符 `·` 与正文字号导致的字体不一致。

[1.4.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.4.0...v1.4.1
- **主对话里的派工卡不再每 30 秒全员重渲染（D78）**：`ChatPresence` 将节流时间戳改为内部状态、失败刷新不再广播通知，每张派工卡只订阅自身的可用状态与标签并缓存参数 JSON 解析，30 秒例行刷新不再击穿主对话中全部未变派工卡。


## [1.4.0] - 2026-12-07

### 改了
- **连续多步收成一行**：对齐 DSH 主对话 `ChatGroupSeat`，一轮中连续 ≥2 步的思考与工具调用按叙事断点（阶段回复/压缩/独立内容，而非工具类别切换）收成一行二级过程组——在途显示最近启动工具的活动与详情（如 `正在读取文件 · src/app.ts`，无运行工具时显示最新思考段，标题变化驻留 ≥150ms 防频闪），结束后按调用类别降序聚合前三类且不报次数（如 `已读取文件并执行了命令`，失败调用仍计入且不拆组）；点开进入无框有界视窗（`min(400px, 50vh)`、静态上下渐隐、在途跟底上滚停、已结束从顶静读、零 `sticky`）；单步不套壳。
- **阶段回复不再被折掉**：修正整轮过程折叠 `TurnProcessTimeline`，一轮中所有中间阶段回复与最终答复均保留在折叠外常驻可见，整轮折叠只收起穿插其间的过程段，展开后各过程段按原位呈现为二级过程组。
- **计划收成一行**：`PlanPanel` 对齐 DSH `TodoPanel` 默认收拢为单行进度摘要（`计划 · N 已完成 · M 进行中 · K 待办`，省略零值并在收起态附带当前进行中条目），点开才展开全表；全宽监控台同步生效。
- **工具输出不埋报错与轮内异常状态对齐**：通用工具展开态改为 `IN / OUT` 双格独立 `150px` 限高滚动与细线分隔，失败调用将红色报错输出置于输入上方；折叠行右侧的退出码与 `+N -M` Diff 统计迁至省略号外独立后缀槽防窄屏裁切（Diff 统计平时静音灰、悬停/展开才着色）；失败/超限/拒答轮在底部呈现 DSH 风格 `TurnErrorRow`（静态状态点 + 标题 + 原因 + 等宽错误码），中止轮半截正文末尾贴 `11px` 静默「已停止」标签。

[1.4.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.3.4...v1.4.0

## [1.3.4] - 2026-12-07

### 改了
- **思考过程在途时收成一行,点开才看;不再把正在跑的输出顶走**:对齐 DSH 主对话 `ReasoningRow` 与 `ChatGroupSeat`,移除尾思考块自动展开(`autoOpen`),在途思考默认收为单行(`思考中…` + 最新已完成段落首行 + 右渐隐与在途可见微光);用户手动点开在途思考后以透明无边框有界视窗(`min(360px, 45vh)`)在块内跟底流逝(顶部静态渐隐、上滚停跟、回底恢复、`overscroll-behavior-y: auto` 衔接外层、无 `sticky`);新块到达或轮结算后自动收成 1 行 + 耗时,点开历史/已结算思考保持无上限单滚完整阅读。主区监控台同步生效。

[1.3.4]: https://github.com/Tureen/dsh-acp-resume/compare/v1.3.3...v1.3.4

## [1.3.3] - 2026-12-07

### 修了
- **指令块收起与展开字号统一，不再点击「查看指令」后突然变大**：`PromptBrief` 收起摘要与展开正文统一走 DSH 次阶字号（`--dsh-content-font-size-secondary` / `calc(20px + var(--dsh-content-font-delta-secondary, 0px))`），展开态改传 `DetailMarkdown variant="compact"` 并恢复主色文本，消除此前展开落入 `MarkdownText` 默认正文阶（14px+）导致的字号跳变。
- **指令块内行内代码排版与去药丸加固**：提高 `.acp-prompt-brief .acp-detail-md :not(pre) > code` 选择器权重，补齐 `display: inline !important`、`background-color: transparent !important`、`font-size: 0.94em !important` 与 `box-decoration-break: clone`，覆盖 DSH `MarkdownText` 的 `inline-flex` 芯片与 `0.875em/1em !important`，长命令自然行内折行且不再在灰底任务书卡片上叠一层药丸框（围栏代码块与助手正文回复不变）。

[1.3.3]: https://github.com/Tureen/dsh-acp-resume/compare/v1.3.2...v1.3.3

## [1.3.2] - 2026-12-07

### 修了
- **设置入口只保留一处——第三方插件不再出现在「内置插件配置」里;详情页配置分两段默认收起**:撤掉误占官方内置插件分组的 `plugins.item` 注册,所有设置入口(左侧栏「插件 → 已安装插件 → dsh-acp-resume」、右侧栏「前往插件设置 ↗」、全宽监控台「插件设置 ↗」)统一落到插件详情页的 `plugins.bundle.config`;详情页配置用官方 `DisclosureRow` 拆成「ACP 会话配置」与「Dispatcher 预设与提示词」两段默认收起并在标题旁展示一句话现状摘要(如默认后端、roles 状态、工具开启数与提示词状态),首屏完整保留 DSH 自带的「包含的组件 / 版本 / 来源信息」。

[1.3.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.3.1...v1.3.2

## [1.3.1] - 2026-12-07

### 修了
- **主对话派工卡字号统一与结构对齐 DSH 工具行**:修复派工卡任务摘要漏设字号导致继承正文阶、比前缀偏大的问题,整行(动词、对象、任务摘要、失败态与「查看 ↗」)统一到 DSH 次阶字号与 24px 行高;标题位置只放固定短动词(「派给」/「正在派工」/「工作流」),对象名加限宽与末尾省略(悬停看完整名、长自定义标签不拆词),经 2×2 圆点接占满剩余宽度的任务首行。

### 改了
- **会话结束后详情页不再变样式,历史固定收顶上一行**:运行中与刚结束的最新轮共用同一套焦点轮骨架,轮结算时原地定格状态与耗时、保留用户当前的指令展开/收起状态(不再自动炸开顶走正文)并用最后一帧内存块原地兜底至落盘加载完成,去掉冗余的「答复 [复制]」横栏与底部「收起全文」;顶部「更早的 N 条记录」在运行中与结束后位置不动,点开后的历史折叠卡瘦身为纯扫视两行(不嵌指令灰框、不显示「全文 · N 行」);对齐 DSH 主对话 `TurnProcessNodeView`,已完成的焦点轮与历史轮自动将过程(思考与工具调用)折叠为正文上方的一行「✦ 已调用工具」/「已思考」(正文、计划与用量保持外显,异常轮与用户在运行中手动展开过的工具卡保持展开不违背操作)。主区监控台同步生效。

[1.3.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.3.0...v1.3.1

## [1.3.0] - 2026-12-07

### 改了
- **列表页新增「正在进行」置顶区**:打破团队派工与自由会话的分区壁垒,任何正在运行(或 24 小时内报错待处理)的会话与工作流无条件排在列表最顶部,不再被历史已释放角色或旧工作流挤出首屏。
- **已释放团队角色统一归入底部「已释放」折叠组**:进程已释放且无未处理错误的团队角色离开「团队派工」区,与已释放自由会话合并折叠在面板底部的「已释放 (N)」组里并保留角色名标签;「团队派工」区专注派工与当前活跃角色(在途任务占屏且未派空闲角色超过 2 个时默认折叠成「空闲角色 (N)」)。
- **列表卡片与顶栏统计瘦身**:移除卡片上单独占一行的「已释放」文字与冗余元数据行,在途卡与空闲/已结束卡均收紧为紧凑两行(首行状态、名称、标签与耗时/时间,次行单行摘要或结论);顶部统计合并为单行并省略零值计数(如 `1 进行中 · 107 已释放`),本会话/总条数移至悬停提示。
- **「仅此会话设置」迁至会话详情页**:从右侧栏列表卡片移出单会话模型/思考强度折叠项,改放到详情页固定顶栏下方(展开可切换,收起时内联显示当前模型与强度);列表卡片专注扫视与跳转,全宽只读监控台保持零写操作不挂载该控件。
- **工作流区已结束记录默认折叠**:正在运行的工作流随「正在进行」置顶,已结束工作流默认收拢为一行「近期工作流 (N)」,按需点开查看步骤与成员跳转。
- **主区监控台左列默认折叠已释放会话**:全宽监控台左列将运行中与活跃空闲会话置顶展示,已释放会话默认折叠在左列底部的「已释放 (N)」分组下。
- **详情页三个状态组件轻量化**:上下文压缩分割条对齐 DSH 主对话的 24px 左对齐折叠行与 22px 缩进正文;上下文窗口用量条去边框去底色改为透明尾行;任务计划面板去掉卡片外框改为轻盈左侧细竖线,降低视觉噪音。

[1.3.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.2.2...v1.3.0

## [1.2.2] - 2026-12-07

### 改了
- **派工指令按任务书呈现**:详情页的在途与历史指令撤掉蓝底聊天气泡,改用低饱和中性任务书块(带顶部「指令」标签与复制/收起操作),去掉指令区内行内 `<code>` 的灰底药丸(围栏代码块仍走代码卡片);保守识别 `对象:` / `基线:` / `分支:` / `门禁:` / `MR 到:` / `回执:` 等结构化键值行渲成字段清单(普通一句话指令不误伤,原样走轻量 Markdown);收起摘要按词边界截断不再砍半个 commit hash,超长指令展开后支持「展开全文」。
- **流式内容排版对齐 DSH 主对话**:正文 Markdown 恢复官方主阶字号与自然段距,正文与过程块之间留出 12px 呼吸距;思考块与工具卡折叠行统一用官方 2×2 圆点分隔与次级 sans 摘要,思考摘要去 80 字硬截、展开走官方 `compact` 样式与 22px 缩进;已完成的工具卡不再铺一列绿「完成」标签(仅标异常、未结束与在途),折叠态路径按会话工作区相对化并把用户目录缩写为 `~/`。
- **插件设置改为一步直达链接**:在插件详情页注册 `plugins.bundle.config`,所有设置外链统一跳至 `dsh-acp-resume` 详情配置页而不再停在插件总表;主区监控台顶栏提供「插件设置 ↗」(主区切主区无侧栏缩放),右侧栏仅在「后端状态」区块底行提供低权重外链「前往插件设置 ↗」(顶栏不放齿轮)。

### 修了
- **去掉在途工作区里像静态标签的「实时输出」按钮**:移除 0.9.x 时代遗留的居中灰字切换按钮及其收起路径,看历史直接点顶部「更早的 N 条记录」;切页签、隐藏侧栏、卸载与离屏三道断流保护完整保留。

[1.2.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.2.1...v1.2.2

## [1.2.1] - 2026-12-07

### 修了
- **运行中的轮独占右侧栏,历史轮收成顶上一行;实时跟随不再滚到历史末尾**:在途且实时输出展开时,全部历史轮次收拢到顶部折叠行(默认收起、按需点开),当前运行中的轮撑满下方视口,不再被底部历史列表动态挤占,自动跟随也始终落在实时输出末尾。轮结束后自动恢复历史列表并置顶展开本轮;手动收起实时输出时历史列表同样恢复。主区监控台同步生效。
- **工具卡片折叠标题不再出现行内横向滚动条**:命令行工具卡折叠时改用末尾省略号截断(悬停显示完整命令),不再在每张折叠卡的标题行出现横向滚动条或把命令生硬截在中间;展开卡片后在正文里保留完整可横向滚动的命令视图。

### 改了
- **移除右侧栏右上角的重复设置齿轮**:插件设置已迁至左侧栏「插件」设置页(与官方子代理并排);在右侧栏点齿轮跳主区插件页会触发宿主自动收起右侧栏,现移除这处重复入口。

[1.2.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.2.0...v1.2.1

## [1.2.0] - 2026-12-06

### 加了
- **左侧栏「ACP」图标 → 全宽只读监控台**：点开即可在主区全宽一处查看所有 DSH 会话的 ACP 实时情况（左列运行中优先、右栏全宽实时输出 / 思考 / 工具 / diff / 计划 / 用量与历史记录）；顶栏可一键「回所属对话 ↗」跳回对应主会话。纯只读，不放释放/删除等写操作，切走即断流。
- **工作流可指定工作区**：调用 `acp_workflow` 时可带可选的 `cwd`（绝对路径），本次运行的并行成员与合并角色共用这个工作目录；若某个角色已绑定在别的目录，该成员会按冲突报错、不动原会话。

[1.2.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.1.1...v1.2.0

## [1.1.1] - 2026-12-05

### 加了
- **按角色派工时可以指定工作区**:一个任务一个工作区目录的用法,不用再把每个目录写进团队文件。模型派给某个角色时可以带上 `cwd`(绝对路径),这个角色在本会话里第一次建会话时就在那个目录里干活,之后续聊、重连都在那里。角色已经在别的目录有会话时,再传另一个目录会直接报错说明两个路径(不会悄悄用旧目录);要换目录,先按角色释放这个角色(它会解除绑定),下次派工就在新目录建会话。没传 `cwd` 时和以前一样用团队文件里的配置。按会话编号(chatId)续聊不能改目录,那需要新建会话。

[1.1.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.1.0...v1.1.1

## [1.1.0] - 2026-12-04

派工结果直接出现在主对话里,点一下就能看到那个 ACP 会话。

### 加了
- **派工卡**:模型把任务派给某个角色(或会话、工作流)后,主对话里不再是一行带一串编号的英文回执,而是一张单行卡片——派给谁、任务第一行,和一个「查看 ↗」按钮,点开右侧栏里那个会话的详情;工作流的卡片打开 ACP 会话列表。卡片只记录这次派工,不显示会话现在的运行状态;会话记录被删除后按钮变灰。

- **插件设置迁到官方「插件」设置页**(与官方子代理并排):右侧栏的齿轮改为跳转,不再在侧栏里展开一张大表单。
### 改了
- **右侧栏的「释放」在会话运行中改叫「停止本轮」**,详情页标题栏也有停止按钮,点两次确认、不弹窗;后台做的就是停下这一轮并释放进程,记录保留,下次发送自动接上。
- **后台任务里分得清不同团队的同名角色**:DSH 顶栏「后台任务」列表里,派给非默认团队角色的任务显示为「[团队名] 角色名: 任务首行」。

[1.1.0]: https://github.com/Tureen/dsh-acp-resume/compare/v1.0.1...v1.1.0


## [1.0.2] - 2026-12-06

通用返工与编排事件补全。

### 加了
- **通用返工**:`acp_workflow_resume(action="rework", targetStep=...)` 对模板任何步骤成立。从目标步截断已完成结果、`attempts[step]` 递增、把打回原因注入该步 prompt,只重跑该步及下游,更早步骤保留;发出 `workflow.rework` 事件(带 `target_step` / `attempt` / `reason` / `supplement`)。检查点新增 `rework` / `attempts` 字段,跨挂起存活。

### 改了
- `workflow.started` 事件携带全量 `plan`(每个 role 一项,含 step_id / step_key / title / meta),供面板显示尚未执行的步骤。
- `workflow.suspended` / `workflow.resumed` / reject 等手工 emit 的事件补齐 `checkpoint.meta`。

[1.0.2]: https://github.com/Tureen/dsh-acp-resume/compare/v1.0.1...v1.0.2

## [1.0.1] - 2026-12-04

详情页去掉多层定高小框,改为单层滚动的自然文档流,并补齐官方组件对齐。

### 加了
- **`acp_chat_stop` 工具**:立即停掉某个会话正在执行的一轮(同步发送、后台任务、其他会话或工作流发起的都行)。进程随之释放、会话记录保留,下次发送自动重连;后台任务里的那一轮被停后,任务结束为「已终止」。没有在途轮时返回 `stopped: false`,不报错。
- **思考过程收起后显示耗时**:收起的思考块在一行预览后标出这段思考用了多久;旧记录和还在思考中的块不显示。

### 改了
- **单滚文档流**:详情页的实时输出、计划清单、用户指令、思考过程、工具卡片与 diff 全部在同一页自然铺开,不再在固定高度小框里套娃滚动(仅终端输出保留内部滚动,侧栏列表与折叠预览不变)。
- **头尾行折叠**:超长 diff 资源和原始文本不再关进滚动框,改为显示头尾各 8 行并在中间折叠,点开后整段铺满阅读。
- **打开运行中会话即看实时输出**:从列表点进正在运行的会话详情页签时直接展开实时流,不再需要先点一次展开;手动收起或切走页签后照常停流。
- **思考过程在它结束后自动收起**(之前要等到正文开始),收起后可点开。
- **官方组件对齐**:用户指令改用官方消息气泡,命令行工具卡用官方命令文本展示,资源与 diff 路径旁补上文件类型图标。
- 工具截断提示改为中性文案「部分输入或输出已截断」。

### 修了
- 在途输出上滑暂停跟随时,「回到底部 ↓」悬浮在页签右下角,不再遮挡下方的上下文用量条。
- `acp_chat_steer` 的说明和「后端不支持插话」报错不再让模型用 `close` / `job_kill` 停轮,改为指向 `acp_chat_stop`。
- **在途流式输出的渲染开销**:详情页实时输出每次刷新只重绘真正变了的那一块,不再整条时间线全部重绘(40 块的一轮、每帧改 1 块时,工具卡重绘从每帧 40 张降到 1 张);1.0.0 上观察到的渲染进程高 CPU 由此而来。
- 升级后原 ACP Dispatcher 会话在启动窗口期被宿主静默回落成标准模式时,右侧栏顶部现在会明确提示「原为 Dispatcher 模式」并提供一键「切回」按钮(已开始对话无法原位切换时也会给出说明),不再悄悄变模式而无从察觉。

[1.0.1]: https://github.com/Tureen/dsh-acp-resume/compare/v1.0.0...v1.0.1

## [1.0.0] - 2026-12-04

右侧栏的会话详情从「只有文字」变成**ACP 会话的编辑器级查看器**:它现在能看到后端在一轮里做的每件事,不只最后的答复。

### 加了
- **思考过程**单独成块(灰字、左侧细竖线)。在途时展开让你看它正在想什么;正文一开始就自动收起,不抢位置;点一下随时能再看。历史轮默认收起。
- **工具调用卡片**:折叠时一行——类型图标、标题、状态(等待 / 进行中 / 完成 / 失败)、耗时。点开看输入(结构化 JSON 树)、输出内容。只有输出为空时才显示原始返回。
- **文件改动**用官方 diff 视图内嵌显示(带语法高亮、超过 16 行自动折叠),不再是纯文本。
- **终端命令**的输出用官方终端块显示。
- **图片**在途显示缩略图,点开放大;历史记录里显示「[图片,未保存] N KB」(不保存图片数据,只记类型和大小)。
- **计划清单**(后端支持时):按后端给的顺序列出,优先级用标签标出,各项带状态点。
- **上下文用量**:一行显示已用 / 窗口大小和剩余百分比,和后端额度条是两回事。
- **压缩摘要**:上下文被压缩时,时间线上出现一条居中分割条,点开看摘要。
- **Codex 会话**同样享受以上所有:推理过程 → 思考块,命令 / 文件修改 / MCP 调用 → 工具卡,token 用量 → 用量条。
- 后端通过 `session_info_update` 报告的会话标题,优先于首轮文本作为卡片标题。

### 改了
- 历史轮按结构化块渲染(展开某一轮时按需从日志取,不拖慢列表)。**0.9.1 之前记录的轮没有块数据,照旧显示纯文本**;新版本写下的一轮里,最终答复不会被大段工具输出挤出记录(预留了位置)。
- 单个工具调用的内容最多保留末尾 16K 字符,原始输入/输出里的长字符串最多 4K、图片数据只留引用,超出标「已截断」;历史里的最终答复保留开头(与「复制回答」一致)。

### 内部
- 协议无关的事件模型(ACP 15 种 update + Codex 9 类通知映射到同一套),为后续接入其他后端铺路。
- 握手声明 `plan` / `compaction` 能力;注意后端不一定回报这两项能力(真机 kiro-cli 3.8.2 不报),所以相关区块按**实际收到的内容**显示,不按能力开关。

[1.0.0]: https://github.com/Tureen/dsh-acp-resume/compare/v0.9.1...v1.0.0
[0.9.1]: https://github.com/Tureen/dsh-acp-resume/compare/v0.9.0...v0.9.1
## [0.9.1] - 2026-12-04

### 内部(使用上没有变化)
- 为侧栏后续显示思考过程、工具调用、文件改动和计划做数据准备:在途输出与轮日志现在按顺序记录这些内容,详情页暂时仍只显示文字。
- 轮日志不保存图片、音频等二进制内容,只记类型和大小;单条记录里的这部分内容控制在 128 KiB 以内。
- 每次工具调用记下开始和结束时间;单个工具调用的输出最多保留最后 16K 字符,避免一次大输出把后面的内容挤出记录。
- 旧的轮日志照常可读。

## [0.9.0] - 2026-12-02

### 加了
- **一个工作区可以有多套团队**。原有的 `.agents/acp-team.yml` 继续是默认队;新增 `.agents/acp-teams/<名字>.yml` 放其他队。只有一个队时什么都不变。
- **侧栏团队区加切换器**(团队区标题右侧的菜单)。只在有 ≥2 个队时出现;每个队显示「已派 N · 运行中 M」。模型不能切队,只用户在侧栏切。
- 重启后自动回到你最近用过的队(按该会话已派角色的活跃时间推导),不会出现「角色卡不见了」。
- 两套队可以都有 `reviewer`,互不冲突。
- 一个队文件写坏只影响它自己,其他队照常工作,坏文件有单独提示。
- `acp_team_list` 在多团队时首行标 `active team: <id>`、末行列出其他队;单团队输出**逐字不变**。

### 改了
- 团队卡悬停显示队名与 owner 短标识。

## [0.8.3] - 2026-12-02

### 加了
- 详情页签与卡片悬停显示 `owner <8 位>`(去掉 `session-` 前缀)。多个 DSH 会话各派了同名角色时,能分清哪个是谁的。

### 内部(对单团队工作区零变化)
- 多团队的配置发现、花名册 `team` 维度、重启推导——宿主侧就位,切换器与工具适配在 0.9.0。

## [0.8.2] - 2026-12-02

### 改了
- **列表区的运行中状态点改为静止**,转圈的 loader 只保留在详情页(用户正盯着流式输出的地方)。「已运行 N 秒」照常每秒跳。
- 为什么:每个运行中会话一个 CSS 动画 loader,6 个同时转约等于 100% 单核(renderer + gpu-process + WindowServer 合计)。
- 实现细节:用 `animation: none` 而不是 `animation-play-state: paused`——官方 loader 挂载时把动画 `startTime` 设为 0,在已暂停的祖先下会把动画切回运行,paused 不生效。

## [0.8.1] - 2026-12-02

### 改了
- 列表卡、团队卡、工作流区块在**页签隐藏或滚出视口**时停掉运行中动画(D55)。
- 顺带修了一个假前提:D49 的暂停 CSS 只在详情页渲染,只开侧栏不开详情页时规则根本不在文档里——现在列表面板自己也注入一次。
- 工作区团队文件新增「性能分析师」角色(只影响本仓库的 `.agents/acp-team.yml`)。

## [0.8.0] - 2026-12-01

### 加了
- **远端会话清理**:面板 `⋯` 菜单新增「删除(含远端会话)」——释放进程、删远端会话、删本地记录一步完成;任一步失败则本地记录全部保留。只在后端声明 `session/delete` 时出现(kiro-cli 3.8.0 有,agy 没有)。模型工具 `acp_chat_close` **不会**删远端——不可逆操作只留给用户。
- 确认后提示区分「已删除,远端会话一并删除」与「远端会话本来已不存在」。

### 修了
- **同名 label 冒充团队角色**:`acp_chat_start(label: "reviewer")` 起的会话不是团队成员(没进花名册),团队卡却显示「空闲·等待派工」,看起来像 bug。现在 `label` 与 `role` 的工具说明互相指明「派角色用 role、label 不是绑定」;团队区未供给卡在存在同名独立会话时明说「它不是团队成员」。

### 改了
- CLI 版本范围**取消上限**(0.7.14 起):kiro-cli / codex / agy 只留下限,用户升级 CLI 不再被标「未验证」。唯一保留的上界是 Kiro V2 的 2.x 窗口(`<2.38.0`)。
- `acp_chat_list` 对 kiro-cli 正确显示 `steer supported`(0.7.12 起)。
- 往在途会话调 `send` 被拒时,错误与 `send` 的说明都指向 `acp_chat_steer`(0.7.13 起)。

## [0.7.14] - 2026-12-01

### 改了
- CLI 版本范围取消上限(见上)。kiro-cli 3.7.0 / 3.8.0 真机重验:握手、`effortLevel` 五档、重连保留强度、私有 `_session/steer`、`set_model` 均未变;3.8.0 模型选项从 1 个扩到 20 个,面板下拉自动列出。

## [0.7.13] - 2026-11-30

### 修了
- 模型往在途会话发消息被拒后不知道该用 steer:`send` 的两个描述版本与池层拒绝文案都说明「要往在途轮插话用 steer」。

## [0.7.12] - 2026-11-30

### 修了
- `acp_chat_list` 对 kiro-cli 显示 `steer unknown` 而非 `supported`——能力位判定只认 agy。现在 kiro-cli → `supported`。

## [0.7.11] - 2026-11-30

### 加了
- 失败分类新增 `upstream-unavailable`:后端上游在轮次开始前就不可用(实发 `-32603` + `start turn:`),面板橙色标注「上游暂不可用」,指引「可以安全重发或切换后端」。

## [0.7.10] - 2026-11-30

### 改了
- 解释器包装的后端(如 `node lingee-cli.js acp`)版本探测改为 `[interpreter, script, --version']`,不再退回裸解释器版本。
- `prompt()` 的错误分类细分为 `protocol` / `schema` / `transport`,不再把协议级 `-32603` 误归为传输错误。



[0.1.16]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.16

## [0.7.9] - 2026-11-27

- D51 agy 中途插话（`prompt-handoff`）与列表 steer 能力标注:`src/connection.ts` 新增 `steerMode`（`'ext'` / `'prompt-handoff'` / `'unsupported'`）与 `prompt()` 代次接力（忽略旧代次 `end_turn`、150ms 受理窗口、5 类边界）；`src/backend-compatibility.ts` + `src/backend-readiness.ts` + `src/index.ts` 复用启动检测版本做 `agy >= 1.5.0` 门禁（零新增探针）；`src/pool.ts` 内存投影三态 `steer`（不落注册表）；`src/tools.ts` 列表输出 `steer` 字段与中性化 steer 说明；更新 D6/D19/D51、`docs/LESSONS.md` 与随包文档

- 团队派工视图可发现——已定义角色未派工显示空闲卡、未定义角色显示 .agents/acp-team.yml 引导;teamRoles 只读 Remote 随列表同频读取,零新增存储

- 支持 agy prompt-handoff 中途插话与列表 steer 能力标注 (D51, 0.7.9

- 实时流在 remote.acpResume 作用域内打开并经真实 Gateway 加载生产入口回归；修正 steer 工具中性文案

## [0.7.7] - 2026-11-27

- D50 后端额度耗尽宿主侧识别与面板独立标注:`src/failure-class.ts`（Codex `usageLimitExceeded` 已实发验证 + 通用推断正则待 agy/kiro 样本校准，不回显原文）；`TurnRecord` 可选 `failureKind?: 'quota'`（注册表字节不变）；`acp_chat_send` 固定换后端指引；详情页与 `TeamSection` 橙色竖条 + 橙色「额度耗尽」/「quota used up」Tag，折叠历史计入「需留意」而非「出错」

- 后端额度耗尽宿主侧识别与面板独立标注（D50，0.7.7

## [0.7.6] - 2026-11-27

- D49 详情页滚动容器拆分、层隔离与在途态快照稳定:`ChatDetail` 固定非 sticky 顶栏 + 独立 `isolation: isolate` 滚动区（消顶缝漏字与 `zIndex` 倒挂）、`RunningWorkspace` `contain: layout paint` + `IntersectionObserver`/`tab.visible` 离屏停动画、`.acp-detail-md` 取消代码块二级 sticky；`detail-source`/`chats-source`/`workflows-source` 在途态保快轮询不发重复快照

- 详情页拆出独立隔离滚动区、离屏停动画并稳定在途态快照

## [0.7.5] - 2026-11-27

- D48 后端缺省热更新与已释放会话重连覆盖:顶层 volatile `backendDefaults`（优先于静态配置）+ 侧栏直接编辑/清除/强度校验；已释放会话可读同后端活连接/缓存/未知清单并记内存重连覆盖（不改注册表），重连先应用缺省再应用覆盖；修订 D44

- 实时流从 inject 子作用域捕获的 remote 打开,不再从父作用域 get——DSH 客户端拒绝未 inject 的读取,面板此前显示「实时输出不可用」;补端到端挂载用例与结构性断言

- 缺省模型/强度进设置区——顶层 volatile backendDefaults 热生效、不重建池;已释放会话可记重连覆盖;修复测试夹具与元素定位;

## [0.7.4] - 2026-11-27

- D44 / D46 跨主会话实时读取:watch 与历史共用 chatId 存在性校验；流异常记录控制台原因，主动取消静默

- 修复跨主会话读取实时输出并记录流异常

## [0.7.3] - 2026-11-26

- 右侧栏统一重做:团队派工视图、后端/工作流/会话卡对齐、详情页卡片化与 Markdown 渲染、长会话分组、独立在途区

- 合并修复(D47 Step 6-9 与 Step 3-5 并入 main 后):测试 mock 去重并保留两路各自依赖的渲染;删掉无人使用且形状错误的 useClipboardCopy mock;合并重复的 panel-time 导入;『更早的 N 条记录』改用正则匹配可访问名——官方 DisclosureRow 在 expandOnRowClick 时整行即按钮、无独立 aria-label 按钮,精确名查询在真实组件上不成立

- fixup! 详情六：统一轮次时间与安全 Markdown 正文

- 详情九：按需展开在途工作区并按本轮时间交接日志

- 详情八：长会话按近期与更早日期分组

- 详情七：轮次卡片化并保留选字与单展开交互

- 详情六：统一轮次时间与安全 Markdown 正文

## [0.7.2] - 2026-11-26

- 在 ACP 会话详情按需推送在途输出

## [0.7.1] - 2026-11-26

- 放行 ACP 后台任务期间的 wait_agent

## [0.7.0] - 2026-11-26

- 在 ACP 侧栏通过官方表单热更新配置

- 支持面板按会话切换 ACP 模型与强度并校验操作归属

- 支持热更新后端探测预算，区分检测超时与连接失败

- 升级 schemastery 至 3.19 并记录配置兼容性门槛

## [0.6.1] - 2026-11-26

- 按 agy 模型设置 thought_level，在新建与重连后确认思考强度

- D41：后端卡片显示无会话检测或活跃会话实际报告的模型与强度

- D31：按 3.6.0 的实测证据纳入 Kiro V3 的 3.6 系列

## [0.6.0] - 2026-11-26

- 随包提供全局可发现的 ACP Resume 使用文档，将 Dispatcher 技能加载并入只读文件能力

## [0.5.1] - 2026-11-26

- 为 Dispatcher 增加默认关闭的 skill 发现与加载开关

- D38：支持追加或替换 Dispatcher 调度规则，保留身份和工具指引

- D37：有意修正默认 persona 和夹具，派工显式指定目标绝对路径，避免 Worker 读错仓库

- 文档：说明 Dispatcher 开关的配置位置、重启时机与工具边界

## [0.5.0] - 2026-11-25

- 准备 0.5.0 发布：同步中英文使用说明、市场详情与验收状态

- 发布时允许市场索引单独失败

- D37：独立声明 Dispatcher 预设，按配置选择工具并迁移旧覆盖

- D36：按会话与工具准入注入团队转述规则，补齐派工回执及工具说明

- D35：补测工作流历史手动刷新仅额外读取一次

- D35：面板按宿主能力关闭业务订阅并保留工作流历史

## [0.4.0] - 2026-11-25

- 后端自动检测与零配置接入，发版前收尾

- 列表末行、报错出路与注入措辞随开关拆分调整

- persona 去掉幽灵工具引用与 backend 参数假定;acp_workflow 描述按同步 / 后台分别提 job_output

- 拆分开关——roles(默认 true)管角色能力,workflow 只管 acp_workflow

- Dispatcher persona 加团队协作三句;示例模板补 summary 与共享笔记约定

- 新工具 acp_team_list——角色、职责与实时状态

- 角色首次供给的播种轮前置团队上下文

## [0.3.9] - 2026-11-21

- 会话详情页签密度再平衡——多行预览、异常轮竖条、元信息带 cwd 目录名,版本 0.3.9

## [0.3.8] - 2026-11-20

- README 全面重构

## [0.3.7] - 2026-11-20

- 会话详情页签密度优化(纯展示层

## [0.3.6] - 2026-11-20

- 面板额度改显示剩余百分比

## [0.3.5] - 2026-11-20

- 侧栏「ACP 会话」面板加工作流区块

- 工作流运行日志与运行中跟踪、Remote acpResume/workflows

## [0.3.4] - 2026-11-20

- Codex 后端额度查询——只读读取、缓存、工具 acp_backend_usage、Remote 与面板额度行

## [0.3.3] - 2026-11-20

- D27 三方审核修复 8 项

- 工作区配置未知字段与 merge+parallel 同写一律报错

- releaseRole 先解绑花名册再释放进程

- 配置校验错误原样告诉模型;acp_chat_list 末行列出可用角色与模板

- 回执不再催模型立即结束回复;acp_workflow 描述补结果语义

- permission: ask 下工作流角色与播种轮接入用户确认

- 工作流占位符与参数表防原型污染

## [0.3.2] - 2026-11-20

- acp_workflow 工具描述写明进度记录的位置与读取方式

- 有运行中 acp-chat 任务时也拦 wait_agent,版本 0.3.2

- acp_workflow 与 acp_chat_send 后台回执明确禁止 wait_agent / job_output wait

## [0.3.1] - 2026-11-20

- 角色名支持中文等 Unicode 字符,版本 0.3.1

## [0.3.0] - 2026-11-20

- 版本号 0.2.11 → 0.3.0(D27 工作区工作流组件为全新组件，升 minor

- Config workflow 默认改为 false(opt-in),版本 0.2.11

## [0.2.10] - 2026-11-20

- acp_workflow 写官方 tool-workflow/* 进度记录,版本 0.2.10

## [0.2.9] - 2026-11-20

- acp_workflow 工作流引擎与 steer 的 role 参数

- 工作区角色第一轮——配置层、花名册、自动供给与工具 role 参数,版本 0.2.8

## [0.2.7] - 2026-11-20

- 修复:Dispatcher preset 补上下文压缩组

## [0.2.6] - 2026-11-19

- 面板排序与 UX 精化:在途最前、绿色语义对齐、折叠持久化、时长逐秒

- 面板对齐官方 Team UI——绿色只表示完成、超 6 条才折叠并记住展开、在途时长逐秒走、行只留关键信息

- 面板活跃会话组内排序——在途的排最前，其余按最近活跃降序

## [0.2.5] - 2026-11-19

- DSH peer 跟进 0.2.2-rc.5

- Codex 取消早于 turn/start 回复时补发 turn/interrupt

## [0.2.4] - 2026-11-18

- 面板状态点五态与统计折叠、Dispatcher 汇总框架与模式描述

- Dispatcher persona 加结果汇总判断框架,preset 补 description

- 面板状态点改用官方 StateDot 五态;头部加状态统计，活跃会话超 5 条折叠

## [0.2.3] - 2026-11-18

- 三引擎审查修复两批：协议与池缺陷 4 项、模型体验 4 项

- Dispatcher persona 补调度纪律(派工—等通知—job_output 收结果

- 面板释放在途轮前先确认;卡片摘要在执行中显示当前指令首行

- steer 文案中性化,不提协议方法名与引擎版本;send 后台回执精简为三句

- 默认后端统一用可回传名 default,展示名另立 backendDisplay;list 显示 backend 与运行状态;多后端 start 回执带 backend

- 注册表写失败不再泄漏子进程;ChatRegistry 改为先落盘再更新内存

- load 拒绝收窄——仅协议级会话不存在才降级新会话,原因不明的拒绝保留绑定报错(修订 D6

## [0.2.2] - 2026-11-18

- kiro v3 set_config_option 降级修复

- modelSelect 降级条件扩为 -32601 或 -32603(kiro v3 的 session/set_model 实返 -32603

## [0.2.1] - 2026-11-18

- 侧边栏面板更名「持久会话」→「ACP 会话」(en: Persistent chats → ACP chats

- 0.2.1,modelSelect: session 在 set_model 回 -32601 时降级 session/set_config_option(kiro v3

## [0.2.0] - 2026-11-18

- 0.2.0,README 与 docs/detail 补 ACP Dispatcher 模式章节

- Dispatcher preset 加 present 工具;session_search/goal 来自 base bundle 无需声明

- Dispatcher preset 加 web 工具(轻量查询保留)+ 加描述

- Dispatcher preset 移除重复声明的 dsh-acp-resume,消除 DUPLICATE_PROVIDER

## [0.1.27] - 2026-11-18

- Dispatcher preset 的 dsh-acp-resume 补必填 command 配置

## [0.1.26] - 2026-11-18

- Codex 审批 ask 桥与文档收尾,版本 0.1.26

- D26:新增可选 ACP Dispatcher preset(纯派工模式),文档同步

- 池按协议路由 Codex 后端,Config 扩展与 mock-codex-server

- Codex app-server 连接层与决策立项

## [0.1.25] - 2026-11-18

- 面板状态点区分进行中与空闲

- 面板后端徽标显示真实引擎名

## [0.1.24] - 2026-11-18

- modelSelect 会话级模型选择

## [0.1.23] - 2026-11-18

_(无对使用者可见的变化记录;见提交历史)_

## [0.1.22] - 2026-11-17

- 收紧 D20 会话可见性

## [0.1.21] - 2026-11-17

- D24 多后端基础与协议归一

- ci: 市场索引生成器步骤加瞬态失败重试

## [0.1.20] - 2026-11-17

- 面板显示进行中轮

## [0.1.19] - 2026-11-17

_(无对使用者可见的变化记录;见提交历史)_

## [0.1.18] - 2026-11-09

- 优先进程启动失败分类

- 增加交互权限确认与启动指引

- CI:索引再生前等待 npm 注册表传播;索引收录 0.1.17

## [0.1.17] - 2026-11-09

- D6 连续失败后新建会话

- CI 与市场:npm trusted publishing 发布工作流、Discover 市场索引

## [0.1.16] - 2026-11-09

- 发布前清理:去个人路径、对齐过期文档、补 .gitignore

- 文档:新增完整英文 README,精炼 package.json description

- 发布准备(第二批 2b):补 LICENSE、repository/bugs/homepage/author

- agentEngine 支持 none 关闭追加 --agent-engine,文案如实说明通用性与 permission 双默认

- 发布准备(第一批):locale 与图标、engines.dsh、去 sourcemap、README 安装说明

- 版本 0.1.16:D22 文案重构

[0.9.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.9.0
[0.8.3]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.8.3
[0.8.2]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.8.2
[0.8.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.8.1
[0.8.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.8.0
[0.7.14]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.14
[0.7.13]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.13
[0.7.12]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.12
[0.7.11]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.11
[0.7.10]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.10
[0.7.9]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.9
[0.7.7]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.7
[0.7.6]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.6
[0.7.5]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.5
[0.7.4]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.4
[0.7.3]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.3
[0.7.2]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.2
[0.7.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.1
[0.7.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.7.0
[0.6.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.6.1
[0.6.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.6.0
[0.5.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.5.1
[0.5.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.5.0
[0.4.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.4.0
[0.3.9]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.9
[0.3.8]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.8
[0.3.7]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.7
[0.3.6]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.6
[0.3.5]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.5
[0.3.4]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.4
[0.3.3]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.3
[0.3.2]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.2
[0.3.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.1
[0.3.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.3.0
[0.2.10]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.10
[0.2.9]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.9
[0.2.7]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.7
[0.2.6]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.6
[0.2.5]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.5
[0.2.4]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.4
[0.2.3]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.3
[0.2.2]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.2
[0.2.1]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.1
[0.2.0]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.2.0
[0.1.27]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.27
[0.1.26]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.26
[0.1.25]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.25
[0.1.24]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.24
[0.1.23]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.23
[0.1.22]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.22
[0.1.21]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.21
[0.1.20]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.20
[0.1.19]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.19
[0.1.18]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.18
[0.1.17]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.17
[0.1.16]: https://github.com/Tureen/dsh-acp-resume/releases/tag/v0.1.16
