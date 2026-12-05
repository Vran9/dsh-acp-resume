# AGENTS.md

dsh-acp-resume 是 DeepSeek Harness 的可续聊 ACP 子代理后端:`@deepseek-ai/dsh-subagent-acp@0.2.2-rc.3` 的独立兄弟包,完整保留官方 one-shot(一次性)委派行为(仅 D11 明载的 ask 权限决策与 ENOENT 指引例外),新增持久会话池——进程保活、远端会话号落盘、进程死后经 `session/load` 重连。改架构前读 [DESIGN.md](DESIGN.md);决策按编号引用 [DECISIONS.md](DECISIONS.md);当前进度与验收状态见 [IMPLEMENTATION-PLAN.md](IMPLEMENTATION-PLAN.md);**动手前先读 [docs/LESSONS.md](docs/LESSONS.md)**——按主题索引的宿主约束、测试边界、并行合并与发布踩坑,每条带「违反会怎样」与证据。

## 基线与隔离(硬约束)

- DSH peer 依赖全部 `~0.2.2-rc.5`、Cordis peer `~4.1.0`(D2,2026-11-19 随 App 升 rc.5);`src/run.ts` 的 one-shot 基线仍对照 `dsh-subagent-acp@0.2.2-rc.3`(rc.5 的官方 `run.ts` 与之逐字相同);DSH App 升级时同步重装 peer 并跑全量回归。
- 本包 provider 注册名 `acp-resume`,永不触碰官方 `acp` provider 与现有 kiro 链路(D1)。
- `src/run.ts` 保持官方源码逐字基线，只有 D11 明确记录的 `permission: ask` 权限决策器和 ENOENT 固定指引例外；禁止为消重而重构。`src/connection.ts` 是池专用姊妹实现,约 200 行受控重复是刻意选择,不是待清理债务。
- 42 个官方协议面用例是 one-shot 行为的不回归门槛;真实子进程类 24 例依赖官方 checkout 的 `spawn.ts`(npm 分发包不含),checkout 在场时运行、缺席时自动跳过(D8),跳过属预期,不是待修缺陷。
- 官方源码只读对照:`<官方 checkout>`(默认按 `~/Developer/open-source-projects/deepseek-harness` 探测,可用环境变量 `DSH_OFFICIAL_CHECKOUT` 覆盖),pin `ff6db9df9f37db545e8b124b9043269f17256a34`(master 的 0.2.2-rc.3 状态)。

## Repository layout

