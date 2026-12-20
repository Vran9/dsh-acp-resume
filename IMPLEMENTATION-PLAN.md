# 实施计划(IMPLEMENTATION-PLAN)

六步严格按序执行;每步有独立验收,不过验收不进下一步。状态:☐ 未开始 / ◐ 进行中 / ☑ 完成。

## 前置就绪清单(2026-11-04 已达成)

- ☑ 独立仓库与骨架(首建基线 0.2.1-rc.5,构建绿,42 协议面用例绿,首提交 a606019;当前 D2 基线见 `dsh-v0.2.2-rc.3` / master pin `ff6db9df9f37db545e8b124b9043269f17256a34`)
- ☑ 设计与决策文档(DESIGN.md / DECISIONS.md / README.md,提交 7dce3e9 起)
- ☑ 实施依赖补齐(@deepseek-ai/dsh-tools、@deepseek-ai/dsh-home-paths,dev + peer)
- ☑ 参考源码 checkout(官方仓库 master pin `ff6db9df9f37db545e8b124b9043269f17256a34`，0.2.2-rc.3 状态,只读;D8 的 24 个真实子进程用例在该基线运行)

## 步骤

| # | 步骤 | 产出 | 验收 | 状态 |
|---|---|---|---|---|
| 1 | 连接原语抽取 | `src/connection.ts`:`openAcpConnection(openNew/openLoad)` + `prompt`(轮粒度输出/取消/安全诊断)+ `dispose` | connection.spec 六用例绿(含跨进程 load 重连记忆) | ☑ 7b61bf9 |
| 2 | ~~run.ts 重构为薄包装~~ **已评估并撤销(D11)** | run.ts 保持官方原版;connection.ts 为池专用姊妹实现 | 撤销后回归面 48 绿恢复(重构曾致 5 例退化) | ☑ 评估闭环 |
| 3 | mock 扩展 load | 会话表(内存+文件持久)、load 分支、MOCK_REMEMBER / MOCK_SESSION_STORE / MOCK_LOAD_MISSING | 跨进程重连用例绿(随第 1 步交付) | ☑ 7b61bf9 |
| 4 | 会话池 | `src/pool.ts`:start/send/close、空闲计时(可配窗口)、注册表原子落盘、load 重连与降级、连续 3 条 `error` 后下次 send 主动新开会话(计数仅内存) | `tests/pool.spec.ts` 60 例绿(含同进程两轮/释放后重连记忆/协议降级/连续失败恢复/空闲释放重连/busy 拒绝/跨池实例恢复) | ☑ |
| 5 | 工具与接线 | `src/tools.ts` 四工具(acp_chat_start/send/list/close)+ `index.ts`(name→acp-resume、Config 四新字段、池构造与 effect 清理) | 全量 54 绿/25 豁免;工具注册经 ctx.get('tools') 条件化,无 tools 服务上下文零扰动 | ☑ 4157a6e |
| 6 | 真机与装机验收 | 真 kiro-cli 冒烟剧本 + pack 安装 desktop profile | GUI 中模型经四工具完成:建会话→两轮→杀进程→重连记得上文→空闲释放→再连 | ☐(0.1.2 已装机待走剧本) |
| 7 | 持久会话面板(D15) | 双面包:node 半 sidebarRightTabs+remote、client 半页签组件;注册表增 title/turnCount | PANEL-DESIGN.md §4 验收清单全过(含"续聊不新增卡片") | ☐ |
| 8 | 禁止 acp-chat 阻塞等待(D22) | `src/job-wait-gate.ts`(`tools/pre-execute` 拒绝运行中 acp-chat 的 `job_output wait:true`)+ `allowChatJobWait` 开关 + `tests/job-wait-gate.spec.ts` | 新套件 13 例全绿 + 全量回归 308 绿 | ☑ ae52f90 |
| 9 | `permission: ask` + 启动指引(D23) | `permission: ask` 将 ACP 权限请求转给宿主用户确认，ENOENT 返回安全行动指引，四份用户文档增加新手配方 | one-shot 与持久工具 ask 放行、拒绝、无服务 fail-closed、取消清理，以及两入口 ENOENT 指引回归；全量 321 绿 | ☑ |
| 10 | D24 多后端命名空间 | 配置/工具面/池/注册表/面板 + 测试 | 343 绿；0.1.20 单后端工具定义夹具逐字节一致；双后端 argv 路由、非默认重连与并发单飞均已验证 | ☑ |
| 11 | D20 可见性语义 | 工具和侧栏按 owner 严格发现；操作面保持 chatId 直达 | 工具严格过滤/headless 回退/跨会话操作，侧栏 seat 会话过滤与 owner 标识均已验证 | ☑ |
| 13 | D27 工作区角色(第一轮) | `team-config.ts` 配置层、`roster.ts` 花名册、池自动供给、send/close/list 的 role、Config `workflow` | `team.spec.ts` 13 例全绿；`workflow: false` 时工具定义与 0.2.7 逐字节一致 | ☑ |
| 14 | D27 `acp_workflow` 引擎(第二轮) | `workflow-engine.ts`:parallel 部分容错 / `{stepId}` 顺序注入 / merge 两模式;`acp_workflow` 工具(后台 job 或同步);steer 的 role | `workflow.spec.ts` 10 例全绿 | ☑ |
| 12 | D25 Codex app-server 适配器 | `connection-codex.ts` 连接层、池协议路由与 Config、`mock-codex-server.ts`、`codex-approval.ts`(ask 桥)与四份文档 | mock 联调全绿(见 AGENTS.md 基线)；ACP 路径与单后端工具定义不回归；**真机 Codex 探针待做** | ☑(mock) |
| 15 | D31 后端诊断与新会话路由 | 兼容表、启动发现与验证、Codex 与 Antigravity 零配置、状态工具/面板 | 初版夹具覆盖版本边界、Codex 登录与旧线程模型、`agy 1.5.14` 零配置及建会话认证错误；Desktop 已验证 Codex 升级和折叠栏入口 | ◐ agy 零配置待 Desktop 实测;2026-11-25 发版前收尾已完成(改派回执写明、D6/D24/D26/D27 修订、「找不到」判定如实描述、预中止断言修复,全量 579 绿) |
| 16 | D31 PR #1 首轮兼容性修订 | 已配置的未知版本告警但可试、老会话按 D6 续聊、单次失败不锁后端、工具注册稳定，保留显式选择与固定默认 | 首轮全量 547 例通过、D8 因缺少官方源码夹具跳过 24 例；第二轮收窄自动回退并隔离测试环境 | ◐ D8 与 Desktop 实测待补 |
| 17 | D31 PR #1 二轮审阅修订 | 仍默认开启发现；仅顶层 Kiro 可执行文件明确找不到时回退到 Codex、`agy`，不因版本、握手或认证问题改派；显式选择和旧会话不变 | 覆盖旧配置升级、瞬时失败不改派、角色供给及建会话 ENOENT 固定指引；隔离 PATH 后全量 553 例通过，24 例按 D8 跳过 | ◐ 自动化通过，D8 与 Desktop 实测待补 |
| 18 | D32 Dispatcher 的团队上下文 | 角色蓝图 `summary`、首次播种前置英文团队上下文(无 seeding 不加轮)、`acp_team_list`、persona 三句、示例模板 | `team.spec` 覆盖 summary 解析、上下文文本、无 seeding 零轮、三态与 headless、真池回显;`workflow: false` 工具面不变;全量 585 绿 | ☑ |
| 19 | D33 开关拆分 | Config `roles`(默认 true)管 role 参数、`acp_team_list`、团队上下文与列表角色末行;`workflow` 只管 `acp_workflow` 与模板末行;`roles: false` + `workflow: true` 加载报错;persona、报错出路、注入措辞随之调整 | `tools.spec` 四种组合各断言工具名、`role` 参数与列表末行，另测配置冲突与无团队文件时的出路;`roles: false, workflow: false` 工具面与 D27 之前逐字节一致;全量 591 绿 | ☑ |
| 19a | D34 Kiro v3 会话级思考强度 | 建会话和重连时应用配置的 `effort` | kiro-cli 3.6.0 协议探针及 engine、connection 回归见 D34；并入 0.5.0 | ☑ |
| 20 | D35 能力查询与面板开关 | 连接级共享能力读取、三处关闭态、工作流只读历史与旧宿主兼容 | panel 23/23；补充手动刷新用例后 client 111/111。全量回归留给 CI | ☑（宿主与 jsdom） |
| 21 | D36 与 D31 回执修订 | Dispatcher 动态团队提示、工作流成员改派说明、工具描述与实际开关对齐 | workflow、jobs、team 及 client 单文件通过；D37 批次已单跑 team-prompt 6/6；tools 等待条件修订后的运行结果待 CI | ◐ |
| 22 | D37 工具面勾选 | 独立声明与子路径导出、可选只读 fs、旧覆盖迁移；0.5.1 增加可选 skill 发现与加载 | 0.5.0 的 team-prompt 6/6；0.5.1 的 dispatcher-preset 11/11，含默认定义深比较、旧覆盖告警、rc.5 Loader 求值与 Agent 加载 dsh-doc。全量回归留给 CI | ◐ 完整桌面组合待验收 |
| 23 | D37 目录修正与 D38 调度规则定制 | 创建 chat 前显式指定目标目录；支持追加规则或仅替换调度流程 | dispatcher-preset 16/16，含 rc.5 Loader 组装最终提示；完整桌面组合与全量回归仍待验收 | ◐ |
| 24 | D39 随包使用文档与 Dispatcher 只读技能 | 全局自有技能根、六项工具开关、旧键提示、中文入口和参考页 | rc.5 标准模式和 Dispatcher 发现与加载通过；skill-docs 5/5、dispatcher-preset 16/16。本机 11 个用户技能保留。全量与完整桌面组合待验收 | ◐ |
| 25 | D40 agy 思考强度 | ACP 配置项按后端选择，agy 四档与 Kiro 五档独立；新建、重连在选模型后应用 | agy 1.5.13 真进程无 prompt 探针；connection 50/50、engine 22/22；完整回归留给 CI | ☑ |
| 26 | D31 范围修订与 D41 后端卡片 | 纳入 Kiro V3 3.6 系列；区分 Codex 默认值、活跃 ACP 报告与未报告 | 三后端无会话探针；compatibility 29/29、verification 19/19、panel 25/25、client 113/113、tools 57/57。追加的 D20 来源编号过滤经类型检查，交 CI 复验；完整桌面组合待验收 | ◐ |
| 27 | D42 设置服务依赖门槛 | schemastery 对齐 rc.5 设置服务，确认 volatile 字段的默认值与读取方式 | 两版 27 项快照一致，指定 19 套件 493/493，宿主与客户端 tsc 通过 | ☑ |
| 28 | D43 后端探测超时 | 可热更新的协议预算；面板与工具区分超时和连接失败 | verification 24/24、client 115/115、tools 57/57。panel 首轮通过 23，1 个在途热更新用例失败，余 3 个未执行；代理身份断言已修正，本批 panel 29/29 已覆盖并通过 | ☑ |
| 29 | D44 单会话模型与强度 | Kiro / agy 连接选项与推送确认、面板 owner 比对、旧宿主重启提示 | agy 真机协议探针；connection 52/52、pool 91/91、panel 29/29、client 121/121、tools 57/57。Desktop 完整 UI 组合留待验收 | ◐ |
| 30 | D45 右侧栏实时设置 | 15 个字段通过官方 ConfigForm 保存，首次写入确认，工具与声明更新独立于 ACP 池 | 临时 profile 的 15 种变更与拒绝路径通过；D37 即时查询首轮发现重注册间隙，已修正，原用例待复验；完整 Desktop 待验收 | ◐ |
| 31 | D22 放行 inbox 等待（0.7.1） | 运行中 acp-chat 只拦 job_output wait:true；send、workflow 回执与单飞提示允许 wait_agent | 门测试 14/15，新增真实派发用例的输出 schema 已补 additionalProperties，待复验。jobs 12/12、workflow 19/19、pool 91/91、team 25/25；Desktop goal 场景未重放 | ◐ |
| 32 | D46 详情页按需推送在途文本 | owner 校验、订阅时取当前轮尾部、150 ms 合帧、取消与日志收尾 | rc.5 Gateway 实测 abort/finally；真实 mock 子进程中途订阅、工作流顺序、100 个 chunk 合帧与 jsdom 交互通过。完整 Desktop UI 待验收 | ◐ |
| 33 | D47 右侧栏统一规范与团队派工视图（Step 1–5） | 共享时间/视觉原语、顶栏与设置官方控件、后端状态三层卡与条件告警、区块重排与工作流/会话卡对齐、`team-view.ts` 零存储投影 + `TeamSection` 互斥分流、`PREVIEW_CHARS` 320 + `outputLines?` | Step 1–5 已落地（不触碰详情页）；`team-view.spec`、`client.spec`、`pool.spec`、`panel.spec` 逐文件验证，Step 6–9 详情页并行推进中 | ◐ |

