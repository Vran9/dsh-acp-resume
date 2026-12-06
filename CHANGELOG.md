# 更新日志

本文件记录每个版本对使用者可见的变化。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),版本号遵循语义化版本。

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