```
src/
  index.ts       插件入口:Config(全字段见 README「配置」;`roles` 默认 true、`workflow` 默认 false,`roles: false` + `workflow: true` 加载即报错,D33)+ provider 与工具注册；按命令识别 ACP 强度项并校验档位(D40)
  settings-rules.ts D45/D48:共享前置校验文案与后端强度值域/优先级解析。主 Config 的 defaultBackend、roles、workflow、allowChatJobWait、allowUnverifiedBackends、idleTimeoutMs、probeTimeoutMs、backendDefaults 为 volatile。工具注册子作用域独立于 ACP 池。
  backend-compatibility.ts D31/D51/D52:CLI 版本范围(**只有下限、不设上限**——下限是实测版本,用户升级 CLI 不该被标未验证;唯一例外是 Kiro V2 的 2.x 窗口 <2.38.0)、自定义 CLI 单行版本解析与 `backendSteerModeFor`(kiro-cli → ext 无版本门、agy ≥1.5.0 → prompt-handoff、其余 unknown)；`pnpm check:compatibility` 校验生成文档
  backend-status.ts / backend-readiness.ts / backend-verification.ts D31/D41/D43/D52:子作用域在每轮检测读取 volatile 超时预算；区分超时与握手失败；`versionProbeArgv` 对解释器包装后端探 `[interpreter, script, '--version']` 绝不退回裸解释器版本。共享状态、启动版本探测、无会话验证与派工准入；模型与强度的探测报告独立于派工选择
  command-not-found.ts 固定 ENOENT 判断与模型侧行动指引(不回显用户配置)
  failure-class.ts D50:宿主侧失败分类(纯函数;`quota` 与 `upstream-unavailable`——后者只认实发 `-32603`+`start turn:` 与预留结构化 `data`,不写泛化 503 正则;不回显原文)
  permission-request.ts `permission: ask` 的 ACP→宿主用户确认映射与 fail-closed 取消
  run.ts         官方 one-shot 驱动(D11 窄例外:ask 权限决策器与 ENOENT 指引;勿重构)
  connection.ts  连接原语:openNew / openLoad({sessionId, cwd, mcpServers:[]})/ prompt(第 5 个可选参数 `onEvent` 收结构化事件,经导出的 `acpTurnEvent` 映射,早于 `onText`;ACP v1 的 `null` 映射为未报告,D58;细分 `protocol`/`schema`/`transport` 安全诊断,D52)/ steer(默认 `_session/steer`、agy>=1.5.0 走 `prompt-handoff` 代次接力、`<1.5.0` 为 `unsupported`,D51)/ dispose;
                 `initialize` 统一声明 `ACP_CLIENT_CAPABILITIES` (`{ plan: {}, session: { compaction: {} } }`,D58 Step 4),挂 `agentCapabilities` 并轮内/轮外观察 `session_info_update` 暴露 `sessionTitle`;
                 入站 `validateSessionUpdate` 过滤未知/残缺 `session/update` 防 SDK 泄露原始载荷(D52);
                 `modelSelect: session` 时开会话后应用 sessionModel(set_model,回退 set_config_option(model))
                 与 sessionEffort：Kiro effortLevel 核对并有限重试(D34)，agy thought_level 新建/重连各设一次并核对(D40)
  openAcpAdmin  D54(同在 connection.ts):只握手、`permission: 'reject'`、不分配会话,暴露 listSessions(cwd)/deleteSession(id);所有握手中记录 `remoteDelete: 'supported'`(声明了 session/delete 才有)与 `agentCapabilities`(D58 Step 4)
  codex-approval.ts Codex 审批策略与 ask 桥(D25;复用 userQuestionPermissionResolver,fail-closed 回 cancel)
  connection-codex.ts Codex app-server 私有协议连接层(D25;与 AcpConnection 同形状,自带 JSON-RPC 行传输,不用 ACP SDK)
  chat-options.ts / acp-reported-settings.ts D41/D44:会话可选模型和强度的只读结构及解析；从 ACP 回复与配置更新读取后端报告的模型、展示名和强度
  turn-events.ts   D58:协议无关的 `TurnEvent` 判别联合(seq 每轮从 1)与 `TurnTimeline` 折叠(相邻文本拼接、`tool_update` 按 `toolCallId` 原位合并、`content`/`locations` 整体替换、计划整体替换与按 planId 移除、用量保留原始最新值、压缩摘要替换与分块追加、内存上限);`tool` 块带 `startedAt`/`endedAt`(epoch ms);`thought` 块同样带可选 `startedAt`/`endedAt`,下一个块新建时或 `settle(at)` 结算时结束(D59);`content` 入块限 16K 字符(`capToolContent`,字符串留尾部),`rawInput`/`rawOutput` 经 `capRawValue` 按字段限 4K(图片/blob 换引用,整体 >16K 折叠);`TextTruncation = true | 'head' | 'tail'`(时间线留尾、日志留头);`deliverEvent` 隔离观察者异常;D62:`snapshot()` 未变块复用上次副本(同进程有效,跨 Gateway 无效)
  live-buffer.ts   D46/D58:有查看者时才存在,引用池的 `TurnTimeline`,`touch()` 后按 150 ms 节流出快照帧(`blocks` + 兼容字段 `text`=所有 text 块拼接的末 64 KiB UTF-8,Step 2 删);共享攒批计时器。
  pool.ts        D54:`remove(chatId, { remote? })` 顺序固定 释放进程→admin 连接 session/list 确认→session/delete→删本地,任一步失败本地全留;`PooledChatInfo.remoteDelete` 内存投影不落盘;D58 Step 4:`session_info_update` 标题内存投影覆盖 `PooledChatInfo.title`,不改 `registry.json`;D46:按当前轮并列观察文本，最后一个订阅者离开即释放缓冲；D44/D48:存活连接的设置与发送互斥，已释放会话支持从同后端活连接/后端内存缓存读取选项并记录内存重连覆盖(不落盘，随 purge 清理)，重连按「有效缺省 → 会话覆盖」顺序应用，新建与重连动态读取 volatile `backendDefaults`；D41 只读投影存活连接的最近设置报告；持久会话池:start/send/steer/stopTurn/close(D59:`stopTurn` 经 `close` 复用从 `release` 抽出的 `cancelInFlight`,无在途轮回 `stopped: false`)、空闲释放、注册表原子落盘、重连与降级;轮结算与重连事件写按轮日志;D27 角色:sendByRole / startForRole / releaseRole 与自动供给
  dispatcher-preset.ts D37/D38:独立全局声明插件；dispatcherTools 六项开关（readOnlyFs 含 skill）控制子行、description 与工具指引，dispatcherPrompt 追加或替换 persona 的调度规则；声明热更新与 ACP 池隔离
  team-prompt.ts D36:在 Dispatcher 实际绑定且本步团队工具可用时注入角色转述规则
  team-config.ts D27/D57:读工作区 .agents/acp-team.yml(向上至多 3 层;D57:另有 `.agents/acp-teams/<name>.yml` 多团队,`findTeamWorkspace` 单锚点、逐文件独立校验坏文件不拖垮、告警按 (path,error) 去重),角色蓝图 + 模板的解析与校验;不可用时 onWarn 并视为无配置
  usage.ts       D28:后端额度统一结构与缓存(5 分钟，失败 1 分钟，过期先回旧值后台刷新、按后端单飞);Codex 只读 account/read + account/rateLimits/read
  roster.ts      D27/D57:按 ownerSessionId 隔离的花名册(角色 → chatId),持久化在注册表 rosters 节;D57:`team?` 可选字段,default 写盘省略、旧记录读作 default;同名角色可跨队并存
  team-view.ts   D47/D57:纯函数团队视图投影(从既有花名册与缓存轮日志派生内存可选 `role?`/`team?`/`latestTurn?`、五态分类排序、按 owner 互斥分流与按 `activeTeam` 过滤;零新存储、零额外磁盘 IO)
  workflow-engine.ts D27:按模板执行工作流(parallel 部分容错/fail_fast、{param}/{stepId}/{stepId_answer} 注入、merge 两模式、step.ask 声明式门控与挂起恢复),无状态;可选观察者
  workflow-checkpoint.ts 挂起工作流的持久化 Checkpoint(`workflows/checkpoints/<runId>.json` 原子写/读/删/列)
  workflow-runtime.ts 工作流侧运行时聚合(AcpEventBus + OutputStore + WorkflowCheckpointStore + 在途 AbortController)
  event-bus.ts    进程内生命周期事件总线(1000 条环形缓冲,13 种标准事件 `workflow.*`/`turn.*`/`sink.test`,支持通配符过滤与 `watch` 实时流)
  event-sinks.ts  异步 Webhook 下发调度器(按 sink 独立队列、过滤、退避重试、`${ENV}` 请求头展开、`includeOutput`/`includeTraceBlocks`/`outputRef` 与最近 200 条投递记录)
  output-store.ts 成员未截断全量输出存储(`workflows/outputs/<runId>/<stepId>__<role>.json` 原子写,默认保留最近 100 次运行)
  workflow-log.ts D29:按会话的工作流运行日志 workflows/<ownerSessionId>.jsonl(run-start + run-end 摘要，不存原文与 params;同 D18 纪律)
  workflow-record.ts D27:向调用会话写官方 tool-workflow/* 四种进度记录(仅顶层调用;写失败告警一次后停写)
  turn-log.ts    按轮日志 `turns/<chatId>.jsonl`(追加、截断、裁剪、容错读、删除;写失败只告警,D18);D58 可选 `blocks`(二进制换成 `*-ref`)/`blocksTruncated`/`plan`/`usage`,块按序装入至整行 128 KiB,纯文本且等于 `output` 的轮不存块
  panel.ts       D46:watch 是按 chatId 存在性校验的只读 Remote 流，支持取消。D44:close/purge/chatOptions/setChatModel/setChatEffort 核对 seat sessionId 与 owner;D54:`purge(chatId, sessionId, remote?)` 第三参数可选,旧客户端行为不变;D57:新增 `teamState(sessionId)` / `setTeam(sessionId, teamId)`(走 D44 `requireSessionId`)并保留旧 `teamRoles`;D60:新增 `presetStatus(sessionId)` / `restoreDispatcher(sessionId)` 检出启动窗口期 Dispatcher 回落并复用 DSH `agentPresets.select` 一键切回。面板 host 半:`acpResume/list|close|purge|turns|turn|usage|workflows|workflowRun|workflowOutput|resumeWorkflow|cancelWorkflow|watchEvents|sinks|deliveries|testSink|retryDelivery|backends|checkBackends|teamRoles|teamState|setTeam|presetStatus|restoreDispatcher`；状态只读，手动重查复用启动检测(D31)；另有独立的 `acpResumeInfo/features` 返回开关和创建工具名(D35)，关闭持久会话时仍可读
  preset-fallback.ts D60:纯函数 `detectPresetFallback` + 宿主读/切回封装,识别 `restoreBlank` 回落(投影分歧或日志从 `acp-dispatcher` 切到默认 preset)并复用 `agentPresets.select` 一键切回,不自动切换
- `src/client/panel-time.ts` / `panel-chrome.tsx`（D47/D55）：全侧栏共享纯时间/耗时格式化与共享视觉原语（左侧 3px 状态竖条四态、10px 卡片外壳、引用稳定 `useMarkdownLabels`、`cleanPreview` 与官方组件再导出）；`useInView` 不传 root 的离屏判断，配合 `MarkdownCompactStyle` 里的 `[data-detail-offscreen]` 暂停规则（列表面板自己注入，不依赖详情页在场）；`shortOwner` 给详情页与卡片悬停的 owner 短标识（去 `session-` 前缀后 8 位，D20 2026-12-02 修订）；D56 的 `[data-dot-still] * { animation: none }` 也在这段 CSS 里，**必须是 `animation: none`，不能改成 `animation-play-state: paused`**（官方 StateDot 挂载时设 `startTime`，在已暂停的祖先下会把动画切回运行且此后不再受 play-state 控制）。
- `src/client/features-source.ts` / `PanelFeatureGate.tsx`（D35）：列表、详情正文和标题共享连接级能力查询，关闭时均不订阅业务数据源。工作流关闭时 `workflows-source.ts` 只在区块打开或手动刷新时读取历史。
- `src/client/ProfileSettings.tsx`（D45/D47/D48）：两个官方 ConfigForm、逐字段保存，官方 `Switch`/`Input`/`Tag`/`Modal(tone="warning")` 控件与首次写回确认；含各后端 `backendDefaults` 直接编辑、自动发现标注、保存前强度校验与清除回落。
- `src/client/detail-markdown.tsx`（D47）：官方 Markdown 正文与清洗预览，复用共享 labels 和紧凑段距。
- `src/client/live-source.ts`（D46）：仅展开的可见详情正文共享一条流，切走即取消，轮结束刷新原有详情数据源。

- `src/client/ChatSettings.tsx`（D44/D47/D48）：官方 `DisclosureRow` 展开时读取单会话选项（含已释放会话），改完刷新；拆分运行中/已释放可改/清单未知/活跃空闲/Codex 五类提示；旧宿主签名不符提示重启。
- `src/client/TeamSection.tsx`（D47/D55/D57）：团队派工视图，每角色一张三层卡，按进行中/出错/取消/完成/空闲排序，点击直达详情，`⋯` 菜单释放/删除，与自由会话互斥分流；D57 在 `SectionHeading` aside 位放官方 `Menu` + ghost `Button` 团队切换器（零过渡动画，`<2` 队隐藏，无默认且 ≥2 队强制显示，菜单标各队已派/运行数，卡片悬停带队名与短 owner）；角色卡与列表卡、工作流区块一样在页签隐藏或滚出视口时标 `data-detail-offscreen` 停动画；运行中的点挂 `data-dot-still` 静止(D56)，列表区不再有转动的 loader，只有详情页保留。
- `src/client/turn-blocks.tsx`（D58 Step 2 / 1.0.1）：一轮结构化块的编辑器式时间线（文本、尾块 Auto 思考块——仅在途且为时间线尾部时展开，后续任一块到达即收，手动点击优先、历史默认收起、工具调用卡；Step 3 内容项走官方 `DiffBlock` / `TerminalBlock` / `ImageLightbox` / `CodeBlock` / `PathLabel` + 1.0.1 对齐 `CommandText` / `FileTypeIcon`，`*-ref` 与不支持的类型出占位；`diffResource` 与 `raw` 超过 16 行用 `headTailCap` 8+8 头尾行折叠，无定高竖向内滚）；正文只在展开时挂载，不用 `display:none`；只有在途且可见时开官方标题微光；无定时器。D62：帧经 Gateway 以 JSON 到达，`useStableBlocks` 按块身份把结构未变的块换回上一帧对象，块视图全部 `memo`（默认浅比较），`DisclosureRow` 的 `icon` / `collapsedContent` 引用稳定；一帧只改一块只重渲染一块。
- `src/client/ChatDetail.tsx`（D18/D30/D46/D47/D49/D58/1.0.1）：单滚文档流——仅 `[data-detail-scroll]` 一层竖向滚动（撤除 `livePlan`/消息/`[data-live-output]`/`[data-running-full]` 的竖向限高与内滚）；用户消息改用 `UserMessageBubble`；打开运行中会话详情页签时自动展开在途工作区并订阅流（D46 2026-12-04 修订，手动收起后保持折叠直至下一轮）；主滚动容器自动跟随（`active && !paused`），「回到底部 ↓」`Pill` 锚在 `bodyWrap` 右下角（不遮挡 `UsageBar`）；在途帧有 `blocks` 时渲染 `TurnBlocks`，否则纯文本；历史轮按 `blockCount` 在展开时经 `turn()` 取块；固定非 sticky 顶栏 + 独立 `overflowY: 'auto'`/`isolation: 'isolate'` 正文滚动区；`RunningWorkspace` 加 `contain: 'layout paint'` 并通过 `IntersectionObserver` 与 `tab.visible` 在离屏/隐藏时停掉 `StateDot`/`TextShimmer` 动画与离屏 `scrollTop` 写入；`.acp-detail-md` 取消代码块 `.bannerWrap` 二级 sticky。
- `src/client/turn-status.tsx`（D58 Step 4 + 三审修订）：独立状态组件 `<PlanPanel>`（**保持后端给的顺序**,priority 用 Tag 标;静态 `data-dot-still` `StateDot`;markdown 计划走 `DetailMarkdown`）、`<UsageBar>`（单行上下文窗口用量与剩余百分比,与 D28 后端额度区分）、`<CompactionDivider>`（默认折叠的居中分割条）;`planVisible` / `usageVisible` 画不出东西就不挂载。零动画。`ChatDetail` 把 PlanPanel 放在 `[data-live-output]` **上方**、UsageBar 放在**下方**(框会自动滚到底,计划在框内会被顶走;D49 禁 sticky)。
- `src/client/` 后端卡片标示模型与强度的报告来源、配置差异和未报告项(D41)。详情与列表：ChatsPanel 的运行中徽标与持续时长、ChatDetail 的运行中合成条目及本地全文展开；除 D46 展开的流式正文外，数据跟随既有数据源轮询（D49：在途态内容不变保快轮询不发重复快照），唯一的本地时钟是 `LiveElapsed` 的 1 秒计时(只在有在途轮时挂载，只重绘该时长)。
  engine.ts      --agent-engine 旗标:追加(用户已写则不追加)与指纹比较时剔除(D19)
  job-wait-gate.ts  D22:tools/pre-execute 监听逻辑,只拒绝运行中 acp-chat 任务的 job_output wait:true；allowChatJobWait 为 true 时不挂门
  tools.ts       六个模型工具:acp_chat_start / acp_chat_send / acp_chat_list / acp_chat_close / acp_chat_steer / acp_chat_stop(D59)
                 (defineTool + ctx.tools.register,不走 ctx.subagents);roles: true(默认)时另注册 <prefix>team_list(D32/D57,默认 acp_team_list,多团队输出当前队头与其他队末行、单团队逐字不变)并给 send/close/steer 加 role(不加 team 参数,内部走 resolveActiveTeam 覆盖重启场景),workflow: true 时再注册 acp_workflow(D27;须 roles: true,D33)与 acp_workflow_resume(支持 cardId 透传与 approve/reject/rerun 恢复);有 ctx.jobs 时 send 注册
                 acp-chat 后台任务并立即返回 jobId(D17),无 jobs 时同步等待、轮非 completed 抛工具错误
locale/         en.json / zh.json:插件显示元数据(meta.title/description),经 exports 的 ./locale/*.json 暴露
cordis.patch.yml bundle 层:插入 ACP 主插件和独立的 Dispatcher 声明行 `acp-dispatcher-settings`及全局文档发现行 acp-resume-skill-filesystem（D26/D37/D39）
skills/acp-resume-docs/ D39:随包的中文使用文档，入口 + 七份任务参考 + 完整 profile 模板
docs/architecture.svg AutoLoop → DSH → dsh-acp-resume 多智能体编排整体架构图（SVG 矢量）
docs/RELEASE-POLICY.md 发版规则:门槛(能力/修复/性能,用户能说出变化)、一版一事、版本号、一天一版 24h 间隔、发前清单;发版是用户决定
CHANGELOG.md   每版对使用者可见的变化(Keep a Changelog 风格,新→旧);0.7.10 起用户视角手写,更早版本机械倒推;随包分发
icon.svg        插件图标,由 package.json 顶层 icon 字段声明;locale 与图标都须在 files 里
docs/LESSONS.md 开发经验:按主题索引的坑与手法,链到证据;新踩的坑追加到对应章节并在年表加一行
scripts/
  backend-compatibility.mjs 生成/校验兼容表
  release.mjs    发布流水线:九个子命令各是一道门槛;tag 只在 CI 于完整 sha 上 success 时才打 `releases <ver>` 从 CHANGELOG 建 GitHub Release
  changelog-draft.mjs 从 git 历史倒推 CHANGELOG 草稿(release 摘要提交 → PLAN 版本表 → feat/fix 提交);只在补历史时用,新版本手写
  github-releases.mjs 为每个 tag 建/更新 GitHub Release,正文取 CHANGELOG 对应段;幂等
tests/
  subagent-acp.spec.ts   官方协议面回归(含 42 例协议面门槛)
  connection.spec.ts     连接原语
  connection-codex.spec.ts Codex 连接层(D25):开/恢复、流式、停止原因、steer/取消、审批(含 ask 桥)、进程失败
  pool.spec.ts           池生命周期
  dispatcher-preset.spec.ts D37:默认定义深比较、工具勾选、旧 profile 警告、已绑定 Agent 的版本隔离、真实 skill 发现/加载与自定义调度提示组装
  turn-events.spec.ts    D58:15 种 update 的映射、v1 null 不清空、原位合并与整体替换、工具起止时间、16K 内容上限、交错顺序、内存上限、快照隔离、计划整体替换与移除、压缩摘要替换;D59:思考块起止时间、两段区间、结算补结束、注入时钟
  turn-status.spec.tsx   D58 Step 4:PlanPanel 保持后端顺序与静态 StateDot、UsageBar 原始上下文用量、CompactionDivider 折叠展开与 turn* 文案对齐
  live-buffer.spec.ts / live-gateway.spec.ts D46：尾部字节上限、合帧、显式取消和真实 rc.5 Gateway 清理；D58 块与兼容文本、帧不被后续事件改写。
  live-settings.spec.ts / profile-settings.spec.tsx D45：真实临时 profile 逐字段保存、在途轮和 Agent 隔离；侧栏表单和写回确认。
  skill-docs.spec.ts     D39:标准模式和 Dispatcher 文档发现、加载、引用文件和可用配置范例
  team-prompt.spec.ts    D36:用 rc.5 Agent、preset 注册表和工具准入组装实际系统提示
  team.spec.ts           D27:工作区配置读取、花名册、角色自动供给与工具 role 参数
  workflow-log.spec.ts   D29:工作流运行日志、运行中跟踪、孤儿清理、Remote 与 runId 共用
  usage.spec.ts          D28:额度映射、缓存、Codex 活跃连接与临时 app-server 读取、工具与 Remote
  workflow.spec.ts       D27:工作流引擎(假池)与 acp_workflow / steer role(真池)
  workflow-suspend.spec.ts 声明式 step.ask 人工确认门控、Checkpoint 挂起恢复、cardId 透传、事件总线与 Webhook 下发单测
  jobs.spec.ts           后台任务模式 send(真 jobs-local 注册表)与 send 变体随 ctx.jobs 切换
  steer.spec.ts          acp_chat_steer:插话快乐路 / 不支持降级 / 无在途轮拒绝
  stop.spec.ts           D59 acp_chat_stop:在途停止(本地 aborted、cancel、进程退出、注册表不动)/ 停后重连 / 无在途 stopped:false / role / 后台 job 为 killed / 重连窗口 / steer 说明指向
  engine.spec.ts         --agent-engine 辅助函数与两条 spawn 路径的 argv
  job-wait-gate.spec.ts  D22 门:decideJobWait 纯函数、allowChatJobWait 开关、真实 ToolRuntime 派发
  turn-log.spec.ts       按轮日志单元(追加/读/截断/容错/裁剪/删除/写失败)
  panel.spec.ts          面板 host 半 Remote 方法;client.spec.tsx 面板浏览器半(jsdom);panel-time.spec.ts / panel-chrome.spec.tsx 共享时间与视觉原语(D47);team-view.spec.ts 团队派工纯函数(五态/跨 owner/截断/互斥分流,D47);preset-fallback.spec.ts 启动窗口期 Dispatcher 回落检出与切回(D60)
  mock-codex-server.ts   Codex app-server mock(D25;无 SDK,会话表落文件支持 thread/resume)
  mock-acp-server.ts     扩展了 session/load 的 mock;会话表落文件以支持跨进程重连(D9/D12)
  fixtures/  helpers/    loader 夹具与测试辅助
lib/            tsc 产物(gitignored)
```