| 详情 6 | D47 时间与 Markdown | 共享时间格式、安全正文和纯文本预览 | 已落地；详情回归随 Step 9 单跑 | ☑ |

| 详情 6 | D47 时间与 Markdown | 共享时间格式、安全正文和纯文本预览 | 已落地；详情合并回归 135/135 | ☑ |

| 详情 7 | D47 轮次卡片 | 状态竖条、粘性顶栏、指令限高、复制与选字 | 已落地；沿用单展开 | ☑ |


| 详情 8 | D47 历史分组 | 最近三条、更早按日、异常数与加载入口 | 已落地；使用既有时间戳与 seq | ☑ |


| 详情 9 | D47 在途工作区 | 按需订阅、尾部跟随、按 startedAt 对齐结算；缺日志保留末帧 | client 135/135，共享时间与视觉原语各 7/7；Desktop 组合待验收 | ◐ |

| 0.7.4 | D44 / D46 跨主会话实时读取 | watch 与历史共用 chatId 存在性校验；流异常记录控制台原因，主动取消静默 | 非 owner 实收在途快照及 settled；panel 31/31、client 143/143、live-gateway 2/2 | ☑ |

| 0.7.5 | D48 后端缺省热更新与已释放会话重连覆盖 | 顶层 volatile `backendDefaults`（优先于静态配置）+ 侧栏直接编辑/清除/强度校验；已释放会话可读同后端活连接/缓存/未知清单并记内存重连覆盖（不改注册表），重连先应用缺省再应用覆盖；修订 D44 | `profile-settings` 5/5、`pool` 97/97 通过；`live-settings` 16/17（测试夹具建会话顺序已修正待复跑）、`client` 144/145（测试 mock snapshot 缓存已修正待复跑）；Desktop 真机组合待验收 | ◐ |