## Commands

```sh
pnpm install     # node >= 24;pnpm-workspace.yaml 的 allowBuilds 若仍是占位文本会报错,改为 true/false 后重试
pnpm build       # tsc -p tsconfig.json → lib/ 与 lib/types/
pnpm test        # vitest run;pnpm 依赖预检失败时直接 ./node_modules/.bin/vitest run
```

发布走 `scripts/release.mjs`(每个子命令一个门槛,红了就停,绝不重跑、不挪 tag):`token` → `preflight` → `ci` → `skipped` → `tag <ver>` → `npm <ver>` → `verify <ver>` → `index <ver>` → `releases <ver>`;也可用 `pnpm release:<step>`。**每版发布前 `CHANGELOG.md` 必须先有该版本的段**(加了/修了/改了,用户视角,不写提交号)——`releases` 步用它建 GitHub Release,缺段即红;GitHub Releases 是用户唯一能看到版本说明的地方(市场索引格式没有说明字段)。`verify` 用 `RELEASE_MARKERS` / `RELEASE_ABSENT`(JSON:`{"lib/x.js":"text"}`)声明本版必须包含 / 必须移除的标志。**什么够格发一版、版本号怎么升、多久发一次——见 [docs/RELEASE-POLICY.md](docs/RELEASE-POLICY.md)**(用户裁定 2026-12-04);判断性部分见用户级 skill `release-dsh-plugin`。**发版是用户的决定**:lead 备齐 CHANGELOG 段 + 全套绿 + 真机验证后问用户,不自作主张。

### 期望测试基线

- 全绿时的期望回归面为各套件用例之和，当前 964 例：官方协议面 `subagent-acp.spec.ts` 68(含恢复的 24 例 D8 豁免)+ `connection.spec.ts` 69 + `connection-codex.spec.ts` 52 + `pool.spec.ts` 111 + `tools.spec.ts` 61 + `jobs.spec.ts` 12 + `panel.spec.ts` 37 + `client.spec.tsx` 215 + `steer.spec.ts` 7 + `stop.spec.ts` 7 + `engine.spec.ts` 22 + `turn-log.spec.ts` 29 + `job-wait-gate.spec.ts` 15 + `team.spec.ts` 38 + `team-prompt.spec.ts` 6 + `dispatcher-preset.spec.ts` 17 + `skill-docs.spec.ts` 5 + `workflow.spec.ts` 20 + `usage.spec.ts` 8 + `workflow-log.spec.ts` 8 + `backend-verification.spec.ts` 28 + `backend-compatibility.spec.ts` 33 + `live-settings.spec.ts` 17 + `profile-settings.spec.tsx` 5 + `panel-time.spec.ts` 7 + `panel-chrome.spec.tsx` 7 + `live-buffer.spec.ts` 5 + `live-gateway.spec.ts` 2 + `live-gateway-consumer.spec.ts` 2 + `team-view.spec.ts` 8 + `failure-class.spec.ts` 6 + `turn-events.spec.ts` 23 + `turn-status.spec.tsx` 8 + `preset-fallback.spec.ts` 6;新套件落地时在此登记。