| 0.7.6 | D49 详情页滚动容器拆分、层隔离与在途态快照稳定 | `ChatDetail` 固定非 sticky 顶栏 + 独立 `isolation: isolate` 滚动区（消顶缝漏字与 `zIndex` 倒挂）、`RunningWorkspace` `contain: layout paint` + `IntersectionObserver`/`tab.visible` 离屏停动画、`.acp-detail-md` 取消代码块二级 sticky；`detail-source`/`chats-source`/`workflows-source` 在途态保快轮询不发重复快照 | `panel-chrome` 7/7 通过、`client` 151/152（仅新增 D49 断言中 jsdom 将 `flex: 'none'` 规范化为 `'0 0 auto'`，已修正待复跑/CI）、`typecheck:client` 与 `build` 通过；**macOS Desktop GPU 瓦片闪白消除待真机录屏确认** | ◐ |

| 0.7.7 | D50 后端额度耗尽宿主侧识别与面板独立标注 | `src/failure-class.ts`（Codex `usageLimitExceeded` 已实发验证 + 通用推断正则待 agy/kiro 样本校准，不回显原文）；`TurnRecord` 可选 `failureKind?: 'quota'`（注册表字节不变）；`acp_chat_send` 固定换后端指引；详情页与 `TeamSection` 橙色竖条 + 橙色「额度耗尽」/「quota used up」Tag，折叠历史计入「需留意」而非「出错」 | `typecheck:client` 与 `build` 通过；`failure-class` 4/4、`connection-codex` 40/40、`pool` 98/98、`tools` 59/59 均绿；`client.spec.tsx` 与其余 D18/D22/D28/D31 套件因本机 1 分钟负载升至 35.87（> 20）按约束暂停，待低负载或 CI 补跑 | ◐ |