- D8 豁免已恢复为条件运行:官方 checkout(默认按 `~/Developer/open-source-projects/deepseek-harness` 探测,可用环境变量 `DSH_OFFICIAL_CHECKOUT` 覆盖)在场时全绿、`pnpm test` 退出码 0;缺席时该 24 例自动跳过,其余仍须全绿。
- 测试同时验证 lib/ 与源码行为前先 `pnpm build`,保证 lib/ 不是陈旧产物。

## Conventions

- ESM(`"type": "module"`)。相对导入写 `.js` 后缀(NodeNext);跨包引用一律用包名。TypeScript `strict` + `noImplicitAny` + `verbatimModuleSyntax` + `isolatedModules`。
- **仅命名导出**:默认导出会丢 loader 元数据(index.ts 头注引官方 postmortem 0001)。
- schemastery `~3.19.0`（D42，2026-11-26 实测）：3.18.5 与 3.19.0 均无 `.optional()`。可选字段直接用 `z.string()`，缺省时结果中没有该键。必填用 `.required()`，缺省值用 `.default(...)`。主插件与 Dispatcher 的对象 schema 都保留未知键。需要热更新的字段可用 `.default(...).volatile()`，解析后的值通过 `.get()` 读取。
- 新增 Config 字段时先判断重载是否会释放池。能安全实时应用时，用 volatile 引用并将需要重注册的消费者放在独立子作用域；否则保留普通字段。
- 模块头 JSDoc:一段话讲清契约与边界,`@module` 标识;公共导出与 Config 字段补简明 JSDoc。
- 注释直接、具体:不重述代码、不写推理过程;命令、路径、报错保留原文。
- 凭据走 Config `env` 显式叠加,父进程环境先经官方清洗逻辑;不在测试、夹具、文档写入真实 key。
- send 的后台任务模式见 D17:单飞前置检查在 `jobs.start` 之前;job 的取消走 D6 取消条;无 jobs 服务时保持同步语义。
- D22 等待门仅拦本会话运行中 acp-chat 的 `job_output wait:true`，`stopping` 放行。工具说明允许用宿主的 `wait_agent` 等 inbox 通知或用户插话；完成后按 D17 读结果。
- 池语义固定,改动需先修订 D6:每会话单飞(在途时拒绝新 send,不排队);协议级 `session/load` 拒绝且能认出会话不存在(或未声明 loadSession)，或当前池实例同一 chat 连续 3 条 `error` 后的下一次 send，才降级新会话，分别注记固定短语 `remote session lost, started fresh` 与 `remote session failed repeatedly, started fresh`;后者计数仅在内存中保存，重启重新累计，注册表不存此状态;其余重连失败(含原因不明的 load 拒绝)报错且注册表不动;空闲释放只关进程、注册表保留;注册表写 = 临时文件 + 原子改名;取消 = 本地立即结算 `aborted` + 尽力 `session/cancel` + 作废连接(error 轮同样作废)。
- D46 的流式内容与帧只在内存保留；结算后由原有 D18 日志接替。
- 按轮日志(D18)是诊断镜像不是状态:写失败只经 `onWarn` 告警、绝不改变轮结果;写前复查注册表里会话还在(purge 后不得复活);`purge` 连日志文件一起删;steer 不记。注册表结构不因日志而改。
- 面板详情页签是资源地址页签(`dsh-resource://acp-resume-chat/<chatId>`),不注册 resource provider;身份只能放地址里(官方不持久化导航参数)。
- kiro 侧会话随 new/load 积累(D10):面板 `⋯` 的「删除(含远端会话)」一步删远端+本地,仅在后端声明 `session/delete` 时出现(D54);`acp_chat_close` 的工具说明保留手动清理提示,且**本工具永不删远端**。只停当前轮用 `acp_chat_stop`(D59),它同样释放进程、保留注册表。kiro 3.8.0 对已删会话 `session/load` 会悄悄新建空会话——这是远端删除必须与本地绑定的原因(D6 修订)。
- 新决策写进 DECISIONS.md(既有条目就地更新并注日期);修订行为前先查是否触碰既有 D 编号。
- 文档与提交信息用中文;IMPLEMENTATION-PLAN.md 的步骤状态(☐/◐/☑)随对应提交更新。
- 动 `src/` 前先看 `git status` 与 IMPLEMENTATION-PLAN.md:实施步骤可能在途且有未提交改动,勿覆盖。

## Editing these instructions

AGENTS.md 是协作规则的唯一事实源;改规则时同步核对 README.md / DESIGN.md / DECISIONS.md 的对应表述,绿色回归面数字变化时更新「期望测试基线」。