| 0.7.9 | D51 agy 中途插话（`prompt-handoff`）与列表 steer 能力标注 | `src/connection.ts` 新增 `steerMode`（`'ext'` / `'prompt-handoff'` / `'unsupported'`）与 `prompt()` 代次接力（忽略旧代次 `end_turn`、150ms 受理窗口、5 类边界）；`src/backend-compatibility.ts` + `src/backend-readiness.ts` + `src/index.ts` 复用启动检测版本做 `agy >= 1.5.0` 门禁（零新增探针）；`src/pool.ts` 内存投影三态 `steer`（不落注册表）；`src/tools.ts` 列表输出 `steer` 字段与中性化 steer 说明；更新 D6/D19/D51、`docs/LESSONS.md` 与随包文档 | `tsc` + `check:compatibility` 通过；`connection.spec.ts` 59/59（含禁用旧代次忽略的 4 红→59 绿变异对照）、`steer.spec.ts` 7/7、`tools.spec.ts` 60/60、`team.spec.ts` 25/25、`backend-compatibility.spec.ts` 29/29、`skill-docs.spec.ts` 5/5；`pool.spec.ts` 首跑 96/99（2 处旧 `toEqual` 缺 `steer: 'unknown'` + 1 处 `liveBuffer` 150ms 合帧等待时机，已修正待 CI 复跑）；真机 `agy 1.5.18` 经 `AcpSessionPool` 实测通过（5 步 `sleep` 在 `COUNT_1` 边界改口「收到插话，当前数到 1」、仅结算 1 次、轮日志 1 条、零残留子进程） | ☑ |

| 0.7.10 | D52 ACP 入站通知防护、`prompt()` 错误分类细分与解释器包装后端版本探测 | `src/connection.ts` 新增 `validateSessionUpdate` 在 `normalizeAcpInbound` 丢弃未知/残缺 `session/update`（防 SDK 1.4.0 `jsonrpc.js:788` 向 `console.error` 泄露 `message.raw`）并将 `prompt()` 的 `RequestError` / `ZodError` 分别归类为 `protocol; code: <n>` / `schema; issues: <paths>`（遵循 D31 不回显原文）；`src/backend-readiness.ts` + `src/backend-compatibility.ts` + `src/index.ts` 新增 `versionProbeArgv` 与 `parseCustomBackendVersion`，对 `node /path/to/cli.js` 等解释器包装后端探测脚本自身版本且绝不退回裸解释器版本 | `tsc`（host + client）与 `check:compatibility` 通过；`connection.spec.ts` 63/63（含禁用入站过滤 2 红→63 绿变异对照）、`backend-verification.spec.ts` 28/28、`backend-compatibility.spec.ts` 29/29、`panel.spec.ts` 33/33、`pool.spec.ts` 99/99 均一次通过；`src/run.ts` 与 `registry.json` 零改动；全量回归交 CI | ☑ |

| 0.7.11 | D50 修订：`upstream-unavailable` 上游暂不可用分类与模型重发指引 | `src/failure-class.ts` 扩展 `FailureKind = 'quota' | 'upstream-unavailable'`（只认实发 `-32603` + `start turn:` 与预留结构化 `data.httpStatus === 503` / `data.retryable === true`，不用泛化 503 自由文本正则）及 `UPSTREAM_TOOL_GUIDANCE`；`src/tools.ts` 前置安全重发指引；`src/pool.ts` / `ChatDetail.tsx` / `TeamSection.tsx` / `locales.ts` 统一归橙色告警与 `stopUpstream`（「上游暂不可用」/「upstream unavailable」）；修订 D50、`docs/LESSONS.md` 与 `troubleshooting.md` | `tsc`（host + client）通过；`failure-class.spec.ts` 6/6（含去掉 `start turn:` 判定 2 红→6 绿变异对照）、`connection.spec.ts` 64/64、`tools.spec.ts` 61/61、`client.spec.tsx` 157/157 通过；`pool.spec.ts` 首跑 99/100（新用例漏 mock `Date.now` 致 `lastActive` 差 605ms，已补齐待 CI 复跑）；`src/run.ts` 与 `registry.json` 零改动 | ☑ |
| 0.7.12 | D51 修订：列表的 steer 能力位认 kiro-cli | `backendSteerModeFor` 移入 `backend-compatibility.ts` 并导出：kiro-cli → `ext` 无版本门、agy ≥1.5.0 → `prompt-handoff`、其余 `unknown`；行为不变，只让 `acp_chat_list` 对 kiro 报 `supported` | 真机 5 种后端逐个验；`backend-compatibility.spec.ts` +3 | ☑ |
| 0.7.13 | D51 修订：在途轮被拒时指向 steer | `send` 两个描述版本（同步/后台）与池层四处拒绝文案都说明「要往在途轮插话用 steer」；`releaseRole` 的拒绝不带此提示 | 真机 agy 8 步任务 steer 停在 STEP-3；变异：`releaseRole` 不含提示 | ☑ |
| 0.7.14 | D31 修订：CLI 版本范围取消上限 | `backend-compatibility.ts` 的 `VersionInterval` 上界可选；kiro/codex/agy 一律只留下限，唯一保留 V2 的 2.x 窗口 `<2.38.0`；kiro-cli 3.7.0 / 3.8.0 真机重验（`effortLevel` 五档、重连保留强度、私有 `_session/steer`、`set_model` 均未变） | 六条「超上限=未验证」的夹具改为低于下限；CI 803 全绿 | ☑ |
| 0.8.0 | D54 远端会话清理（手动「删除(含远端会话)」） | `connection.ts` 加 `openAcpAdmin`（只握手、`permission: 'reject'`、暴露 `session/list`+`session/delete`）与握手 `remoteDelete`；`pool.remove(chatId, { remote? })` 顺序固定 释放进程→list 确认→delete→删本地，任一步失败本地全留，错误全结构化（D31）；`PooledChatInfo.remoteDelete` 内存投影；`panel.purge` 第三参数可选；面板四个 `⋯` 菜单加项、确认框点名后端、结果提示三态；`tools.ts` close 说明更新；**同名 label 冒充角色**：`send` 的 `role` 参数与 `start` 的 `label` 参数说明互相指明「派角色用 role、label 不是绑定」，团队区未供给卡在存在同名独立会话时提示「角色未派工——下方同名会话不是团队成员」（`buildTeamSectionView` 加 `standaloneChats`） | 真机 kiro 3.8.0 admin 验通；pool +7、client +5、team-view +1；三组变异对照成立（错误包装/顺序/能力检查）；两条摆设断言被变异揭穿后修正 | ☑ |
| 0.8.1 | D55 列表卡、团队卡与工作流区块离屏/页签隐藏停动画（patch，单一性能修复） | `panel-chrome.tsx` 加不传 root 的 `useInView`（回调 ref）；`ChatCard` / `TeamRoleCard` / `WorkflowsSection` 在页签隐藏或滚出视口时挂 `data-detail-offscreen`；`ChatsPanelView` 自己渲染 `<MarkdownCompactStyle />`，暂停规则不再依赖详情页在场；不卸载、不改 `LiveElapsed`、不写新 CSS | `tsc -p tsconfig.client.json` 通过；`client.spec.tsx` 167/167（+5）；两组变异对照成立（去 `animationsOn` → ① 红，去 `inView` → ④ 红）；修复后负载待真机复测，且只覆盖「看不见」的卡片 | ◐ |
| 0.8.2 | D56 列表区运行中状态点静止，转动的 loader 只留详情页 | `ChatStateDot` 加 `still`，列表卡、工作流运行行与成员点、团队角色卡的点挂 `data-dot-still`；`MARKDOWN_COMPACT_CSS` 加 `[data-dot-still] * { animation: none !important; }`（方案 ③ 的 play-state 暂停经 Chrome 158 真实时间探针证伪：官方 `syncSpinner` 设 `startTime` 后 play-state 失效）；详情页、`LiveElapsed` 不动；D55 补记 play-state 缺口 | `tsc -p tsconfig.client.json` 通过；`client.spec.tsx` 172/172（+5）；两组变异对照成立（去 `still` 分支 → ① 红，规则换回 play-state → ⑤ 红）；探针 `/tmp/acp-ext-design/d56-probe/`；负载降幅待真机复测 | ◐ |
| 0.8.3 | D20 修订：详情页与卡片悬停加 owner 短标识（与 D57 多团队配置无关） | `panel-chrome.tsx` 加纯函数 `shortOwner`（去 `session-` 前缀后取 8 位，无 owner 返回 `undefined`）；`ChatDetail` 的 `identityHint` 在 chatId 后加 `owner <8 位>`，`ChatsPanel` 的 `rowHint` 末行同；`locales.ts` 加 `owner` 键；页签标题、发现面过滤、操作面不变 | `tsc -p tsconfig.client.json` 通过；`client.spec.tsx` 177/177（+5，另改 3 条既有悬停全文断言）；两组变异对照成立（去 `shortOwner` 调用 → ①④ 红，按原始 id 截前 8 位 → ①②④⑤ 红）；待真机复测 | ◐ |
| 0.9.0 | D57 工作区多团队配置与会话级团队切换 | `.agents/acp-teams/<name>.yml` 多团队与顶层可选 `name`、`findTeamWorkspace` 单锚点与逐文件独立校验、`TeamConfigWarnDeduper` 去重；`RosterEntry.team?`（default 写盘省略、旧记录读作 default）、`pool` 内存切换 + `resolveActiveTeam` 重启按 `lastActive` 推导（无默认且 ≥2 队不隐式选首项）、D32 播种只拼当前队；`tools.ts` `acp_team_list` 多团队头/他队末行与重启路由；`panel.ts` `teamState`/`setTeam` + 侧栏 `Menu` 切换器（零动画、`<2` 队隐藏、团队卡悬停加队名与短 owner、旧宿主回退）；`docs/LESSONS.md` 补「先看真实 ID 与产物路径」 | 第一批 `team` 36/36、`team-view` 8/8、`pool` 108/108；第二批 `team` 38/38、`workflow` 20/20、`tools` 61/61、`client` 182/182、`panel` 33/34（Remote 清单断言已补 `setTeam`/`teamState` 待复跑）、`skill-docs` 5/5；四组变异对照全部红/绿闭环；待全量回归与桌面真机验收 | ◐ |
| 0.9.1 | D58 Step 1/5:ACP 会话结构化事件流(数据层,无用户可见变化) | 新增 `src/turn-events.ts`(协议无关 `TurnEvent` 与 `TurnTimeline` 折叠);`connection.ts` 的 `prompt()` 加第 5 个可选参数 `onEvent`,导出 `acpTurnEvent` 映射全部 15 种 update(v1 `null` = 未报告);Codex agentMessage delta 先映射为 `text` 事件;`pool.ts` 每轮建时间线、有查看者才 `touch`;`live-buffer.ts` 引用时间线出 `blocks` + 兼容 `text` 帧;`turn-log.ts` 新增可选 `blocks`/`blocksTruncated`/`plan`/`usage`(二进制只存 `*-ref`,整行 128 KiB 内按序装块,纯文本轮不存块);`tool` 块加 `startedAt`/`endedAt`,`content` 入块限 16K 字符;`run.ts` 与 `clientCapabilities` 不动;删除 `AcpConnection.currentTurnText` | host / client `tsc` 通过;`turn-events` 13/13、`live-buffer` 5/5、`turn-log` 24/24、`connection` 67/67、`pool` 109/109,另 `panel` 34、`workflow` 20、`connection-codex` 40、`steer` 7、`jobs` 12 各一次全绿;五组变异对照成立(含去 `endedAt` 赋值、去 16K 截断);详情页仍走兼容 `text`,待真机确认在途显示无退化 | ◐ |
| 1.0.0 | D58 ACP 会话的编辑器级查看器(五步) | Step 1 数据层(`turn-events.ts` 协议无关 `TurnEvent` + `TurnTimeline`、`live-buffer` 块快照、`turn-log` 结构化 `blocks` 留位 8 KiB);Step 2+3 渲染(`turn-blocks.tsx`:Auto 思考块、工具卡 `JsonTree`、`DiffBlock` / `TerminalBlock` / `ImageLightbox`,折叠不挂载;`ChatDetail` 在途与历史轮按块渲染,旧宿主与老记录走纯文本);Step 4(`ACP_CLIENT_CAPABILITIES` 声明 plan/compaction、`turn-status.tsx` 的 PlanPanel / UsageBar / CompactionDivider、`session_info_update` 标题投影);Step 5(`connection-codex.ts` 的 `codexTurnEvent`,真机探针纠了 diff 格式与 tokenUsage 取值);合并接线(plan/usage 先到即渲染、`text/x-diff` 走 `DiffBlock`、compaction 走 divider、渲染门按块不按能力门) | 全套 916;三线变异对照共 11 组;真机 kiro 3.8.2 一轮 55 事件→3 块顺序正确 | ☑ |


| 1.0.1 | D59 停止在途轮工具 `acp_chat_stop` + 思考块起止时间 | `src/pool.ts` 从 `release` 抽出 `cancelInFlight`,新增 `stopTurn`(经 `close`,无在途轮回 `stopped: false`,重连窗口同样中止);`src/tools.ts` 新增 `<prefix>stop`(chatId / role),steer 说明与不支持报错改指 stop;`src/index.ts` 注册;D59 + D17 补句,AGENTS / README / 随包文档同步;另起提交:`src/turn-events.ts` 思考块 `startedAt`/`endedAt`(下一块新建时结束)与 `TurnTimeline.settle(at)`,`src/pool.ts` 取记录快照前用 `settledAt` 结算;收尾:`turn-blocks.tsx` 的 `ThoughtView` 折叠态显示时长,按 role 停未建角色改为报错,stop 说明改「either way the job ends killed」| host `tsc` 通过;`stop.spec.ts` 7 例(首跑 5/7,2 例测试夹具错误已修,修后经变异组 1 的还原跑 7/7)、`steer` 7、`jobs` 12、`tools` 61、`pool` 110 各一次全绿;变异对照 2 组。思考块:`turn-events` 首跑 21/22(1 例旧精确断言漏补时间,已修,经变异组 3 的还原跑复验)、`turn-log` 29、`live-buffer` 5、`connection-codex` 52、`pool` 111 各一次全绿;变异对照 1 组。收尾:`stop` 7、`turn-events` 22、`client` 214(含工作区里 D60 未提交的用例)各一次全绿;变异对照 1 组(去掉思考耗时显示 → 红) | ☑ |
| 1.0.1 | D62 在途流式渲染开销(阻断项) | `src/turn-events.ts` `snapshot()` 未变块复用上次副本;`src/client/turn-blocks.tsx` `useStableBlocks` 收帧对齐 + 块视图 `memo` + `DisclosureRow` 节点 props 稳定 | 40 块 × 20 帧渲染 800 → 20;`turn-events` 23、`client` 215、`live-buffer` 5 各一次全绿;变异对照 3 组 + 修前基线 1 组 | ☑ |
| 1.1.0 | D63 A 派工卡 + C 后台任务标签补团队名(kiro;B / D 由 agy) | 宿主 `src/tools.ts`(send / workflow `presentationMeta`、role 回执带 chatId、团队前缀标签)、`src/pool.ts`(`roleRoute`、`sendByRole` / `provision` / `start` 接受预分配 chatId);客户端 `src/client/tool-view.tsx` + `src/client/index.ts` 注册 | `dispatch-card` 4、`tool-view` 7(加入口用例后 8,新增例经变异组还原跑验证)、`stop` 7、`workflow` 20、`team` 38、`jobs` 12、`tools` 61、`pool` 111 各一次全绿;`client` / `live-gateway-consumer` 首跑因 primitives 替身缺图标导出整套件加载失败,已改为首次渲染才建图标,未重跑;变异 6 组 | ◐ |
| 1.1.1 | D64 按角色派工时指定工作区 | `src/pool.ts`(`RoleSendOptions`、`roleCwd` 归一化与冲突检查,`sendByRole` / `assertRoleSendable` / `startForRole` / `provision`);`src/tools.ts`(send 的 `cwd` 参数、chatId 发送拒绝、预检、卡片数据);`src/dispatcher-preset.ts` 目录规则补一句 + 金样 | `role-cwd` 6、`tools` 61、`pool` 111、`team` 38、`workflow` 20、`jobs` 12、`stop` 7、`dispatch-card` 4、`dispatcher-preset` 17、`team-prompt` 6 各一次全绿;变异 3 组 | ☑ |
| — | D68 workflow.spec 全量偶发红根治(测试基础设施) | `tests/mock-acp-server.ts` `writeStore`(临时文件 + 原子改名、`MOCK_STORE_HOLD`)、`tests/mock-codex-server.ts` `saveStore` 同改;新增 `tests/mock-store.spec.ts` | 时间放大探针:修前必红、修后通过;全量探针修前 5 轮 / 修后 5 轮全绿(修前未自然命中);`mock-store` 1、`workflow` 24 各一次全绿;变异 1 组 | ☑ |
| 1.4.1 | D75 一轮过程的内存与记录上限 | `src/turn-events.ts`(`BODY_BUDGET_CHARS` 2M、`elidedTool` / `hasElidableBody`、`rebudget` 按最后变化省略、`HEAVY_BLOCK_MAX` 512、`omitted` 计数);`src/turn-log.ts`(`elideToFit` 先省略输出再去输入、`blocksOmitted`);`src/live-buffer.ts` / `src/pool.ts` 透传计数;客户端 `omittedNotice` 放轮次头部、被省略工具卡说明、文案 | `turn-events` 27、`turn-log` 30、`live-buffer` 5、`client` 252、`pool` 111、`panel` 37、`connection-codex` 52 各一次全绿;变异 3 组 | ☑ |
| 1.10.0 | `dsh.plan/v1` 异步计划工具 `acp_plan` 与 Temporal 持久执行桥接 | 新增 `src/plan.ts`、`src/plan-schema.ts`、`src/async-plan.ts`；`src/tools.ts` 注册 `acp_plan`（`DSH_PLAN_ENABLED=1|drain`）；`src/temporal-bridge.ts` 支持 `planHash` memo、终态拒绝与 `retry_report`；`ajv` Schema 校验与授权/输入投影/审批绑定校验 | `npx tsc --noEmit` 通过；`tests/async-plan.spec.ts`、`dispatch-card.spec.ts`、`pool.spec.ts` 共 123 例通过；本地 Temporal 联调模板（fixed/dynamic/hybrid）编译通过 | ☑ |
| 待办 | Codex 会话级切换 | 读取并缓存完整模型目录及逐模型强度清单，再接入每轮覆盖 | 当前显示暂不支持；版本待定 | ☐ |

## 冒烟剧本(第 6 步固定内容)

1. `acp_chat_start` → chatId;
2. `acp_chat_send`:"记住暗号 X";
3. 杀进程(手动或超时);
4. `acp_chat_send`:"暗号是什么?" → 应答 X(证明 load 恢复上下文);
5. 空闲释放后再次 send → 仍记得(重连路径复验)。

## 完成后(阶段三展望,另行设计)

装机文档、开源发布(github + npm)、官方 PR 评估(以本实现为参考,推进 Dev Note 中的 continuable ACP 方向)。
