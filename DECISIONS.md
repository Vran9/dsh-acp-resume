# 决策记录(DECISIONS)

按编号引用;每条含决策、依据、后果。修订时原条目就地更新并注明日期。

## D1 独立新包,不 fork 官方 subagent-acp(2026-11-04)

依据:fork 会破坏三条硬要求——现有 kiro 链路隔离(同名包替换会劫持 `provider: acp` 配置)、官方更新可跟进(rebase 负担)、客户端升级可适配(peer 面缩小到 seam 契约)。独立包注册 `acp-resume`,与官方 `acp` 并存,三条全部成立。
后果:包内自持官方 one-shot 源码副本;2026-11-09 已与 `@deepseek-ai/dsh-subagent-acp@0.2.2-rc.3` 的 npm `src/run.ts` 对照，除 D11 记录的 ask 权限决策器与 ENOENT 指引窄例外外，`src/run.ts` 无差异;官方缺陷修复需择要摘入(面小)。

## D2 基线钉 0.2.2-rc.3,与已装 App 对齐(2026-11-03;2026-11-09、2026-11-19 修订)

依据:用户 App 已自动升级至 0.2.2-rc.3;错版先例:误装 0.1.0-rc.6 导致 provider 行无法激活。
后果:DSH peer 与对应 devDependencies 全部 `~0.2.2-rc.3`(2026-11-19 起为 `~0.2.2-rc.5`,见下方修订);Cordis peer/devDependencies 保持 `~4.1.0`，loader devDependency 保持 `~1.1.0`；新版工具运行时将执行器拆出，直接调度 ToolRuntime 的回归用例另加 `@deepseek-ai/dsh-tool-executor-native` devDependency；App 升级时同步重装并跑回归。

修订(2026-11-09):包所有者决定将 `engines.dsh` 改为仅设最低版本 `>=0.2.2-rc.1`、移除上限，避免每次宿主跨版本线升级都必须发布新版插件。所有者接受代价：未来 0.3+ 宿主若不兼容，安装不再被 engines 拦截，问题可能表现为构建、加载或运行期故障；这不改变 DSH peer 仍钉 `~0.2.2-rc.1` 的策略。官方 checkout 已切到 tag `dsh-v0.2.2-rc.1`，除 D11 已记录的 ask 权限决策器与 ENOENT 指引窄例外外，`src/run.ts` 与官方一致；D8 的 24 个真实子进程用例在该 checkout 下实际运行，连同 42 个 mock 协议面和其余套件共 320 例全绿。

修订(2026-11-09,rc.3):`engines.dsh` 最低版本同步抬为 `>=0.2.2-rc.3`，无上限策略及已接受的 0.3+ 风险不变。任务开始时官方 checkout 未持有 rc.3 tag，故 checkout 固定到 origin/master 的 `ff6db9df9f37db545e8b124b9043269f17256a34`（`apps/cli` 与 `dsh-subagent-acp` 均为 0.2.2-rc.3）；run.ts 基线以 npm `@deepseek-ai/dsh-subagent-acp@0.2.2-rc.3` 的 `src/run.ts` 为准。已逐项核对该 release commit 中 `docs/upgrade-guide/v0.2.2-rc.1` 的 19 项，均不触及本包 tools/jobs/userQuestions/subagent provider/panel Remote/client/dsh.bundle API 面，无生产适配项。rc.3 的 `SubagentRuntime.startActivation` 将 `parent` 提到 activation spec 顶层并移除 provider `list()`；测试辅助与注册/卸载断言已按新版 API 调整，插件 `AcpProvider.start` 不变。D8 的 24 个真实子进程用例在 master pin 下实际运行，连同其余套件共 321 例全绿。

修订(2026-11-19,rc.5):DSH App 升至 0.2.2-rc.5,dependencies、peerDependencies、devDependencies 中全部 `@deepseek-ai/dsh-*` 由 `~0.2.2-rc.3` 改为 `~0.2.2-rc.5`,从 registry.npmjs.org 重装,lockfile 中 dsh-* 全部解析为 0.2.2-rc.5;rc.5 各包对 Cordis 的要求仍是 `~4.1.0`,Cordis 与 loader 不动。pnpm 因 rc.5 发布时间短于最短发布期，在 `pnpm-workspace.yaml` 写入这批包的 `minimumReleaseAgeExclude`,随本次提交保留。npm `@deepseek-ai/dsh-subagent-acp` 的 rc.3 与 rc.5 `src/` 逐字相同,`src/run.ts` 不需摘入;官方 checkout pin 与 `engines.dsh`(`>=0.2.2-rc.3`)本次不动。回归:官方 checkout 在场,D8 的 24 例实际运行;首轮全量 431/432,失败的是 `connection-codex.spec.ts` 的 `cancel settles aborted locally and sends turn/interrupt with the turn id`(卡满 5 秒超时),单独重跑 10/10、全量重跑 6/6 均 432 全绿。根因与 peer 无关：该用例在 mock 写出 ready 文件后立即取消，若客户端此时尚未读到 `turn/start` 的回复(未知 turnId),`sendInterrupt` 直接返回、之后也不补发,`turn/interrupt` 永不发出，用例等待中断日志而超时;把 mock 的 `turn/start` 回复延迟 300ms 可稳定复现。本地 `aborted` 结算正确;D6 的远端取消本属尽力而为。(2026-11-19 已修复：取消早于 turn/start 回复时，在回复到达、拿到轮次号后补发 `turn/interrupt`;新增 mock 延迟回复 300ms 的回归用例，基线 432 → 433。)

## D3 不接入内核续聊体系(prepareContinuable)(2026-11-04)

依据:0.2.1-rc.5 契约原文——provider 的该方法只贡献创建输入,continuation manager 随后创建并驱动**本地 Agent**;`SubagentStartRequest` 无自由字段可传"复用哪个远端会话"。外部进程续聊无法经内核表达(官方让 ACP 走 one-shot 分支、社区插件自建工具层,同因)。
后果:续聊层建于包内(会话池+自建工具);不依赖内核 continuable 接口,降低内核演进耦合。

## D4 保留 one-shot provider(2026-11-04)

依据:与官方同型的委派路径是隔离性证明与回归安全网;部分场景仍需一次性外援。
后果:`startAcpRun` 重构为连接原语的薄包装,42 个协议面用例作为不回归门槛。

## D5 自建四个模型工具(2026-11-04)

依据:D3 之下模型触达会话池的唯一途径;官方姿势 `defineTool`(@deepseek-ai/dsh-tools)+ `ctx.tools.register`,参照 tool-subagent 实现。
后果:新增 dev/peer 依赖 dsh-tools;工具不走 `ctx.subagents`,不进委派目录 UI(与外部 one-shot 一致,可接受)。
修订(2026-11-04,D19):工具增至五个,新增 `acp_chat_steer`(给在途轮插话,标并发安全)。
修订(2026-11-04,D17):宿主装有 jobs 服务(`ctx.jobs`)时,`acp_chat_send` 不再等整轮回答,改为把这一轮注册成后台任务(job),立即返回 jobId;回答流式写进该 job 的输出,完成通知由宿主的 tool-jobs 在会话内送达,模型用 `job_output` 读、`job_kill` 停。无 jobs 服务时 send 保持原同步语义。其余三个工具不变。

## D6 池语义(2026-11-04;同日按六维评审修订,见 D16;2026-11-09 重复失败恢复修订;2026-11-18 load 拒绝收窄)

**本次修订背景(2026-11-09):** 今天网络切换后，4 个 kiro 远端会话都能成功 `session/load`，但每次 prompt 约 8 秒后传输断开并以 `stopReason=error` 结算。原规则只会在协议级 load 拒绝时新开会话，这类「能加载、一用就崩」的会话会无限重试同一个远端会话，只能人工 purge；上述 4 个会话已人工清理。

- 单飞:每会话同时仅一个 prompt 在途,在途时新 send 拒绝并提示(与官方"一次一个"一致,不做排队);
- 工具并发标注:`acp_chat_start` / `send` / `list` 标并发安全,不同会话的 send 可并行;`acp_chat_close` 标独占(不与其他工具并行);同一会话的并行 send 仍由单飞拒绝;
- 降级(一,2026-11-18 收窄):**仅协议级会话不存在才降级**。`session/load` 被远端在协议层拒绝(`AcpConnectionError` 的 `stage: load-session` 且 `category: protocol`),且能明确认出会话不存在——原始错误的 message / data / details 含 `session not found`、`no such session`、`unknown session`、`no rollout`(Codex `thread/resume`)或 `thread not found`(不分大小写),或是能力门控判定的 loadSession 未声明——时降级为新会话(判定见 `isLoadSessionMissing`);**原因不明的 load 拒绝**(如 -32603 内部错误、需认证、限流)保留原绑定、本次 send 报错,记 `reconnect-failed`,由调用方决定重试。收窄背景:三引擎交叉审查指出原规则把任何协议错误都当「会话丢了」,一次暂时性拒绝即作废原有上下文。工具回答首行前置注记,内含固定短语 `remote session lost, started fresh`,由模型决定重述上下文。
- 降级(二,2026-11-09):每个 chat 在**当前池实例内存**中累计连续 `stopReason=error` 的已结算轮数；任一非 `error` 结算轮都会折断连续性，成功轮必然清零。累计到 3 后，该 chat 的**下一次** send 在已释放状态下跳过 `session/load`、直接 `session/new`，替换注册表中的远端会话号，回复首行前置含固定短语 `remote session failed repeatedly, started fresh` 的注记。此计数不写注册表、不改变其结构或版本，应用重启后的新池从 0 重新累计；这是有意接受的非持久诊断状态。该路径与协议级 load 拒绝并列，不能把它伪记为远端 load 拒绝。
- 进程启动失败、传输断开、进程退出等其余**重连**失败直接让本次 send 失败,注册表不动,原远端会话号保留待下次重试；prompt 已结算为 `error` 的轮仍按上一条累计。
- 空闲:`idleTimeoutMs`(默认 600 000)到期关进程,**注册表保留**,下次 send 重连;
- 注册表:进程内串行写,临时文件+原子改名,**先落盘成功再更新内存**(2026-11-18);新建连接(start、降级新会话)写注册表失败时先关闭该连接再报错,不留未纳管的孤儿进程,降级分支的注册表仍是旧会话号;记录 chatId/remoteSessionId/cwd/命令指纹;文件损坏(读不了、非 JSON、结构不符)时改名为 `<路径>.corrupt-<时间戳>` 留证,经 `onWarn` 告警后以空表继续;`registryPath` 须为绝对路径(空串取默认路径);
- 取消:send 的工具取消信号让本轮在本地立即结算为 `aborted`,同时尽力发送 `session/cancel`(不等远端回应);随后作废该连接(关进程,注册表保留),下次 send 经 `session/load` 重建;
- 失败轮:结算为 `error` 的轮同样作废连接,理由同取消(子进程多半已死或状态不明);
- close:在途轮先协作取消(`session/cancel`),最多等 `disposeGraceMs` 让它结算,再释放进程;`purge` 额外删注册表条目,释放失败时保留条目并报错;拆卸/关闭对重连窗口有界:close 与 `disposeAll` 中止进行中的启动/重连窗口(池持有的 AbortController,启动竞速据此自行释放子进程),最多等一整轮销毁梯子,即 `disposeEofGraceMs + 2 × disposeGraceMs`(EOF 宽限 + 2 × SIGTERM 宽限,超过 Node 定时器上限时取上限),超时即按已释放处理,窗口晚到的连接一律丢弃并关进程(2026-11-04 补;同日资源审计 P2-2 修订:原上限只有 `disposeGraceMs`,而被中止的窗口要先走完自己的销毁梯子才结算,默认配置下 close/dispose 会比窗口子进程退出早约 3 s 返回);
- 释放:会话在旧进程真正退出(或其销毁报错)之后才离开活跃表,释放期间 `listChats`/面板仍显示 active;释放进行中到达的 send 先等释放完成,再走重连,同一会话不会有新旧两个进程同时挂在同一远端会话上。并发 close 共用同一次释放(2026-11-04 资源审计 P2-1 修订:原先释放一开始就移出活跃表,EOF 收尾窗口内的 send 会立即 spawn 新进程去 load 同一会话);
- 环境:沿用官方凭据清洗 + 显式 env 叠加。

修订(2026-11-04,D17,后台任务模式):
- 单飞不变:同一会话已有在途轮(即它的 job 仍在跑)时,新 send 在**注册 job 之前**就作为工具错误拒绝,不生成第二个 job;
- 取消入口增加 `job_kill`(以及属主 agent 销毁时注册表发起的取消):两者都走上面的取消条——本地立即结算 `aborted`、尽力 `session/cancel`、作废连接、注册表保留;job 结束为 `killed`;
- 后台模式下工具调用自身的取消信号不再作用于这一轮(工具在返回 jobId 时已结束,轮归 job 所有);同步降级模式仍按原条执行;
- 失败轮、降级注记、close 语义不变;降级注记成为 job 输出的第一行。

修订(2026-11-25,与 D31 的关系):D31 的就绪检查与改派只作用于新建会话(`acp_chat_start`)和角色的首次供给。已有 chat 的 send、空闲释放后的重连(`session/load` / `thread/resume`)、steer 都不经过就绪检查，按注册表里记录的后端与本条的降级规则处理;检测结果变化(例如 Kiro 后来装上了)不会把已有 chat 换到别的后端。D6 降级(协议级会话不存在，或连续 3 条 `error`)为 Codex 后端新建线程时，只使用该后端配置里显式写的 `model`;自动发现的 Codex 没有显式模型，因此不传模型，沿用 app-server 的默认，与 D31「重连自动发现的线程不传新默认模型」一致。就绪服务通过检测得到的默认模型只用于 `acp_chat_start` 的新建。

修订(2026-11-27,与 D51 的关系):池层单飞约束仍严格作用于 `send()`——同一会话已有在途轮时新 `send` 一律拒绝、不排队。`agy >= 1.5.0` 的并发 `session/prompt` 仅是连接层内部用于 `steer()` 的传输细节(`steerMode: 'prompt-handoff'`),对池、注册表与按轮日志完全透明;一轮含多次插话仍只记 1 条 `turn`,注册表结构与字节不变。

修订(2026-12-01,D54 探针):kiro-cli 3.8.0 对**已删除**的会话执行 `session/load` 会成功并悄悄新建一个同 id 的空会话——因此「协议级 load 拒绝且能认出会话不存在才降级新会话」这条分支在该版本**永远走不到**;这也是远端删除必须与本地删除绑定的原因(只删远端会让下一次 send 接上空会话而不报错)。

修订(2026-12-08,D90 角色多实例):注册表 `rosters` 节条目仅新增可选字段 `instance?: string`,文件版本仍为 `version: 1`,缺省实例写盘省略 `instance`,既有单实例注册表读写逐字节不变;角色供给单飞锁 `roleKey` 与花名册路由键扩为 `(ownerSessionId, team, role, instance)`。
## D7 session/load 参数形状(2026-11-03 实测)

kiro-cli 2.29(v2 引擎):`session/load {sessionId, cwd, mcpServers:[]}` 实测可用;`session/list` v2 无(v3 才有)。重连必须回放原 cwd。
后果:注册表存 cwd;发现远端会话列表依赖 kiro 自身(`kiro-cli chat --list-sessions`)。

## D8 测试豁免:真实子进程类 24 例(2026-11-04;2026-11-09 统一为 24)

依据:官方测试直读包内 `src/spawn.ts`,npm 分发包不含该模块;相关行为(销毁梯子/环境清洗/进程退出细节)阶段二不修改,由官方仓库测试覆盖。
后果:`spawnSubprocess` 导入失败的 24 例豁免(原文写 25,与 D16 修订及 AGENTS.md 不一致,2026-11-09 统一为 24);42 个协议面用例为有效回归面。

修订(2026-11-04,D16):豁免经条件导入官方 checkout 的 `spawn.ts` 恢复(路径默认按 `~/Developer/open-source-projects/deepseek-harness` 探测,可用 `DSH_OFFICIAL_CHECKOUT` 覆盖),24 例重新纳入回归面;checkout 缺席时这 24 例自动跳过。全绿基线 131(协议面 67 + connection 23 + pool 29 + tools 12)。

修订(2026-11-09,D2):官方 checkout 已切到 `dsh-v0.2.2-rc.1`;24 例真实子进程用例在该基线实际运行并通过。若 checkout 缺席，仍按本条自动跳过，不把跳过当作缺陷。

## D9 mock 服务器扩展 session/load(2026-11-04,实施第 3 步)

官方 mock 无 load 分支;扩展为内存会话表:load 命中恢复历史,未命中可配置报错/空,支撑池生命周期测试。

修订(2026-11-17,D24 实施):mock 不感知 backend 概念；不同 argv 与会话存储区使双后端的 session/load 场景隔离。注册表旧记录未带 `backend` 时按默认后端解释。

## D11 撤销 run.ts 消重重构,双实现并存(2026-11-04;2026-11-09 permission: ask 窄例外修订)

决策:第 2 步原计划"startAcpRun 重构为 openAcpConnection 薄包装"实施后回归退化 5 例,当场撤销,run.ts 恢复官方原版;connection.ts 作为池专用姊妹实现与官方驱动并存。
依据:官方测试对启动失败消息(`subagent-acp: Subagent failure ...`)与 prompt 失败分类有逐字断言,任何语义搬移都是回归面;"基线不动、增量在自有文件"是本包的立身原则,DRY 收益不抵风险。
后果:run.ts 与 connection.ts 存在受控重复(约 200 行语义同源);官方升级时 run.ts 面天然安全,connection 面自行维护;42+6=48 绿回归面继续有效。

修订(2026-11-09,窄例外):`permission: ask` 必须让 one-shot 路径把 ACP `session/request_permission` 转发到宿主 `ctx.userQuestions`，无法只在池专用 `connection.ts` 实现。因此允许 `run.ts` 在两处保持与官方副本不同：注入 ask 的权限决策器，以及 ENOENT 的固定行动指引；其余 one-shot 生命周期、协议处理、取消与销毁梯子仍逐字跟随官方。两项差异均有本包回归覆盖，禁止据此把 run.ts 重构、合并或扩展为通用分叉。

## D12 mock 会话表文件持久化(2026-11-04)

依据:跨进程 load 重连断言要求第二个进程能 load 第一个进程建的会话;内存表不够。MOCK_SESSION_STORE 落 JSON,MOCK_REMEMBER 以"回显上一条 prompt"提供上下文存活的可观测证据。
后果:mock 具备进程间记忆,connection.spec 的跨进程用例全绿。

## D10 kiro 侧会话积累(运维注记)

每次 new/load 均在 kiro 侧留会话记录;`acp_chat_close` 的工具说明中提示以 `kiro-cli chat --list-sessions` / `--delete-session` 清理。

修订(2026-12-01,D54):面板的 `⋯` 菜单新增「删除(含远端会话)」——释放进程 → `session/list` 确认 → `session/delete` → 删本地记录,三步一起做;只在后端握手声明 `session/delete` 时出现(kiro 3.8.0 有,agy 没有)。工具说明保留手动清理的提示作为兜底。

## D13 工具注册条件化 + 包身份(2026-11-04)

依据:apply 默认注册工具曾硬依赖 `ctx.tools`,使无该服务的测试上下文(官方 spec setup)整体失败;可选服务必须 `ctx.get` 探测(仓库规则)。包 loader 名与 providerName 统一为 `acp-resume`(D1 独立身份),官方 spec 的两处名字断言随包身份适配。
后果:仅注册 provider 的场景(官方 spec)与完整宿主(工具齐)都成立;池清理挂 `ctx.effect` 注销器(fiber 拆卸释放进程,注册表保留)。
修订(2026-11-04,D16):`ctx.get` 一次性探测改为 `ctx.inject(['tools'], ...)` 响应式注册,条件化目的不变,补上 tools 服务晚到或重载的情形。

## D14 试用前评审修复(2026-11-04)

按 cordis-styling-nitpicking 方法从插件入口全面审查后的修复,均补回归用例:
- **P0 重连窗口并发泄漏**:busy 标记原在 await 之后,释放态两个并发 send 会建立两条连接并覆盖丢失一条;现在重连前经 starting 占位,并发 send 在窗口期即被拒。
- **P0 取消标志污染后续轮**:连接级 cancelled 标志原不复位,一次取消后同连接所有后续轮误判 aborted;每轮结算后复位。
- **边界:取消轮迟到流式块污染下一轮**:ACP 更新无轮标识,管道级交错使轮隔离不充分;池的对策=取消后作废连接(官方 one-shot 对取消同样以进程终结回应),下次 send 经 session/load 干净重建。回归用例以同文本发送使断言与远端竞速无关(取消不承诺副作用落地)。
- **P1 cwd 校验前移**:pool.start 复用官方 assertUsableCwd,fail loud 最早点。
- **P1 启动清理失败上报**:不再静默吞 dispose 失败,经 onError 上报。
- **P1 拆卸次序**:disposeAll 先停准入、等待在途轮结算、再释放进程(fiber 卸载的 effect 注销器返回被 await 的 promise)。
- **P2 purge**:close 工具增 purge 参数,pool.remove 释放进程并删注册表条目;工具文案泛化 kiro 提示。
已知限制(记录):注册表为单写者设计,多宿主进程共享同一路径无文件锁(单机单人场景);chatId 为工具边界字符串(模型 JSON 边界已由 schema 校验)。

## D15 可见性走自绘侧栏面板,不走子智能体目录(2026-11-04)

依据:用户要求按会话聚合显示(续聊不累加)。查证:目录条目单位是 child,child 复用通道(保留 childId/prepareContinuable)硬绑本地后端(`reserved child ids require a local backend`),外部后端每次 startExternal 新建 child——轮即 activation 会致十轮显示"10 个子智能体";跨轮复用 run id 违反 SubagentRun.id 唯一性契约。右侧栏是公开扩展面(官方 ui-subagent 侧栏聊天同位示例;dat-lequoc/dsh-kiro 的设置页为第三方带 UI 先例)。
决策:采纳 B——自绘"持久会话"页签(只读视图 + 释放/删除操作,不含输入框);完整设计与交互见 PANEL-DESIGN.md。
后果:目录与工具显示语义各归其位;未来官方 continuable ACP 落地后可评估切换官方目录,面板数据源(池注册表)可平移。

修订（2026-11-25，D35）：持久会话关闭时保留侧栏入口和已保存的详情地址。列表与详情正文显示关闭提示，详情标题显示短会话号，三处均停止订阅业务数据源。

## D16 六维评审与修复记录(2026-11-04)

评审方式:多个 kiro 会话并行从六个维度审查 src/,结论以变异实验(故意改坏代码看测试是否变红)和探针脚本实证,不凭读代码下结论。

必修项与修复(池语义的最终表述以 D6 为准):
1. **拆卸链**:`disposeAll` 先停准入,再等进行中的重连窗口,再关闭全部会话;重连窗口里新建的连接不再漏关。插件 fiber 的注销器返回 `disposeAll()` 的 promise,宿主卸载时会 await 它。
2. **降级分类**:原先任何 load 失败都降级新会话,会把"进程没起来"误判成"会话丢了"并覆盖注册表;现在只有协议级 load 拒绝才降级,其余失败让 send 报错、注册表不动。
3. **取消丢失**:两处取消会被漏掉:send 开始前信号已触发(只挂了监听器,不会再触发);轮失败后等待进程退出信息期间到达的取消(被判成 error)。现在两者都归本轮,结算为 `aborted`;取消照旧在本地立即结算,不等远端回应 `session/cancel`。
4. **error 轮作废连接**:与取消轮同样关进程,下次 send 重建,避免在坏连接上继续发。
5. **close 语义**:在途轮协作取消 + 最多等 `disposeGraceMs` + 释放;原先 close 不发取消直接拆进程,`disposeAll` 则无上限地等在途轮结算。
6. **工具错误面**:send 的轮不是 `completed` 时抛工具错误(官方约定:非 completed 即 isError),错误里带诊断首行摘录与已收到的部分输出;send/close 对未知 chatId 统一报 `unknown chat <id>; call <prefix>list ...`。
7. **降级注记前置**:降级时回答首行即注记(含固定短语 `remote session lost, started fresh`),失败轮的错误里同样带上,模型不会漏看。
8. **并发标注**:start/send/list 标并发安全,close 标独占(D6)。
9. **tools 服务响应式注册**:改用 `ctx.inject(['tools'], ...)`,tools 服务晚于本插件到达或被重载时都能正确(重新)注册;池挂在插件 fiber 上,tools 重载不杀会话进程。替代 D13 的 `ctx.get` 一次性探测。
10. **配置与注册表健壮性**:`idleTimeoutMs` 在 apply 入口校验(正有限数,不超过 Node 定时器上限);`registryPath` 须为绝对路径;注册表损坏时改名留证并经 `onWarn` 告警(D6)。

结构化错误契约:连接启动失败统一抛 `AcpConnectionError`,带 `stage`(`initialize` / `new-session` / `load-session`)、`category`(`protocol` / `transport` / `process-exit` / `process-start` / `unknown`)与可选 `jsonRpcCode`(远端 JSON-RPC 拒绝时的错误码)。`message` 只含固定安全事实,原始错误放 `cause`。spawn 本身抛错诊断为 `stage: initialize; category: process-start`。`code === 'ENOENT'` 的同步或异步 spawn 失败额外附固定英文行动指引，不回显用户的 command、PATH 或系统原始错误；`cause` 与 `onError` 仍保留原始错误。`permission: ask` 的服务缺席、无回答者、无效回答或取消统一回 ACP `cancelled`，不改变启动错误分类或将其误报为协议失败。池的降级判定只读这两个字段,不解析文案。

能力门控:`session/load` 前检查 `initialize` 响应的 `agentCapabilities.loadSession`,不为 `true` 即按 `load-session` + `protocol` 失败处理(从而降级新会话)。**已真机确认(2026-11-04)**:kiro-cli 声明 `loadSession`——0.1.3 装机后行为验证,SIGKILL 进程后 `session/load` 重连恢复暗号上下文且无降级注记(若未声明,门控必触发降级,注记必现)。

已知遗留(本轮不修):
- 注册表仍是单写者设计,多个宿主进程共用同一路径无文件锁(D14 已记)。

已修(2026-11-04):挂起的重连窗口卡死拆卸(测试阶段探针发现:load 永不返回时 `disposeAll` / `close` 无界等待),改为中止窗口 + `disposeGraceMs` 兜底(D6 close 条)。

## D17 send 走宿主后台任务(jobs)(2026-11-04)

问题:同步 send 把 kiro 整轮回答当工具返回值,agent loop 一直等它,kiro 跑多久这一步就卡多久。官方的长任务正道是 jobs 能力族(`packages/jobs/README.md:12`):工具把长任务注册成 job,属主 agent 不阻塞自己的回合,完成后在会话内收到通知。

依据(官方 checkout `my-subagent-acp` @ dsh-v0.2.1-rc.5 实读,路径相对仓库根):
- 注册形状:`ctx.jobs.start(spec)` 同步返回 `<kind>-<16 位 hex>` 的 id(`packages/jobs/jobs/src/index.ts:113`);`JobSpec` = `kind` / `label` / `owner?` / `toolCall?` / `output?` / `run(job) => JobHooks`(`packages/jobs/jobs/src/types.ts:179-213`)。`run` 在 `start` 内同步调用,抛错则什么都不注册。
- 所有权:生产方把 `exec.agent.id` 填进 `owner`,把 `{ callId: exec.callId, rootCallId: exec.rootCallId }` 填进 `toolCall`(bash:`packages/shell/tool-bash/src/index.ts:272-273`;workflow:`packages/workflow/tool-workflow/src/index.ts:276-279`)。其他会话对该 job 的 get/read/kill 一律抛错(注册表按 owner 设防,`jobs/src/index.ts:62-63`)。
- 增量输出:`JobHandle.append(text, { channel? })` 推送进该 job 的输出环(`types.ts:139-155`);不带 channel 的块模型可见,`log` 通道只给观察者(`packages/jobs/tool-jobs/src/render.ts:75-84`)。`job_output` 先给自上次读以来的增量,结束后再附一次 `JobOutcome.result`(`tool-jobs/src/index.ts:184-191`)。
- 完成通知:tool-jobs 订阅 `settled` 事件,忙时注入下一步、闲时唤起新回合(`tool-jobs/src/index.ts:272-308`);通知正文只有状态行加 "Read its output with job_output"(`:126`),不带结果本身。
- 取消:`job_kill` → `jobs.kill(id, caller, reason)`(`tool-jobs/src/index.ts:403`)→ 生产方的 `JobHooks.cancel(reason)`,该函数须同步、幂等,且最终让 `done` 结算(`types.ts:158-171`);bash 的接法见 `tool-bash/src/index.ts:287-290` 与 `src/background.ts:99-129`,workflow 见 `tool-workflow/src/index.ts:310`。
- 前提:没有 job 控制器服务该 owner 时 `start` 拒绝(`jobs/src/index.ts:72-74`);控制器由 tool-jobs 加载时挂上。
- 容量:jobs-local 每个 job 运行期保留 256 KiB 输出,结算时模型未读的字节不裁(`packages/jobs/jobs-local/README.md:44-46`,`jobs-local/src/index.ts:628`)。

决策:
- **流式**:kiro 的 `agent_message_chunk` 文本逐块 `append` 进 job 输出(不带 channel,模型可见),模型等待期用 `job_output` 能看到进展;不再另给 `result`,否则结束后的读会把整段回答再给一遍。各次读拼起来就是完整回答,与同步模式的返回文本相同;降级时注记是第一行,空回答时写入 `(agent returned no text)`。为此 connection 的 `prompt` 加可选文本观察者、pool 的 `send` 加可选 hooks(`onText` / `onFreshSession`),两者都把观察者抛错吞掉。
- **结局映射**:`completed` → `completed`;`aborted` → `killed`;`error` / `max-tokens` / `refusal` / 其他 → `failed`,detail 为原工具错误的首行(如 `the agent ran out of room before it finished its answer`)。send 本身失败(重连失败等)→ `failed`,由 job 自己的取消引起时为 `killed`。`done` 永不 reject。(2026-12-04,D59)`acp_chat_stop` 停掉后台 send 的轮时,轮本地结算 `aborted`,job 按本映射结算为 `killed`,不需要 `job_kill`;停在重连窗口时与下方「已知差异」里 close 打断窗口相同,job 为 `failed: …was released before the prompt started`。
- **所有权与调用标识**:按 bash 姿势,`owner` 取 `exec.agent.id`(无 agent 时为无主 job),`toolCall` 取调用标识。kind 为 `acp-chat`,label 为 `<会话 label 或 chatId>: <消息首行,至多 60 字>`。
- **单飞与前置检查**:新增 `pool.assertSendable(chatId)`,同步复核 send 会给出的拒绝(池已销毁、未知会话、在途、注册表记录属于另一 agent 命令)。工具先做这项检查再 `jobs.start`;`run` 在 `start` 内同步调用 `pool.send`,而 send 在第一个 await 之前就占住会话,检查与占用之间没有可插入的空档(同一步里并行两个 send 到同一会话,第二个是工具错误)。注册表拒绝(无控制器、属主 job 数达上限)同样作为工具错误抛出,不降级为同步执行:上限报错本身告诉模型去 kill 或等待,自动转同步会让卡顿换个地方复现。
- **不加 `wait` 参数**:官方 bash/workflow 都是默认前台、`run_in_background` 选择后台;本包按需求反过来默认后台。需要内联等待时,`job_output` 的 `wait: true` 就是官方的阻塞原语(上限受 tool-jobs 配置约束),再加一个 `wait` 只是第二条做同一件事的路径。(2026-11-06:D22 起,对运行中 acp-chat 任务的 `wait: true` 默认被拒,结果只走完成通知。)
- **接线**:与 bash 相同(`tool-bash/src/index.ts:546-555`):tools 作用域内,无 `ctx.jobs` 时注册同步 send;jobs 到达时换成后台 send;jobs 离开而 tools 仍在时换回同步。start/list/close 不随之变化。
- **降级**:无 jobs 服务的上下文(官方 spec 的 setup、未装 jobs-local 的宿主)保持原同步语义与原工具说明,既有用例不变。
- **依赖**:`@deepseek-ai/dsh-jobs` 进 peer + dev(当前 D2 基线 `~0.2.2-rc.5`),peer 标 optional:源码只做类型导入,构建产物不在运行时引用它(`lib/*.js` 中无该包名);`@deepseek-ai/dsh-jobs-local` 只进 dev(测试用真注册表)。

后果:模型发出 send 后可继续工作,回答经完成通知 + `job_output` 取回;面板不受影响(数据源仍是池注册表,PANEL-DESIGN.md 不动)。已知边界:会话正处于释放中(空闲释放刚触发)时 send 要先等释放完成才占住会话,这一小段窗口内同会话的第二个后台 send 能通过前置检查,随后它的 job 以 `already has a prompt in flight` 结束为 `failed`,不会产生第二条连接(2026-11-04:此描述自 D6 释放条 P2-1 修订起成立;此前释放一开始就移出活跃表,第一个 send 不等待直接重连)。

已知差异(2026-11-04 资源审计 P3-1,不修行为,只记录):拆卸引起的 job 结局文案不统一。插件卸载、jobs 服务卸载或属主销毁时轮在途,job 为 `killed`,detail 是 `the agent stopped before finishing…`,读起来像 agent 自己停下;卡在重连窗口时被插件卸载,job 为 `failed: acp-resume: pool already disposed`;被面板/工具 close 或 purge 打断重连窗口,job 为 `failed: …was released before the prompt started`。三者都是安全失败(进程已释放、`done` 已结算),区别只在给模型的说法。

## D19 默认切 kiro v3 引擎 + 插话工具 `acp_chat_steer`(2026-11-04)

问题:kiro-cli 已升到 2.37.1。v2 默认引擎下,会话进行中再发 prompt 会被拒("Prompt already in progress"),模型没有办法在长任务跑到一半时补一句指示;只能 `job_kill` 重来。同时想用上 v3(KAS 引擎)。

依据(全部真机实测,kiro-cli 2.37.1):
- `--agent-engine v3` 启用 KAS 引擎,`initialize` 声明 `sessionCapabilities{list,close,delete,fork}`。
- 私有扩展请求 `_session/steer {sessionId, message}` 在 v2 / v3 都能用:v3 返回 `{queued:true, messageId}`,且回答流里出现 `[STEERING <id>: …]` 归因块。两个引擎的 `initialize` 都**不声明**它,ACP 规范里也没有 steer——所以只能按「方法是否存在」试探,不能按能力声明判断。
- **v2 创建的会话可被 v3 `session/load`,上下文完好**(实测)。这是引擎默认值可以直接切、不会让旧会话作废的前提。

决策:
- **`agentEngine` 配置**:`v1 | v2 | v3`,默认 `v3`。启动子进程时在 args 末尾追加 `--agent-engine <值>`;池的 `specBase` 与 one-shot provider 两处都追加。用户的 `args` 里已含 `--agent-engine`(含 `--agent-engine=v2` 写法)时不追加,以用户显式为准。已知限制(2026-11-09 已解除,见文末修订):原先不认这个旗标的 agent 没有关闭追加的开关。
- **指纹放宽(修订 B12/D16 的重连校验)**:重连时 `command` 仍须严格相等;`args` 比较前**剔除 `--agent-engine` 及其值**(两种写法),其余差异照旧拒绝。理由:会话跨引擎可加载已实证;若某个引擎确实读不了,`session/load` 会被协议级拒绝,自然走 D6 的降级新会话兜底(注记照旧),不需要在指纹层提前拦。注册表记录的 args 含追加后的旗标,旧记录(无旗标)与新配置比较时同样等价。
- **`acp_chat_steer(chatId, message)`**:
  - 连接层 `AcpConnection.steer(message)` 对活连接发 `_session/steer {sessionId, message}`;`-32601 Method not found` 抛 `AcpSteerUnsupportedError`(按类识别,不解析文案);其他错误原样上抛。应答里 `queued` 缺省按 true 处理(请求成功即被接受),`messageId` 有则透传。
  - 池层 `steer(chatId, message)` 要求会话有活连接且有在途轮(`busy`);否则报「没有在途轮,无可插话,改用 send」。未知 chatId 与 send/close 同格式。steer **不占轮、不改 busy**,同一会话可连续多条,先后顺序由 kiro 侧排队,因此不与 D6 的单飞冲突。
  - 工具层标并发安全。成功返回 `queued`(有 `messageId` 一并给出)。说明文案写明:排队的插话在下一个工具/消息边界生效,不打断当前步;要立即停止用 `job_kill` / `acp_chat_close`。agent 不支持时抛「当前 agent 不支持插话」类工具错误,并提示改为等待或停止后重发。
  - 修订(2026-11-18,多后端后文案中性化):模型可见的工具说明与报错不提协议方法名和引擎版本。说明写 `Requires a backend that supports mid-turn steering`,不支持时报 `this backend does not support mid-turn steering; …`。连接层仍按 `_session/steer` 与 `-32601` 判定，机制不变。
  - 与后台 job 并存:steer 不创建 job、不改 job 状态,在途 job 照常结算;插话在输出流里留下的归因块算作 agent 的回答文本,原样进入 job 输出(形态由 kiro 决定,本包不解析)。
- 不做:不为 steer 增加「自动探测并缓存支持情况」;每次调用直接试,失败即降级文案,避免缓存过期。

后果:`acp_chat_*` 工具从四个变五个;kiro 新建会话默认走 v3 引擎(`--agent-engine v3`),旧会话继续可续;测试 172 → 188(steer 5、engine 7、pool 指纹放宽 3、jobs 并存 1)。未验证:真机 v3 引擎下 `session/prompt` 的流式分块与 v2 的差异(本包的 mock 无法覆盖),留待装机冒烟。

修订(2026-11-05,显式钉模型/档位):
- **新增 `model?` / `effort?` 两个可选 Config 字段**。v3 的 ACP 会话默认 `model=auto`(服务器按任务路由,`effort` 不可控);用户要求能显式钉死。CLI 已支持 spawn 级 `--model <id>` 与 `--effort <level>`,作用于该进程启动的会话;本包一会话一进程,语义干净。schemastery 3.18.5 下不写 `.required()` / `.default()` 的 `z.string()` 即可选,缺省时结果里不出现该键,因此只有用户显式设了才拼旗标,否则保持 `auto`。
- **argv 拼接与 `--agent-engine` 同款**:两条 spawn 路径(池 `specBase` 与 one-shot provider)在用户 `args` 未显式含 `--model` / `--effort`(`--model x` 与 `--model=x` 两种写法都识别)且 Config 有值时追加;用户显式写了则不追加。空串按未设处理。
- **生效语义是 spawn 级**:对既有会话,钉死的模型/档位要等下次重连(新进程)才应用,运行中进程不变——文档与 Config JSDoc 都写明这点,避免用户误以为改配置能即时切活跃会话的模型。
- **指纹排除清单扩为三旗标**:重连指纹比较时剔除的从 `--agent-engine` 扩到 `--agent-engine` / `--model` / `--effort`(各自的分离与 `=` 写法及值)。理由:`auto` 本身就在会话内按任务动态换模型,会话存的是对话不是模型;模型/档位差异不像 `command` 差异那样构成"换了一个 agent"。实现上原 `stripAgentEngine` 泛化为 `stripVolatileFlags`;追加逻辑泛化为 `buildChildArgs(args, {engine, model?, effort?})`。(2026-11-05 精简:`stripAgentEngine` 别名与 `withAgentEngine` / `hasAgentEngineFlag` 两个薄封装为零生产引用的死导出,已删除;生产只用 `buildChildArgs` / `stripVolatileFlags`。engine.spec 的两例改以这两个活函数直接断言,等价覆盖、例数不变。)
- 测试 188 → 266 的其余增量含本轮 7 例(engine helper 2 + 两条 spawn 路径 4 + pool 模型/档位指纹 1;其余为上游其他改动)。
- 2026-11-25 补注(D34):`modelSelect: session` 时 `--effort` 与 `--model` 一样不再追加，强度改为建会话/重连后的 `session/set_config_option(effortLevel)`;`modelSelect: flag` 的旗标语义不变。变异自检:model/effort 不追加、指纹漏剔、忽略用户已设旗标、空串当有效值、one-shot 路径漏拼、指纹剔除过头——六类故意改坏均被测试抓红。

修订(2026-11-09,`agentEngine` 可显式关闭追加):
- 问题:原语义下,只要 `args` 里没写 `--agent-engine`,每次拉起子进程都会追加 `--agent-engine v3`,没有关闭途径(上文"已知限制")。非 kiro 的 ACP agent 不认该旗标,多半因未知参数退出,导致"换 `command` 即可换 agent"并不成立。发布前修掉。
- 决策:`agentEngine` 取值从 `v1 | v2 | v3` 扩为 `v1 | v2 | v3 | none`,**默认仍为 `v3`**,用户不动配置时行为不变。`none` 表示完全不追加。选 `none` 而不是新增布尔字段,是因为 schemastery ~3.18.5 的 `z.union([...] as const).default(...)` 已是该字段的既有写法,一个字段表达"选哪个引擎或不选",不会出现 `agentEngine: v2` 与"关闭"两个字段互相矛盾的组合。
- 实现:`engine.ts` 新增类型 `AgentEngineSetting = AgentEngine | 'none'`,`buildChildArgs` 对 `'none'` 跳过 `--agent-engine`;`AgentEngine` 本身不变。两条 spawn 路径(池 `specBase` 与 one-shot provider)共用 `buildChildArgs`,因此同时生效。`--model` / `--effort` 的追加不受影响。
- 与用户 `args` 的关系:`none` 只管"是否追加"。用户自己在 `args` 里写的 `--agent-engine`(两种写法)照常原样传给子进程,不会被删。
- 指纹一致性:重连指纹比较仍用 `stripVolatileFlags` 剔除 `--agent-engine` 及其值,不区分该旗标是追加的还是用户写的。关闭态下注册表记录的 args 不含旗标,与此前记录(含追加的旗标)或之后改回 `v3` 的配置比较时,剔除后都相等,不会因切换 `agentEngine` 而拒绝旧会话。
- 测试:engine.spec 增 3 例(helper 的 `none` 一例、池路径 `none` 的实际 argv 一例、one-shot 路径 `none` 的实际 argv 一例)。
- 未验证:没有在真实的非 kiro ACP agent 上实测过关闭态;只验证了不追加旗标。

修订(2026-11-27,D51,agy `prompt-handoff` 插话与四组真机实测):
- 此前用 kiro 私有方法 `_session/steer` 试探 `agy`,收到 `-32601` 遂误判为「agy 不支持插话」。查阅 Antigravity 官方 changelog 1.5.0/1.5.13 原文确认:`agy acp` 通过「在途轮中再发一个 `session/prompt`」实现中途插话(`steering a running turn by sending another prompt`)。
- 四组真机探针(`agy acp 1.5.18`,每组独立新会话):
  1. **基线纯文本(`exp1`,+6s 发 P2)**:P2 发出后约 4ms(0ms 级)P1 即刻返回 `stopReason: end_turn`,无并发拒绝;单步生成不被中途截断(输出 1..25 与「第一轮结束」),随后 P2 接手回复「收到插话,当前数到 25」并返回 `end_turn`。
  2. **早期时序(`exp2`,+0.8s 发 P2)**:与 `exp1` 行为一致,不因极早并发返回 JSON-RPC 错误。
  3. **取消交互(`exp3`,+1s 发 P2,+50ms 发 `session/cancel`)**:P1 已在收到 P2 时立即返回 `end_turn`;`session/cancel` 由最新代次 P2 携带 `stopReason: cancelled` 返回,零输出。
  4. **多步工具任务(`exp1b`,5 次 `sleep 2 && echo COUNT_N`,+4.5s 发 P2)**:P1 收到 P2 后 0ms 让出回复权;当前步 `COUNT_1` 跑完后**在下一个工具边界直接吸收插话**,跳过 `COUNT_2..5`,输出「收到插话,当前数到 1」,P2 返回 `end_turn`。
- 由此确立 `prompt-handoff` 连接层代次接力机制(详见 D51),并废止「列表不标 steer 能力、全靠试探」的旧注记:列表现按后端配置/版本输出三态 `steer` 字段(`supported` / `unsupported` / `unknown`),内存缓存不落盘。

## D18 按轮日志 + 会话详情页签(2026-11-04)

问题:v1 面板只有卡片(状态/摘要/轮数/释放/删除),看不到一个会话里到底发生过什么。注册表只存 `turnCount` 与首轮摘要,没有逐轮内容。

裁定记录(2026-11-04,用户按研究推荐全选;研究见 PANEL-DETAIL-RESEARCH.md,界面规格见 PANEL-DESIGN.md §2.6):
1. 详情形态:**资源地址页签,不注册 provider**(方案 A)——地址 `dsh-resource://acp-resume-chat/<chatId>`,类型声明 `patterns`,数据由包内按会话的数据源拉取;
2. 数据:**自落轮次日志**,注册表不动;
3. 入口:**整张卡片可点**;
4. 展开状态:**组件内状态**(切走页签再切回会合上);
5. 修订（2026-11-26，D47）：详情以当前轮 startedAt 对齐合成条目与历史记录。日志写失败只告警，purge 后不补写，不能用最近一条记录代替本轮。

在途轮实时文本：最初留 v3。2026-11-26 按 D46 完成，详情展开时推送，轮日志仍只写结算结果。

决策与细则:
- **日志文件**:`<registryPath 的父目录>/turns/<chatId>.jsonl`,只追加,一行一条 JSON。两类记录,共用每会话递增的 `seq`(从 1 起,裁剪后不复用):
  - `turn`:`startedAt`、`at`(结算时刻)、`message`、`output`(回答文本)、`stopReason`(completed / aborted / error / max-tokens / refusal / …)、`freshSession`、可选 `diagnostic`、可选 `failureKind?: 'quota'`(D50，2026-11-27 补充：老记录无此字段，读出为 `undefined`，不迁移)；每个 `completed` 之外的结局也记。
  - `event`:`session-lost`(`session/load` 被协议拒绝,新开远端会话顶替;随后同一次 send 还会记一条 `freshSession: true` 的 `turn`)、`session-reset-after-errors`(当前池实例同一 chat 连续 3 条 `error` 轮后，下一次 send 主动跳过 load、新开远端会话；它不是 `session-lost`，不表示 load 被拒绝)、`reconnect-failed`(send 在 prompt 发出前失败:load 的非协议类失败、进程起不来、已记录的 agent 指纹与当前配置不符;带上未发出的消息与错误文案)。拆卸引起的中止(`was released before the prompt started`)与池已销毁不记。
- **不记的**:send 在做任何事之前就被拒绝的情形(未知会话、在途、信号已中止)、启动(start)。修订（2026-12-08，D85）：此前不记 steer；现改为面板 `acpResume/steer` 与工具 `acp_chat_steer` 两条路径的已受理插话统一记入本轮 `TurnTimeline` 的 `steer` 叙事块（`{ kind: 'steer', text, at }`），实时流立即可见、结算随 `blocks` 写入按轮日志（不进注册表，D6 不变），避免面板有痕、工具没痕的认知分叉。
- **写入点**:`AcpSessionPool.send` 的轮结算处(紧跟注册表更新,因此 jobs 与同步两种 send 都覆盖,tools.ts 不改)与重连窗口/失败处。写之前复查注册表里该会话还在,与"结算前 purge 不得复活记录"同一条规则,所以 purge 之后不会留下孤儿日志。
- **与 D6 / D17 的边界**:注册表字段与版本不变;单飞、取消条、空闲释放、释放时序全部不动。两种降级分别为协议级 load 拒绝与当前池实例连续 3 条 `error` 后的主动新会话；后者的计数只存内存、重启从 0 开始，`session-reset-after-errors` 与 `session-lost` 分别记录两种原因。日志写失败**只经 `onWarn` 告警,绝不改变轮的结果**(同 D6 "轮结果优先于拆卸失败");`purge` 在删注册表条目后删日志文件,删失败只告警;`close` 保留日志。
- **容量**:单条上限——`message` 8192 字符、`output` 32768 字符(按码点截,不拆代理对,截断时记 `messageTruncated` / `outputTruncated`)、`diagnostic` 与 `error` 2000 字符;每会话保留最近 200 条,文件超过 400 条时用"临时文件 + 原子改名"裁回 200 条(条数在进程内计数,首次写入时读一次文件)。
- **容错**:读逐行解析,不能解析或形状不对的行跳过;进程崩溃留下的半行,下一次追加先补换行;`seq` 取文件中最大可读值 + 1。chatId 作文件名前校验(只允许字母数字与 `._-`,首字符为字母数字),不合法则告警并不读写,防路径逃逸。
- **host 读接口**(`AcpResumePanelService`,与 list/close/purge 同款 source 模式,参数自校验):`turns(chatId, limit?)` → `{ chat, entries, total }`,`entries` 是最近 `limit` 条(默认 50,上限 200)的**预览**(message / output 各至多 120 字,附 `messageMore` / `outputMore` 标志),`chat` 是该会话的注册表行,所以详情页一次调用拿全;`turn(chatId, seq)` → 单条全文。未知会话 `acp-resume/unknown-chat`(同现有错误码),日志里没有该 seq `acp-resume/unknown-turn`(新),参数非法 `gateway/bad-request`。与研究 §3.4 的偏差:研究草图写的是 `detail / turns(before, limit) / turn`;实施时合并 `detail` 进 `turns`(省一次往返),并把分页改成只给 `limit`(加载更早 = 提高 `limit`),因为 5 秒轮询每次整体重取,游标会和裁剪、追加互相竞争。
- **client**:新增页签类型 `acp-resume.chat`(`id: dsh-acp-resume/chat`),`patterns: ['dsh-resource://acp-resume-chat/**']`,`canOpen` 校验地址,不设 `priority`(默认 extension)、不设 `multiple`、不进引导页;正文与 chip 标题各占 `sidebar.right.pane.tab` / `.title` 槽位。同一地址聚焦已有页签,关一个不影响其他,刷新后凭持久化的地址恢复。`ChatDetailSource` 每个 chatId 一个、正文与标题共用,有订阅者才每 5 秒轮询;答 `unknown-chat` 时发布 `gone` 并停轮询。列表卡片 `onClick` 打开详情,释放/删除按钮 `stopPropagation`,标题是真按钮以支持键盘。client 依赖面不变(`inject` 仍是 `slots / locale / sidebarRightTabs`,另有 `connection` 的响应式等待)。
- **隐私**:日志以明文保存发给外部 agent 的消息与回答,和 kiro 自己的会话存储同级;`purge` 随记录一并删除。v2 不提供关闭开关(用户未要求);若需要,加 Config `recordTurns` 即可,是纯增量改动。
- **兼容**:旧注册表、旧会话无日志,详情页显示空历史占位,不迁移;降级回 v1 后日志文件被忽略;新 host 配旧 client 无影响(只多两个没人调的方法),旧 host 配新 client 时详情页显示读取失败条而列表不受影响;`PooledChatInfo` 不变。

后果:池多一个 `TurnLog` 成员与 `chatInfo` / `turnEntries` 两个只读方法;面板 host 半 3 → 5 个 Remote 方法;client 半新增 4 个文件;测试 192 → 259(见 AGENTS.md「期望测试基线」)。未验证:真机 GUI 中官方侧栏对第二个页签类型、chip 标题槽与"同地址聚焦"的实际表现(以官方源码与 jsdom 测试为依据,装机验收清单见 PANEL-DESIGN.md §2.6)。

D15 追注(2026-11-04):v2 增加会话详情页签,见 D18;D15 "只读视图 + 资源操作、不含输入框"的边界不变。

D15 修订(2026-11-17,在途轮可见):列表与详情页签额外投影当前池实例内每 chat 至多一条在途 prompt 的完整已发送消息和 `startedAt`；列表显示「进行中」与持续时长，详情将合成 `running` 条目置顶并由浏览器侧截断、展开全文。该信息只在 `LiveChat` 内存中存在，轮结算、关闭、purge、池重启后即消失；不写注册表、不写按轮日志、不计入 `turns.total`，D18 不变。未加入 agent 流式输出、思考、工具调用或面板内输入/取消；时长只按现有面板轮询节奏更新，不增高频刷新。

D15 修订(2026-11-17,D24 设计):多后端实施时，面板每行增加 chat 所属后端的中性徽标；仅一个有效后端时不显示。列表、详情页签、在途轮投影、轮次日志和资源操作其余语义不变，待 D24 获确认后实施。


D18 修订(2026-11-05,D21):轮询节奏由固定 5 秒改为自适应(5 秒 ↔ 静默退 30 秒),并要求数据源快照引用稳定;详见 D21。数据/工具语义不变。

修订(2026-11-18,状态点五态与列表统计):面板与详情页的状态点改用官方 `StateDot`,按优先级分五态:`ongoing`(有轮在途，官方转圈)>`error`(最新日志条目是 `error` 轮或 `reconnect-failed`,红)>`warning`(最新条目是新会话作答的轮或换新会话事件，橙)>`idle`(进程在、无在途轮，官方 `done` 绿)>`released`(官方 `idle` 中性灰)。注意力高于存活：`error` 轮会释放进程，若按存活排序，红点永远看不到。注意力由池在 `listChats` 时从按轮日志最新一条派生(`attention` 投影字段，日志读取按文件戳缓存，每次轮询每会话一次 stat),注册表结构不变，日志仍只是镜像。面板头部加「N 进行中 · N 空闲 · N 已释放」统计行;活跃会话超过 5 条时其余折叠在「展开全部(N)」之后，已释放分组不变。
修订(2026-11-18,对齐官方 Team UI 的颜色与密度):绿色只表示「完成」。状态点改为 `ongoing`(在途)>`error`>`warning`>`done`(进程在且最新日志条目是正常完成的轮，绿)>`idle`(进程在、无完成记录，官方 `idle` 灰)>`released`(官方 `idle` 的空心 `step` 样式，比空闲更弱)。池投影新增 `lastCompleted`(最新条目是 `completed` 且非新会话作答的轮)。活跃组超过 6 条才折叠(折叠按钮自占一行，只藏 1 条不省空间),折叠时显示前 5 条与「显示其余 N 个 / 收起」;展开状态存模块级变量，面板隐藏重挂不丢，重载复位。行上只留圆点、名称(label,其次首轮标题，再次短 id,单行省略)、后端徽标、在途时长与释放/删除按钮;「当前:…」、首轮标题、状态、轮数、最后活跃移入行的原生 `title` 悬停文本;cwd、远端 id 只在详情页，归属不再显示(严格本会话过滤下恒为本会话)。在途时长由每行独立的 1 秒本地计时驱动，只在有在途轮时挂载、只重绘该时长，基准为快照 `fetchedAt`,不增加 RPC;时长格式最多两个相邻单位(`3分12秒`、`1时5分`),详情页用同一格式，但只随轮询更新。

## D20 会话归属:默认发现面严格过滤,操作面不设访问控制(2026-11-05;2026-11-17 修订)

问题:持久 chat 注册表是 profile 级全局数据。用户要让模型工具和侧栏默认只发现当前 DSH 会话创建的 chat，同时保留跨会话拿到 chatId 后继续操作的能力。

用户裁定(2026-11-17):发现面按 owner 会话严格过滤，操作面不做所有权校验。

决策:
- **归属采集与兼容**：`acp_chat_start` 从 `exec.agent?.id` 取得 `ownerSessionId`，传给 `pool.start`。注册表版本保持不变；旧记录缺失 owner 不迁移、不回填。
- **工具发现面**：`acp_chat_list` 固定只返回 `ownerSessionId === exec.agent.id` 的记录。无 agent 的 headless 调用退化为全量，避免无会话身份时误报空列表。旧记录在正常会话列表中不可发现。
- **面板发现面**：host `list()` 仍全量返回，浏览器半直接使用会话型 seat 的 `inject(sessionId)` 提供的当前会话 id 过滤卡片。无 sessionId 时不显示 profile 全局记录。面板不提供「全部」逃逸或额外 Remote；每张可见卡片显示 owner 前 8 位（2026-11-19 `907feba` 起行上不再显示，见文末 2026-12-02 修订）。
- **操作面不是权限边界**：`send` / `steer` / `close` / `purge` 不按 owner 检查。任何会话只要知道 chatId 就能操作它；池、工具和 host Remote 均不增加访问限制。

后果:owner 只控制默认发现性，不限制访问。测试覆盖工具的严格过滤、headless 回退、owner 输出和跨会话 send，以及侧栏严格过滤与 seat 会话 id 注入。

修订（2026-11-26，D44）：0.7.0 起，面板的释放、删除和三个会话设置 Remote 均须携带当前 seat 的 `sessionId`，宿主与注册表 owner 核对。旧记录缺少 owner 时这五项操作也会被拒绝。释放与删除要求宿主已重载到 0.7.0：升级后尚未重启 DSH 的窗口内，旧宿主拒绝多出的参数，按钮提示重启，客户端不发送旧签名。模型工具按 chatId 续聊、插话和关闭的规则仍按本条原决策。

修订（2026-12-02，0.8.3）：详情页与卡片悬停显示 owner 前 8 位，仅为多会话并行时的辨识，不改变发现面过滤与操作面语义。起因：同一用户两个 DSH 会话各派了 `reviewer`，详情页签不随主会话关闭，两个 `reviewer` 详情同时打开时分不清。只改悬停文本（详情页标题 `identityHint` 在 chatId 之后一行、列表卡 `rowHint` 末行），格式 `owner <8 位>`，页签标题与卡片正文不动；无 owner 的旧记录不出这一行；不写「本会话 / 其他会话」这类随当前主会话变化的判断。**「前 8 位」指去掉 `session-` 前缀之后**：宿主给每个会话的 id 都是 `session-<uuid>`（内存存储兜底为 `session-<n>`），本机注册表 28 个不同 owner 直接截前 8 位全是 `session-`，去前缀后 28 个互不相同。2026-11-17 的卡片 owner 标注直接截原始 id，同样只会显示 `session-`。由 `panel-chrome.tsx` 的纯函数 `shortOwner` 统一处理，两处复用。这一条与 D57（多团队配置）无关。

## D21 面板轮询降本:快照引用稳定 + 自适应节奏 + host 读缓存(2026-11-05)

问题:用户反馈"跑起来 CPU 需求挺高"。现场测量(用户提供,不复测):kiro/KAS 引擎空闲 CPU 可忽略——排除;插件 node 半不在 top 榜——排除;嫌疑集中在 DSH 渲染管线(Renderer + GPU helper + WindowServer)周期性重绘。

坐实的本插件可控病根:`chats-source` / `detail-source` 每 5 秒轮询后**无条件 `publish` 新对象**——`{status, chats, fetchedAt}` 每次新建,`chats` 每次 `[...].sort()` 新数组,且 `fetchedAt = now()` 必变。违反官方 client 反应式纪律(`packages/client/AGENTS.md`:observable 的 `getSnapshot` 在事实未变时须返回同一引用)。后果:`useSyncExternalStore` 每 5 秒判定"变了" → 面板整树重绘 → WindowServer 跟着重绘,形成每 5 秒一次的重绘脉冲,叠加动画即持续 CPU 占用。

修复(三层,全在本插件可控面):
1. **快照引用稳定**(`snapshot-equal.ts` + 两个源的 publish 守卫):响应到来后按字段逐 chat / 逐 entry 浅比较(小而扁平的 DTO,不是通用深比较)。内容等价则**保留上一次的快照对象**(连 `fetchedAt` 也不动——它只是相对时间基准,不该独自触发重绘),`publish` 不通知、引用不变;仅真实变化或 status 翻转才发布新引用。`fetchedAt` 从此标记"上次变化时刻"而非"上次拉取时刻",相对时间在静默期冻结,语义更准(数据确实没动)。
2. **自适应节奏**:默认 5 秒(`POLL_INTERVAL_MS`);连续 3 次(`QUIET_POLLS_BEFORE_BACKOFF`)无变化退到 30 秒(`IDLE_POLL_INTERVAL_MS`);任何内容变化、面板 close/purge 操作、detail 的 loadMore 都重置回 5 秒。与「刷新」按钮不冲突——刷新是一次即时 `refresh()`,不改节奏状态。轮询仍只在有订阅者(页签挂载)时运行,无订阅即停(沿用既有订阅门)。
3. **host 读缓存**(`turn-log.ts`):`read` 按文件 `mtimeMs:size` 缓存已解析 entries,文件未变返回**同一数组引用**(既省一次整文件 read+parse,又让 host `turns` 对未变日志回同构结果,配合第 1 层让 client 侧也不换引用)。`append`/`remove` 显式清缓存;外部改动经 stamp 不符自然失效。`list()` 是内存投影、无 IO,确认无需改。

收益依据(改前 → 改后,单会话单面板打开、池静默):
- 列表面板重绘:每 5 秒 1 次 → 内容不变时 **0 次**(仅首帧与真实变化时各 1 次)。
- 详情页签重绘:同上,每 5 秒 1 次 → 0 次。
- 轮询往返:5 秒一次恒定 → 静默期 30 秒一次(RPC 频次降至 1/6)。
- host 文件 IO:`turns` 每次整读 jsonl → 文件未变时 **0 次 read/parse**(命中缓存)。
- 不臆测 KAS/宿主渲染管线的绝对占用;本条只保证消除本插件产生的周期性重绘与冗余 IO。

后果:新增 `src/client/snapshot-equal.ts`;两个源加 publish 守卫与 backoff 状态;`TurnLog` 加 mtime 缓存;测试 281 → 295(client +10、turn-log +4,另含 snapshot-equal 单测)。行为对用户可见的唯一变化:静默期相对时间不再每 5 秒刷新(冻结在上次变化),有变化立即恢复。已知边界:mtime 缓存的 `append`/`remove` 显式失效与 `:size` 分量是针对"同毫秒同长度"极端情形的防御(单写者 + append 必增长的前提下通常冗余);真机 GUI 重绘脉冲消除待装机用 Activity Monitor 复测确认。

修订（2026-11-25，D35）：同一连接上的列表、详情和标题共享能力快照和在途查询。打开、手动刷新或连接重建时读取；不为能力查询新增定时器。

## D22 禁止 acp-chat 阻塞等待:结果只走完成通知唤醒(2026-11-06)

问题:宿主 tool-jobs 的 `job_output` 带 `wait: true` 时最长阻塞 600000ms(`maxWaitTimeoutMs` 默认值),而 acp-chat 一轮常跑十几分钟。模型反复顶格等待,期间用户的新消息排队,体感整段卡约 10 分钟。job 结算后 tool-jobs 本就会注入 "background job … finished" 完成通知并唤醒模型(D17),硬等没有必要。

机制(官方 checkout `my-subagent-acp` @ dsh-v0.2.1-rc.5 复核,路径相对仓库根):
- 工具派发前发瀑布事件 `tools/pre-execute`,监听者返回 `{kind:'deny', reason}` 即拒绝执行:工具本体不跑,模型收到 `Error: <reason>` 且 `isError:true`,对话可继续(类型 `PreToolDecision`:`packages/core/tools/src/index.ts:608-612`;deny 的呈现:`:1528-1539`)。
- 官方注册先例:`ctx.on('tools/pre-execute', async (exec, next) => …)`:`packages/experimental/hooks-codex/src/index.ts:228`(返回 deny 见 `:232`)、`hooks-claude-code/src/index.ts:244`、`experimental/auto-review/src/index.ts:684`、`packages/jobs/tool-jobs/src/index.ts:221`。
- `exec.arguments` 已解析,非法 JSON 时是原始字符串,须判型;`job_output` 参数名 `job_id` / `wait` / `timeout_ms`(`tool-jobs/src/index.ts:316-319`)。
- `jobs.get(id, caller)` 不推进读游标;未知 job 或非本会话 job 抛错(`jobs-local/src/index.ts:397-410`)。`caller` 取 `exec.agent.id`,与 tool-jobs 自身用法一致(`tool-jobs:154-160`)。
- 已结算 job 的 wait 立即返回、不阻塞(`jobs-local:500`)。bash 前台等待走 registry.wait、不经工具派发(`tool-bash:297-320`)。

决策:`src/job-wait-gate.ts` 的 `decideJobWait` 在 `scope.inject(['jobs'])` 内以 `tools/pre-execute` 监听器挂载。四个条件全满足才 deny:工具名 `job_output` 且有 agent;参数是对象、`wait === true`、`job_id` 为非空字符串;`jobs.get` 不抛错;job 的 kind 为 `acp-chat` 且状态为 `running`。`stopping` 放行(2026-11-06 评审修订):模型自己 `job_kill` 后宿主抑制完成通知,拒绝文案里「会收到通知」就成了假话;且 D6 下取消本地立即结算,`stopping` 极短暂,拦它没有收益。其余一律放行(返回 `undefined` 交给下一个监听者)。`get` 抛错(未知 id、外会话 job)放行,由 `job_output` 报它自己的错——不在门里猜。拒绝文案(`waitDeniedReason`)告诉模型:这是仍在运行的 acp-chat 轮,等待已禁用;不要轮询,结算时会收到会话内通知;本轮就此结束即算收集,通知前再无 wait 地读只会拿到空增量(压过 tool-jobs 系统提示里「最终回答前先收集」的倾向);可做独立工作或告知用户待定后结束本轮;通知后用不带 wait 的 `job_output` 读取;在此之前不要再向该 chat 发送。`acp_chat_send` 的工具说明与返回文本同步改为「不要等,完成会唤醒」。

边界:
- 只拦运行中的 acp-chat;已结算放行,其他种类任务(bash、workflow 等)完全不受影响。
- 依赖 tool-jobs 的 `completionDelivery` 保持默认 wakeup(完成通知唤醒)。若宿主把它改成不唤醒,模型要靠用户下一条消息或不带 wait 的 `job_output` 查询才会取到结果,体验会退化。[读官方代码得出,未在真机验证]
- 通知并非总会来:连续唤醒超过 tool-jobs 的 `maxConsecutiveWakes` 后通知静默;模型自己 `job_kill` 的任务不发完成通知(宿主抑制)。前者靠用户下一条消息或无 wait 的 `job_output` 兜底;后者正是 `stopping` 放行、且 kill 后可直接读的原因。[读官方代码得出]
- 单飞拒绝文本(pool)、`acp_chat_send` 描述、steer 降级文本一并去掉「wait for …」措辞,改为「结束本轮/等通知」,避免与门互相矛盾诱导死循环。
- 取舍:放弃「在本轮内拿到结果」,换「不阻塞用户输入」。需要同步语义的宿主(无 jobs 服务)仍走 D17 的内联 send,不受此门影响。
- 监听器内部不抛异常:`jobs.get` 包 try/catch,抛异常也会拦调用但文案不可控。

修订(2026-11-18,send 回执精简):后台模式 `acp_chat_send` 的成功回执只保留三件事:jobId、完成时会在会话内唤醒、在此之前不要再发给这个 chat。「结束本轮即算收集」「通知后用不带 wait 的 job_output 读」「用 job_kill 停止」只留在工具说明里，不再每轮重复。D22 门的拒绝文案不变。

修订(2026-11-20,拦截面扩展到 `wait_agent`):真机验证发现，模型拿到 `acp_workflow` 的 jobId 后调 `wait_agent`(30 秒、120 秒)等待，工作流要跑几分钟，两次都超时;原门只拦 `job_output` 的 `wait: true`。现在调用方会话有运行中的 `acp-chat` job 时(chat 轮与 `acp_workflow` 运行都用这个种类),门也拒绝 `wait_agent`。`wait_agent` 没有 wait 参数，调用本身就是阻塞等待，所以不看参数。判定用 `jobs.list(<调用方>)`,只看 `kind === 'acp-chat'` 且 `status === 'running'`;`list` 抛错、没有调用方、只有已结算或其他种类的 job 时放行。拒绝文案:`You have a running acp-chat job; end your reply instead of waiting — the completion notification will wake you.` 代价：这段时间里模型对真正的子代理调用 `wait_agent` 也会被拒，只能等通知唤醒;为避免卡住用户输入，接受这一代价。`allowChatJobWait: true` 时不注册监听器，两种拦截都不生效。

开关:`allowChatJobWait`(默认 `false`,即默认禁止)。设 `true` 时不注册监听器,恢复 `wait` 硬等。无 jobs 服务时本就不注册(与 send 变体的条件化一致)。

后果:新增 `src/job-wait-gate.ts`、`tests/job-wait-gate.spec.ts`(13 例,含经真实 `ToolRuntime` 派发的一例:拒绝时工具本体未跑、结果 `isError` 且以 `Error: Waiting on job acp-chat-` 开头(文案重构后));测试 295 → 308(评审修订补 stopping 放行一例,重挂载回归并入既有监听用例;send 文案锁定并入 jobs.spec 既有用例)。

(2026-11-06 注记)模型可见文案按描述层优化原则重构:正面协议优先(先说「完成会唤醒、再无 wait 读取」)、因果完整(说明机制而非只给禁令)、后果明示(wait 被拒、提前读只得 no new output)、冲突化解(带着运行中任务结束本轮即算已收集,对冲 tool-jobs 系统提示的「最终回答前先收集」)。涉及 `acp_chat_send` 描述与返回文本、`waitDeniedReason` 三处;描述里写作 `job_output with wait`(不含字面 `wait: true`,由文案锁定测试保证)。

修订（2026-11-26，0.7.1）：撤销 11 月 20 日对 `wait_agent` 的拦截。当初将「等待期间用户新消息排队」套用到这个工具，写 D22 时漏读了 `packages/subagent/tool-subagent-control/src/wait-agent.ts` 的 inbox 唤醒逻辑。rc.3、rc.5 与本机 origin/master 的该文件逐字一致：默认等待 30 秒，当前 Agent 收到新的待处理 inbox 输入（含用户插话、完成通知）会提前返回，取消或会话销毁也会终止等待。600000 毫秒是 `job_output` 的默认等待上限。

用户观察到 ACP 派工时目标模式反复启动空轮。按 rc.5 的 `goal-round-driver/src/index.ts`，模型被拒后依提示结束本轮会让 Agent 进入 idle，满足目标推进的一项条件；下一轮前的 `subagents.waitForTreeWork(agent)` 只等待宿主子代理树，外部 ACP 进程和 acp-chat job 不在树中。因此新轮可能在 job 结算前开始，再次尝试等待并被拒。0.7.1 允许模型留在本轮等 inbox，也保留 D17 的完成通知唤醒和通知后无 wait 读取。这条触发链来自源码核对，本次未在 Desktop 重放用户的 goal 会话。

`job_output wait:true` 对运行中 acp-chat 的拒绝条件、文案和 `stopping` 放行规则保留，`allowChatJobWait: true` 仍不挂监听器。除长时间占住模型步骤外，官方 tool-jobs 的 FIXME #5965 也指出，插件可能注入来源标为 `user` 的消息，使这个等待误判为用户插话并提前结束；本包 `acp_chat_send` 回执是否在实际投递中触发这一情形未实测。

## D23 permission: ask 转发宿主用户确认(2026-11-09)

问题:bundle 默认 `permission: allow` 适合 kiro-cli 开箱运行，但用户需要一个真实可用的收紧选项。此前 `reject` 只能自动拒绝，无法让用户逐次判断外部 ACP agent 的 `session/request_permission`。

决策:
- **配置与依赖**:`permission` 扩为 `allow | reject | ask`，默认仍为 `reject`，bundle 补丁仍为 `allow`。`ask` 通过可选宿主服务 `ctx.userQuestions`（`@deepseek-ai/dsh-user-questions`）向发起调用的活跃根 agent 提问；该服务或回答者缺席、调用者不是可交互根 agent、回答无效或服务报错时一律 fail closed，回 ACP `{ outcome: { outcome: 'cancelled' } }`，绝不自动允许。
- **请求映射**:每次 ACP 请求生成一个单选问题。标题优先用 `toolCall.title`，否则固定为外部 ACP 子代理的权限请求；正文列出 tool name、kind 和受限长度的文本内容项。ACP 每个 option 映射为唯一显示标签（保留 name、kind 和序号），闭包表将被选 label 精确映射回原 `optionId`；只接受该问题唯一、无 custom 的单选回答，其余回 cancelled。宿主按当前界面语言呈现问题文本与选项，插件不自行翻译用户提供的 ACP 文本。
- **等待与超时**:使用 `ctx.userQuestions.ask`，不使用会返回 `pending` 的 `askTimed`，因为 ACP 权限 RPC 必须在当前请求中得到 `selected` 或 `cancelled`。ACP 请求没有可读取的超时字段，插件不另造本地计时器；有可用回答者时问题持续等待，直到用户选择、调用取消、宿主/连接关闭或远端自身结束请求。服务缺席或拒绝立即回 cancelled，作为默认 deny；取消导致的 cancelled 不另加轮结果注记，沿用既有 aborted 语义。
- **取消、空闲与 jobs**:one-shot 的请求信号、同步 send 的工具信号及后台 job 的 job 控制器信号都传给问题。任一信号先取消即立即向 ACP 回 cancelled，并由现有 D6 取消条尽力 `session/cancel`、作废连接；迟到的用户回答被观察后丢弃。挂起问题属于在途 prompt，`busy` 保持为真且空闲计时器已清除，因此不会被空闲释放。后台 job 在用户回答前保持 running；D22 仍拒绝模型对运行中 job 的阻塞 `job_output wait:true`，完成通知才是收集结果的通道。
- **两条路径**:one-shot `run.ts` 与池的 `connection.ts` 都使用同一权限决策器。run.ts 的接入是 D11 记录的窄例外；connection 只在当前 prompt 存在 ask 决策器时转发，轮外或连接已取消的权限请求 fail closed。`allow` 继续选择第一个 allow-shaped option，`reject` 继续 cancelled，保持既有行为。

后果:新增 `dsh-user-questions` peer/dev 依赖与按调用临时绑定的权限决策器；ask 用户需要宿主已组合该服务和其界面回答者。测试覆盖 one-shot 与持久工具的允许、持久连接的拒绝与无回答者 fail-closed、既有 allow/reject 自动策略以及取消期间清理；所有路径只回传 ACP 原始 optionId，不把选项文本当授权事实。

## D24 多后端命名空间(2026-11-17,已实施)

### 动机

本插件需要同时接入多个 ACP agent 厂商。`kiro-cli` 是已实测的主力后端；Google Antigravity 的 `agy acp` 已完成握手实测，`initialize` 返回 `loadSession: true`，且 `sessionCapabilities` 含 `resume` / `close` / `load` / `list`。后续的 gemini-cli、opencode 也可按同型后端接入。

现状只有一个全局后端。切换 `command` / `args` 会让旧 chat 的远端会话号失去正确路由，形成孤儿记录；也无法让多个后端同时服务不同 chat。

前置事实已完成(2026-11-17，主会话协议直连探针):环境为本机 macOS 的 Antigravity ACP Server `agy` 1.5.9。`initialize` 返回 `loadSession: true`、`sessionCapabilities {resume, close, load, list, additionalDirectories}`、`promptCapabilities {image, embeddedContext}` 与 4 项 authMethods；两轮对话正常，回答分别为 `NOTED`、`5`，每轮约 2–3 秒。SIGKILL 后重生并以同一 sessionId `session/load`，暗号 `ZX-9427` 完整找回，历史保留。兼容性发现：`session/prompt` 只接受 `[{type:'text', text}]` 数组，字符串返回 `-32602`；`session/update` 通知嵌套在 `params.update`，`sessionUpdate` 位于 `params.update.sessionUpdate`，不同于 kiro 的平铺形态 `params.sessionUpdate`。另观察到自动会话标题 `session_info_update`、`usage_update(used/size, 1 MiB 窗口)`、`session/new.models.availableModels` 的 gemini-3.8-flash 系列和 `user_message_chunk` 回显。

修订(2026-11-17,实施裁定):注册表 `backend` 是字段加法，文件版本保持 1；读时缺省为 `default`，不迁移、不写版本 2，以免旧插件把新文件当损坏件搬走。`PooledChatInfo` 投影必有 `backend` 与有效后端数 `backendCount`；wire DTO 可选，徽标仅 `backendCount > 1` 显示，不新增 Remote。命名表禁止保留名 `default`，名称匹配 `[A-Za-z0-9_-]{1,32}`；每后端另有 `env`，叠加全局 env，凭据不跨后端泄漏。one-shot 固定默认后端，多厂商 one-shot 另行决策；后端重命名或删除使既有 chat send 明确失败，不迁移、不猜测回落。连接层仅对池路径归一化平铺/嵌套 update，run.ts 依 D11 不动。
- **配置形态，加法且向后兼容**：保留现有顶层 `command` / `args` / `agentEngine` / `permission` / `model` / `effort`，其语义变为**默认后端**。新增可选 `backends` 命名表；每个命名后端包含同一组 `command` / `args` / `agentEngine` / `permission` / `model` / `effort` / `env`，以及可选 `description`，后者可覆盖内置文案。`backends` 中出现一项即启用该后端，删除即关闭；不再增加独立 `enabled` 旗子。每个后端自行消化旗标策略与权限语义，不污染其他后端。
- **工具面自适应**：注册时从已解析配置计算有效后端。总数为 1 时，`acp_chat_start` **不含** `backend` 参数，工具定义与今日单后端版本逐字节一致。总数至少为 2 时，`acp_chat_start` 增加可选 string 参数 `backend`。其说明逐后端列出一行中性描述：用户 `description` 优先，缺省为“后端名 + command 基名”；禁止“实测充分”“推荐”等评价性或优先级措辞。其余四个工具不改变参数面。
- **chat 级绑定**：`acp_chat_start` 创建 chat 时选定后端。`chatId → backend` 终身绑定；`send` / `steer` / `close` / `list` 均按注册表保存的后端路由，不会因之后编辑默认后端而改写既有 chat。
- **注册表与兼容**：`RegistryEntry` 增加可选 `backend` 字段，注册表保持版本 1。旧记录缺字段时解释为默认后端，不迁移、不丢弃。重连既有的 `command + args` 指纹比较天然构成后端身份校验，无需另设身份机制。D9 的 mock 与跨进程 load 测试以不同 argv 和会话存储区覆盖。
- **池命名空间**：连接管理按 `(backend, chat)` 命名空间进行。每个后端有独立连接、空闲计时和配置投影；每 chat 单飞规则不变，不为跨后端新增排队或共享 busy 状态。
- **权限与旗标**：`permission` / `agentEngine` / `model` / `effort` 只读取 chat 所属后端的配置。Antigravity 一类把提问混入 `session/request_permission` 的语义，由该后端自身的 `permission`，例如 `ask`，天然隔离。
- **面板**：每条 chat 行增加所属后端的中性徽标；只有一个有效后端时隐藏该徽标。列表、详情页签、在途轮投影、轮次日志和资源操作的其他语义不变。
- **steer**：按 chat 所属后端调用；agent 不支持 `_session/steer` 时复用既有 `-32601` 降级机制。能力失败不污染其他后端，也不修改现有 steer 语义。
- **明确不做**：不修改 D6 或 D18；不在代码中按产品名硬编码 `kiro` / `agy` 分支；不增加流式输出展示或高频轮询。

### 后果与实施门槛

D24 已作为一项原子增量实现。验收覆盖：0.1.20 单后端 `acp_chat_start` 夹具逐字节一致；双后端 argv 路由、非默认后端 `session/load` 重连、两后端在途轮互不干扰；全量基线 343 绿。Antigravity 的多轮和杀进程 `session/load` 探针结果仅记录协议兼容事实，不构成产品支持承诺。

修订(2026-11-18,默认后端统一用可回传名):`PooledChatInfo.backend` 一律是 `start` 能接受的名字(默认后端为 `default`),展示用的友好名放独立字段 `backendDisplay`(默认后端取 command 基名，如 `kiro-cli`;命名后端即其名)。此前 `backend` 对默认后端给的是 command 基名，模型把 `kiro-cli` 传回多后端版 `acp_chat_start` 会报 unknown backend。面板徽标用 `backendDisplay`,旧宿主缺该字段时回落 `backend`。`acp_chat_list` 每行改为 `backend <名字> | <状态>`,状态为 `running (<本轮已跑时长>)`、`idle (<距上轮>)`(进程在、无在途轮)或 `released (…)`,不再统一写 idle;去掉 `owner <前8位>` 列(D20 已按本会话过滤，该列全是同一值)。多后端版 `acp_chat_start` 回执改为 `chat started: <chatId> (backend: <名字>, cwd: <cwd>); send messages with …`,输出结构加 `backend`、`cwd`;单后端版工具定义与回执逐字节不变。

修订(2026-11-25,与 D31 自动发现的关系):开启自动发现(`discoverBackends`,默认 `true`)时，候选后端至少有 3 个(默认后端加上自动发现的 Codex 与 `agy`,已配置同类后端的除外),`acp_chat_start` 因此总是多后端版(带可选 `backend` 参数)。本条「单后端版工具定义与 0.1.20 逐字节一致」的承诺，实际只在 `discoverBackends: false` 且没有配置命名后端时成立;对应的逐字节夹具测试也是在这个前提下跑的。

## D25 Codex app-server 私有协议适配器(2026-11-18,实施完成,mock 全绿,真机探针待做)

### 动机

Codex CLI 不说 ACP，而是用自己的 app-server 私有协议(stdio 上的 JSON-RPC，thread/turn/item 三层模型)。官方 `@deepseek-ai/dsh-subagent-codex` 只做 one-shot，没有 steer 和 resume。本决策把 Codex 接为持久池的第三个一等后端，走私有协议适配，换来 ACP 没有的原生能力：steer(插话不打断)、thread resume、分项审批。

### 协议事实(kiro 调研 + agy 调研 + kiro 核验,双引擎交叉验证)

- **通信**:stdio JSON-RPC 2.0，spawn `codex app-server`。握手为 `initialize {clientInfo:{name:'dsh-acp-resume'}}` 加 `initialized` 通知。
- **会话**:`thread/start {cwd, model, approvalPolicy, sandbox, ephemeral:false}` 返回 `thread.id`，落盘为远端会话号。重连用 `thread/resume {threadId, model, approvalPolicy, sandbox}`；SIGKILL 后实测可恢复。
- **ephemeral**:必须显式传 `false`。默认 `true` 不落盘，无法 resume。
- **轮**:`turn/start {threadId, input:[{type:'text',text,text_elements:[]}], effort?}` 立即返回 `turn.id`(inProgress)，结果靠通知流；终点是 `turn/completed {status: completed|interrupted|failed}`。
- **steer**:`turn/steer {threadId, input, expectedTurnId}` 向同一轮追加 userMessage，不打断正在跑的命令；必须传当前在途轮的 `expectedTurnId`。
- **取消**:`turn/interrupt {threadId, turnId}`，毫秒级。
- **流式**:`item/agentMessage/delta`，params 为 `{threadId, turnId, itemId, delta}`。最终输出取 `item/completed` 中 `agentMessage.phase === 'final_answer'` 的 `text`。
- **审批**:三套 `item/*/requestApproval`(命令/文件/权限)。`availableDecisions` 含 `accept` / `acceptWithExecpolicyAmendment` / `cancel`，不含 `decline`，但服务端接受 `decline` 回复：该条被拒、整轮继续；`cancel` 则整轮 interrupted。
- **模型**:`model/list` 返回 10 个(含 2 个隐藏)，由 `thread/start` 或 `turn/start` 的 `model` 参数指定。默认模型 `gpt-6.1-terra` 在当时的本机环境不可用，原先要求显式指定；D31 现按上游账号与默认模型信息自动验证，不再一律必填。
- **stopReason 映射**:completed→end_turn、interrupted→cancelled、failed→error、`codexErrorInfo === 'contextWindowExceeded'`→max-tokens。

### 架构裁定

- 新模块 `src/connection-codex.ts`，导出 `openCodexConnection(spec, open, signal?)`，返回与 `AcpConnection` 同形状的对象(prompt / steer / notifyCancel / dispose / remoteSessionId / processSettled / observeOutcome)；启动失败沿用 `AcpConnectionError` 的阶段与类别，池的降级规则(协议级 load 拒绝 → 新会话)原样适用。
- `pool.ts` 的 `BackendSpec` 增加 `protocol: 'acp' | 'codex'`，池按协议选 `openAcpConnection` 或 `openCodexConnection`。
- 不使用 `@agentclientprotocol/sdk`，自己实现按行 JSON-RPC 传输(参照官方 dsh-subagent-codex)。
- 审批映射独立成 `src/codex-approval.ts`；`permission: ask` 的宿主确认桥复用 `userQuestionPermissionResolver`(见下「审批层与 ask 桥」)。
- one-shot provider(`run.ts`)不改，Codex 只做持久池后端。D6 / D11 / D18 语义均不动。
- 每个 chat 一个进程，与 kiro / agy 池一致。`thread/loaded/list` 显示一个进程可承载多线程，本决策有意不用。

### Config

`BackendConfig` 增加 `protocol?: 'acp' | 'codex'`(默认 `'acp'`)。Codex 后端额外字段：`model`(当时因默认模型不可用设为必填；D31 改为可选)、`sandbox`(`read-only` | `workspace-write` | `danger-full-access`，默认 `read-only`)、`approvalPolicy`(`never` | `untrusted` | `on-request` | `on-failure`，默认 `never`)。Config schema 随池集成轮扩展。

### 连接层实施细节(第一轮)

- **审批自动决策**:`allow`→`accept`，`reject`→`decline`；`ask` 见下节。无桥、轮外到达、轮已取消的审批一律 `cancel`(fail closed)。未识别的服务端请求回 `-32601`，避免服务端空等。
- **轮隔离**:通知带 `turnId`，只处理当前轮的；`turn/start` 回复前到达的通知先缓存，拿到 `turnId` 后重放同轮部分。
- **输出**:流式观察者收到当前轮全部 `agentMessage` delta(含非最终的过程性消息)；结算输出取 `final_answer` 文本，没有则取 delta 拼接。因此两者在有过程性消息时不严格相等，与 ACP 连接的「拼接等于结算输出」约定有差异。
- **取消**:与 D6 一致，本地立即结算 `aborted`，并向远端发 `turn/interrupt`；`turn/start` 回复前取消，则在拿到 `turnId` 后补发。
- **steer**:无在途轮时抛普通错误；服务端 `-32601` 抛 `AcpSteerUnsupportedError`，复用既有降级。`messageId` 取返回的 `turnId`。
- **未经实测的形状**:`turn/completed` 的 `turn.status` / `turn.error.codexErrorInfo` 嵌套位置、`thread/start` 回复的 `thread.id` 位置，以及权限类审批的回复形状(本轮统一回 `{decision}`)，来自调研而非本机直连；解析已做容错，由 mock 与真机探针轮核验。

### 已知风险

- `decline` 不在 `availableDecisions` 里却被接受，依赖未文档化行为，Codex 升级可能失效；失效时 reject 策略退回 `cancel`(整轮 interrupted)。
- 默认模型不可用属环境问题(Codex 版本或账号)，适配器原先通过必填 `model` 规避；D31 改为验证 Codex 提供的明确默认值。
- 官方包针对 0.147.0，本机为 0.160.0，协议可能有小变化。
- 私有协议无稳定性承诺，升级 Codex 后须重跑真机探针。

### 池集成与 Config(第二轮,已实施)

- `BackendSpec` 增加可选 `protocol`(缺省即 acp)与 `codex {model, sandbox?, approvalPolicy?, effort?}`；`specBase` 不变，故指纹校验(command + args)与所有 ACP 路径原样。池内 `connect()` 按协议选 `openAcpConnection` 或 `openCodexConnection`，`start` / `reopen` 的三处打开点都走它。
- `BackendConfig` 增加 `protocol`(`acp` | `codex`，默认 `acp`)、`sandbox`、`approvalPolicy`，`effort` 对 Codex 即 `turn/start` 的 effort。三个新字段都是枚举校验，不是自由字符串。
- Codex 后端的 args 原样取用户值，为空则 `['app-server']`；不追加 `--agent-engine` / `--model` / `--effort`(Codex 没有这些旗标)。Codex 后端缺 `model` 时启动即报错。
- 只有命名后端(`backends`)可选 Codex；顶层默认后端恒为 ACP。
- mock:`tests/mock-codex-server.ts`(协议、环境开关见其头注)。

### 审批层与 ask 桥(第四轮,已实施)

- **复用而非重做**:Codex 的三套审批(`item/commandExecution|fileChange|permissions/requestApproval`)被翻成 ACP 形状的权限请求(选项 `accept` 允许、`decline` 拒绝该步并继续、`cancel` 取消整轮；标题与正文含命令、cwd、grantRoot、reason，文本截断)，交给既有 `userQuestionPermissionResolver`；所选 `optionId` 再映回 Codex 的 `decision`。D23 的问题映射、取消传播、等待语义原样适用，池每轮传入的 `permissionResolver` 同时服务两种协议。
- **选项受 `availableDecisions` 约束**:列表里没有 `accept` 就不提供「允许」；`decline` 与 `cancel` 恒提供(`decline` 依赖已记录的未文档化行为)。`acceptWithExecpolicyAmendment` 不提供：它会改写 Codex 的持久规则，超出一次性确认的范围。
- **fail-closed**:无桥服务、轮外审批、信号已取消、桥抛错、回答 cancelled 或回答了未提供的选项，一律回 `cancel`(整轮 interrupted)。挂起的问题随轮信号取消。
- **未经实测**:三套请求的字段名(`command`、`cwd`、`grantRoot`、`reason`、`availableDecisions`)与 permissions 类的回复形状来自调研，解析全部容错，缺字段只会让问题正文变短。

### 完成状态

连接层、池集成、Config、mock、审批层与 ask 桥、文档均已完成；测试基线见 AGENTS.md。**真机探针待做**：对本机 Codex 0.160.0 验证上述未实测的字段形状、`decline` 行为与 `thread/resume` 在 SIGKILL 后的恢复，结果回填本节。

## D26 ACP Dispatcher preset:可选的纯派工模式(2026-11-18)

### 动机

插件提供 ACP 工具(能力层),但用户有时需要一种纯派工模式(模式层):主 Agent 只做调度(拆任务、分配、收结果),不直接执行。DSH 原生有 agent preset(会话模式菜单里的预设),用它实现,由用户选择,不强绑。

### 设计原则:能力与模式解耦

- 装插件 = 所有模式都能用 `acp_chat_*` 工具。标准模式下可混用:自己跑 bash,或委派 ACP。
- 选 Dispatcher preset = 工具集里物理上只有 ACP 工具与任务管理工具(无 bash / fs / web / subagent),模型只能派活。
- 是否使用完全由用户决定。不选 preset,任何现有模式的行为不变。

### 实现

在包自带 `cordis.patch.yml` 的 `insert` 之后追加第二个 `- insert:`,定义 preset `acp-dispatcher`(名称 ACP Dispatcher,`order: 10`),引用 `@deepseek-ai/dsh-agent-preset`。preset 内含的插件:
- `persona`(调度者身份提示词)、`agent-instructions`(maxBytes 65536)、`time-context`;
- `subagent-acp-resume`(本插件);
- `tool-jobs`(后台任务收发)、`tool-todo`(`allowParallelInProgress: true`)、`tool-ask-user`(需澄清时问用户)。

### 不做

- 不新增 `acp_dispatch` 之类的快捷工具;现有五个工具足够,模型在 persona 指引下自然使用。
- 不改 `src/`,不改现有 preset。
- 不做后端自动路由;模型自己读工具描述选 backend(见 D24)。

### 已知风险(未验证,须真机核对)

- preset 在 DSH 里按 preset 单独挂载一棵插件树(读 `agent-preset-registry/src/mount.ts` 得出,未实机验证)。preset 内再声明 `dsh-acp-resume`,可能与 bundle 已全局挂载的同名插件并存:一是 `acp-resume` provider 重名(`DUPLICATE_PROVIDER`),二是两个插件实例各有一个池,同一注册表文件被两处写。若实测出问题,改法是去掉 preset 内的这一项,依赖全局实例提供工具,并确认 preset 工具白名单如何引用全局工具。
- preset 内的 `dsh-acp-resume` 不带 config,走插件默认值(`command` 缺省等),不继承 bundle 段的 `kiro-cli` / `permission: allow` 与用户顶层覆盖。
- persona 提示词为英文,与官方 persona 一致;中文用户通常不受影响,不另做本地化。
- 修订(2026-11-18,调度纪律):persona 去掉「用 acp_chat_list 跟踪进度」(会诱导轮询),改为「用 acp_chat_send 派工(记下 jobId)、等完成通知、用 job_output 收结果」,与 D22 一致;另加三条：目标目录不明确时先问用户再建 chat;同一 cwd 的多个 worker 写文件范围不得重叠;轻量查证直接用 web 工具，完整调研交给 worker。
- 修订(2026-11-18,结果汇总框架与模式描述):persona 末句「Collect results from completed jobs and synthesize the final answer」换成汇总判断框架(有依赖的等前置完成;独立结果到一条报一条并说明还在跑的;区分阻塞性与参考性结果;部分结果已能回答就立即给出)。prefix 改为 YAML 字面块(`|-`)保留换行，让清单仍是清单;没有放进 persona 的 `suffix`,因为官方 suffix 排在第一方指引之后、与调度身份分离。preset 加 `description`(官方 `dsh-agent-preset` Config 字段，纯字符串、不分语言),修复选模式时描述为空。
- 修订(2026-11-25,随 D31 调整提示词):PR #1 改写了 persona 开头两句，改为四句:
  1. 派工或报告可用 worker 之前，先调用后端状态工具(默认前缀下为 `acp_backend_status`);它不会建会话。启动与发送工具名可能带自定义前缀。
  2. 检测进行中要如实说明;CLI 升级、登录或默认模型变化后，可在「右侧栏 → ACP 会话 → 后端状态旁的『重新检测后端』」重新检测，不删会话、不登出、不改设置;不要建测试会话。
  3. 用户选定的后端要把它的 ID 传给 `acp_chat_start`,绝不替换;否则用配置的默认。未固定的 Kiro 默认只在 DSH 找不到 Kiro 可执行文件时才回退到就绪的 Codex、再到 Antigravity,发生时要说明;已安装 Kiro 的版本、握手或登录问题不是换后端的理由。自动发现的 Codex 是只读的，不要派需要写文件的任务。新建失败时说明原因与可选项。
  4. 对已有 chat 按 chatId 续聊，不因检测结果换后端;派工(记 jobId)、等完成通知、用 `job_output` 收结果的纪律不变。
  其余各句(目录不明先问、同 cwd 写入范围不重叠、轻量查证用 web、不亲自执行、汇总判断框架)不变。preset 标识 `acp-dispatcher` 保持不变(D31「模式与边界」)。
- 修订(2026-11-25,随 D32 加团队协作纪律):persona 在既有纪律之后、汇总判断框架之前加三句：选角色前查 `acp_team_list` 看各角色的 summary 与当前状态;一个 worker 的结果改变另一个该做的事时立即转达(对方在跑用 `acp_chat_steer`,否则 `acp_chat_send`);转达写自足的摘要并注明来源角色，不写「见 A 的结果」。
- 修订(2026-11-25,D33):删掉「选角色前查 `acp_team_list`」一句(`roles: false` 时该工具不存在，同一指引已写在 `acp_team_list` 自身描述里),两句转达纪律保留;「把后端 ID 传给 `acp_chat_start`」改为「用户点名后端且启动工具有 backend 参数时传它的 ID」,单后端版 start 没有这个参数。

修订（2026-11-25，D36）：从静态 persona 移出剩余两句角色转述要求。选用 Dispatcher 且本步骤可使用团队工具时，由全局插件按 D36 注入。共享目录的写入边界和汇总规则仍写在 persona 中，按 chatId 派工同样适用。

修订（2026-11-25，D37）：bundle 改为挂载独立声明插件 `dsh-acp-resume/dispatcher-preset`（Loader 行 `acp-dispatcher-settings`）。注册表 id 仍是 `acp-dispatcher`。旧行覆盖会告警并被跳过；请删除旧覆盖，把只读文件配置迁为新行的 `config.dispatcherTools.readOnlyFs: true`。保留完整 persona 或额外子插件时，先禁用新行，再用 `insert` 放入原官方声明及完整 config。旧行原来被禁用时，改为禁用新行。

## D27 工作区工作流组件:角色蓝图 + 模板编排 + 花名册自动供给(2026-11-18,第一轮实施：配置层、花名册、自动供给、工具 role 参数;同日第二轮实施 `acp_workflow` 引擎与 steer 的 role)

### 动机

D26 的 Dispatcher 模式靠 persona 提示词调度，是软约束：双审核、双路调研这类多步流程，模型容易漏步、错序或忘了合并。D27 引入工作区级配置驱动的工作流组件：工作区里写好角色蓝图和流程模板，插件按配置建会话、按模板跑步骤，结构化流程从「模型记住」变成「配置定死」。

### 三层隔离

| 层 | 载体 | 内容 | 谁写 |
|---|---|---|---|
| 插件层 | Config `roles`(默认 `true`)与 `workflow`(默认 `false`)(2026-11-25 修订，见 D33:原先只有 `workflow` 一个开关，同时管角色与模板;2026-11-20 曾把它改为 opt-in) | `roles` 管角色能力，`workflow` 只管模板与 `acp_workflow`;两者都为 `false` 时工具面与 D27 之前逐字节相同 | 用户 |
| 工作区层 | `<工作区根>/.agents/acp-team.yml` | 角色蓝图(`roles`)与流程模板(`templates`);只是定义，不含任何实例 | 用户手写，插件给示例 `docs/acp-team.example.yml` |
| 主会话层 | 注册表 `registry.json` 的 `rosters` 节 | 花名册：本会话把哪个角色实例化成了哪个 chat | 插件自动维护 |

蓝图与实例分开：改蓝图不影响已建的会话;花名册只记实例，不复制蓝图内容。

### 工作区配置

- **查找**:从调用会话的工作目录起向上找 `.agents/acp-team.yml`,起点目录算第 1 层，最多查 3 层(起点、父目录、祖父目录),先找到的为准;找到文件的目录即「工作区根」。工作目录取宿主 `workingDirectory` 服务对该会话的当前值，服务缺席时取会话头的 `cwd`。
- **结构**(YAML,解析用 `yaml` 包，本包唯一新增运行时依赖，零传递依赖):
  - `roles[]`:`name`(必填，匹配 Unicode 字母/数字/下划线/连字符,1-32 字符，即 `/^[\p{L}\p{N}_-]{1,32}$/u`,表内唯一;2026-11-20 修订：真机验证发现中文名被拒，放宽为 Unicode,原为 `[A-Za-z0-9_-]{1,32}`)、`backend`(可选，缺省默认后端;须是已配置的后端名，在供给时校验)、`cwd`(可选，相对路径按工作区根解析，缺省即工作区根)、`seeding`(可选，播种消息：新会话建好后先发的第一轮，用来交代身份、职责与约束)。
  - `templates[]`:`name`(必填、唯一)、`description`、`params`(字符串数组)、`steps[]`。步骤两种：`{ id, parallel: RoleRef[], prompt? }`(一组角色并行执行;多个此类步骤按书写顺序依次执行，前一步结果注入后一步 prompt,即「sequential」)与 `{ id, merge: { mode: 'return_to_model' | 'role', role? } }`。`RoleRef` 是角色名字符串，或 `{ role, prompt? }`(该角色单独的 prompt 覆盖步骤 prompt)。步骤 `id` 在模板内唯一;引用的角色必须在 `roles` 里;`mode: role` 必须给出 `role`。
- **降级**:文件不存在时静默视为「无工作区配置」;读不了、YAML 解析失败、结构或引用校验不通过时，经 `onWarn` 告警一条具体原因，同样视为无配置。无配置只影响 role 引用(报「找不到角色」),chatId 路径与 D27 之前完全一致。
- **读取时机**:只在需要蓝图时读(供给一个尚未实例化的角色、`acp_workflow` 取模板),不缓存;已实例化的角色路由只查花名册，不读文件。

### 花名册语义

- 结构:`rosters: { [ownerSessionId]: { entries: [{ role, chatId, backend }] } }`,是注册表文件的字段加法，文件版本仍为 1(同 D24 `backend` 的做法);旧文件没有该节时读作空表;该节结构损坏时只把花名册读作空表并告警，不把整个注册表当损坏件搬走。降级到 0.2.8 之前的插件版本后，下一次注册表写入会丢掉 `rosters` 节(旧代码只写 `sessions`),会话记录不受影响。(2026-12-08 D90 修订:条目新增可选 `instance?: string`,默认实例写盘省略,旧文件逐字节兼容。)
- 同一会话内，一个角色名至多对应一个 chat。(2026-12-08 D90 修订:键由 `(owner, team, role)` 扩为 `(owner, team, role, instance)`,省略 `instance` 时仍为单一默认实例,显式传不同 `instance` 可并行运行多个同角色实例。) 实例只属于创建它的 DSH 会话(`exec.agent.id`,与 D20 `ownerSessionId` 同源);role 的解析与路由只查本会话的花名册。没有会话身份的 headless 调用不能用 role(报错)。
- 不做跨会话接手：新会话就是新花名册，同名角色会另建一个 chat。D20 的「操作面不设访问控制」不变：别的会话用 chatId 仍可直接操作该 chat,只是不能按角色名找到它。
- 远端会话中断走既有 D6 降级:D6 换的是注册表里的 `remoteSessionId`,chatId 不变，所以花名册条目不用改，角色名照旧指向同一个 chat。
- 生命周期:`acp_chat_close` 以 role 调用时，先同步解除该角色的花名册绑定，再释放进程(chat 记录按 `purge` 决定保留或删除),下次引用该角色按当时的蓝图新建;释放期间到达的同角色 send 因此会新建会话，不会重连正在释放的旧会话(2026-11-20 三方审核修订：原先先释放后解绑，并发 send 会把旧会话重连成没有花名册条目指向的活进程);释放失败时角色已解绑、chat 记录保留;以 chatId 关闭一个已入花名册的 chat 只是空闲释放，绑定保留，下次引用经 `session/load` 重连。任何方式 purge 一个 chat,都会删掉所有指向它的花名册条目，不留悬空指针。花名册条目指向的 chat 记录已不在时，按未实例化处理并清掉该条目。

### 自动供给(auto-provision)

任何工具以 `role` 引用角色时:
1. 本会话花名册有该角色 → 直接路由到它的 chat(进程已空闲释放的，照常经 `session/load` 重连)。
2. 没有 → 读工作区蓝图 → 以蓝图的 `backend` / `cwd` 调 `start`(label 记为角色名,`ownerSessionId` 记为本会话)→ 若有 `seeding`,先发播种消息并等它结算 → 登记花名册 → 执行原操作(如 send 的消息)。
3. 播种轮不是 `completed` 时，供给失败：删除这个半成品 chat(连同记录与日志),不登记花名册，原操作报错;下次引用重新供给。
4. 同一会话同一角色的供给单飞：供给进行中再次引用该角色，按 D6 单飞拒绝(提示等待当前轮完成通知),不会建出两个 chat。单飞占位在调用的第一个 `await` 之前同步取得。

模型只需写角色名，不用感知建会话、播种、登记这些步骤，用法类似数据库连接池。播种轮记进该 chat 的按轮日志(它是真实的一轮),但不流进本次 send 的 job 输出。

### 工具面扩展(本轮)

- `acp_chat_send`:加可选 `role`,与 `chatId` 二选一(都给或都不给 → 工具错误)。`workflow: true` 时 `chatId` 由必填改为可选。后台 job 模式下，预检同步完成(角色已实例化则走既有 `assertSendable`;未实例化则检查蓝图存在、该角色不在供给中),供给与发送都在 job 里跑，取消走 D6 取消条。
- `acp_chat_close`:加可选 `role`,语义见上文「生命周期」。
- `acp_chat_list`:入了本会话花名册的 chat,行首加 `role <名> | `。
- `acp_chat_start` 不加 role:自动供给取代了「先 start 再 send」的需要;D24 单后端 start 的逐字节兼容不受影响。`acp_chat_steer` 的 role 参数随下一轮工作流引擎一起做(插话对象通常是工作流步骤里的角色)。
- `workflow: false` 时，三个工具的定义与 D27 之前完全一致。(2026-11-25 修订，见 D33:改由 `roles: false` 决定;`roles` 默认 `true`,默认配置下这三个工具带 `role`。)

### `acp_workflow` 工具(下一轮实施)

- 参数 `(template: string, params: object)`,只能跑工作区里定义好的模板，不支持调用时临时编排;要新流程就改配置加模板。
- 注册为后台 job,与 `acp_chat_send` 同用 D17 语义(立即返回 jobId,完成通知唤醒,D22 门同样拦阻塞等待)。
- 步骤:`parallel`(组内角色并行)、按顺序执行的步骤链(前步结果注入后步 prompt)、`merge`。
- `merge` 模式由模板配置决定，不在调用时动态选择:`return_to_model`(把各路结果原样返回给模型)或 `role`(交给指定 ACP 角色合并，返回其输出)。
- 步骤里引用的角色与 send 的 role 共用同一本花名册和同一套自动供给。

### 工作区配置变更

不自动重建班底。已实例化的角色继续用当初的会话(它的身份由当时的播种决定),新蓝图只对之后新供给的角色生效。要让某个角色按新蓝图重建，由模型(或用户指示模型)以 role 调 `acp_chat_close`,下次引用即按新蓝图自动建。

### 不做

- 跨会话接手(adopt)别的会话的花名册。
- 调用时自由编排步骤。
- 动态模板(运行时生成或修改模板)。
- 蓝图变更后自动重建或热更新已有角色。

### 后果

注册表文件新增 `rosters` 节(字段加法，版本不变);新增运行时依赖 `yaml`;Config 新增 `workflow`;`acp_chat_send` / `acp_chat_close` 在 `workflow: true` 时 `chatId` 变为可选、新增 `role`。D6 的单飞、降级、取消语义不变，只多了「供给中」这一种单飞占位。

### 修订(2026-11-18,第二轮:`acp_workflow` 引擎实施裁定)

- **占位符**:prompt 里用单花括号 `{name}`。先查调用参数，再查前面步骤的 id;都不是的 `{…}` 原样保留(prompt 里可能本来就有花括号)。模板校验新增三条：参数名与步骤 id 须匹配 `[A-Za-z_][A-Za-z0-9_-]{0,63}`,且两者不得同名(同一命名空间);`return_to_model` 合并只能是最后一步;同一 parallel 步骤内同一角色只能出现一次(D6 单飞下第二个必然失败)。
- **顺序注入**:prompt 里写了 `{stepId}` 的，就地替换为该步骤的渲染结果;一个前步都没引用的，自动在末尾追加「前一步结果」。渲染格式为 `### Step <id>`,其下每个角色一段 `#### <角色>`,失败的写 `#### <角色> (failed)` 加原因。
- **parallel 部分容错**:单个角色发送被拒或轮未以 `completed` 结算，该项记为 `{ "error": "<原因>" }`,其余角色照常;只有一个步骤内所有角色都失败时，整个工作流以 `failed` 结束。
- **merge**:`role` 模式把前面所有步骤的渲染结果拼在合并指令之后，发给合并角色(经自动供给),其回答即该步 `result`;合并角色失败即工作流 `failed`。合并步骤可带可选 `prompt` 作为合并指令(其中的 `{param}` 生效),缺省用固定的合并指令。`return_to_model` 只是结束运行，该步记为 `{ id, mode: "return_to_model" }`,各路结果就在前面步骤里原样返回。
- **返回结构**:`{ template, status: "completed" | "failed" | "aborted", error?, steps: [...] }`。parallel 步骤为 `{ id, results: { 角色: 文本 | { error } } }`,role 合并为 `{ id, result }`。运行未完成时仍带已完成的步骤。
- **参数**:声明的参数必须全部给出;未声明的参数名报错，用来拦拼写错误;取值只接受字符串、有限数字、布尔，统一转成字符串。
- **job**:与 `acp_chat_send` 共用 job 种类 `acp-chat`,因此 D22 门同样拒绝对运行中工作流的阻塞等待，不用另改门。job 标签为 `workflow <模板名>`,输出就是上面的 JSON(结束时一次写入，不流式穿插各角色的增量),`completed` / `failed` / `aborted` 分别对应 job 的 completed / failed / killed。`job_kill` 中止 job 的信号，传给每个在途的角色发送，按 D6 取消条结算;运行在步骤之间检查信号，不再开始新步骤。无 jobs 服务时同步执行，未完成的运行作为工具错误抛出，附部分 JSON。
- **注册**:工具名固定为 `acp_workflow`,不跟 `toolPrefix`;只在 `workflow: true` 时注册，与 send 一样随 jobs 服务在同步版与后台版之间切换。
- **steer 的 role**:`acp_chat_steer` 加可选 `role`(与 chatId 二选一),经本会话花名册解析;该角色尚未建会话时报「没有会话，因此没有可插话的轮」,不触发自动供给(插话的前提是已有在途轮)。
- **未做**:工作流运行不进面板(各角色 chat 的轮次照常进面板与按轮日志);不支持步骤级超时与重试。

### 修订(2026-11-20,进度事件对齐：方案 1,直接写官方 `tool-workflow/*` 记录)

- **动机**:`acp_workflow` 目前只是一个静默的后台 job,用户等待时看不到进度。官方 workflow 在对话里有进度卡片(按阶段分组、成员启停、状态统计),由 `dsh-client-ui-workflow-run` 读会话日志里的 4 种 `tool-workflow/*` 记录折叠渲染。本插件写出同样的 4 种记录，就能复用官方界面，不写任何客户端代码。
- **4 种记录**:官方 `packages/workflow/tool-workflow/src/types.ts` 中 `SessionEventMap` 的扩展;四个类型名已列入 `dsh-session` 的 `KNOWN_SESSION_EVENT_TYPES`(`src/known-event-types.ts`),官方承诺已发布的事件类型长期保留，读旧日志不会出错。
  - `tool-workflow/run-start {runId, name}`
  - `tool-workflow/agent-start {runId, seq, label, phase?, childId}`
  - `tool-workflow/agent-end {runId, seq, outcome}`,`outcome` 取 `completed` / `failed` / `cancelled`
  - `tool-workflow/run-end {runId, stopReason}`,`stopReason` 取 `completed` / `error` / `cancelled`
- **映射**:
  - `runId` 为每次运行新生成的随机 UUID,`name` 取模板名。
  - 每个角色成员(parallel 步骤里的一个角色，或 `merge: role` 的合并角色)记一次 start 和一次 end;`seq` 在本次运行内从 1 递增，同一 seq 的 start 与 end 成对;`label` 为角色名;`phase` 为所在步骤的 id。
  - `return_to_model` 合并不产生成员。
  - `childId` 填 `acp-role:<角色名>`。这是一个稳定的占位值，不是真实的子会话 id;官方面板查不到对应会话，读代码推断该行会显示为不可点击(`WorkflowRunPanel.tsx` 按 `childId` 查会话与导航模式，查不到即无导航)。尚未在真实界面核对。
  - 成员结局:角色轮 `completed` → `completed`;运行被取消(信号已中止，或轮以 `aborted` 结算)→ `cancelled`;其余(发送被拒、轮以 `error` 等结算)→ `failed`。
  - 运行结局:工作流 `completed` → `completed`,`failed` → `error`,`aborted` → `cancelled`。
- **写入时机**:只在模型直接调用(`exec.parent === undefined`,与官方一致)时写，写进调用方会话(`exec.agent.session`);被其他工具嵌套调用时不写。后台 job 路径另外在每个步骤开始时调 `job.updateProgress(<步骤 id>)`,任务列表里能看到当前步骤。
- **降级**:任一次写入抛错时，经 `onWarn` 告警一次，并停写本次运行余下的记录，工作流照常执行、结果不变(与官方 recorder 的策略相同)。记录器不向引擎抛任何异常;引擎对观察者回调同样兜底。
- **类型**:不新增 peer 依赖。把 `session.append` 收窄成 `(type, data) => void` 后强转调用，结构与官方 `types.ts` 逐字段一致。
- **风险**:
  - 借用的是官方事件名，格式变更不由本包控制;D2 升级 DSH peer 时须对照官方 `tool-workflow/src/types.ts` 核对这 4 种记录。
  - 记录留在会话日志里，卸载本插件后，历史会话里的进度卡片仍会显示。
  - 已评估：这 4 种类型在 `KNOWN_SESSION_EVENT_TYPES` 中，旧日志的读取有官方兼容保证。

### 修订(2026-11-20,默认关闭)

(2026-11-25 再修订，见 D33:本段的「只有 `workflow: true` 才有 role 参数、团队文件读取、花名册与自动供给」已拆给新开关 `roles`(默认 `true`);`workflow` 只剩 `acp_workflow` 与列表末行的模板部分，默认仍为 `false`。)

Config `workflow` 的默认值由 `true` 改为 `false`:工作流是独立组件，按用户要求改为显式开启(opt-in)。只有设了 `workflow: true` 才会有 `acp_workflow` 工具、现有工具的 `role` 参数、工作区 `.agents/acp-team.yml` 的读取、花名册与自动供给;默认状态下五个工具的定义与 D27 之前逐字节相同。已有的 `rosters` 节在关闭后保留在注册表里不被删除，重新开启后照常可用。

### 修订(2026-11-20,回执明确禁止 wait_agent；0.7.1 已按 D22 修订放行)

真机验证：模型调 `acp_workflow` 拿到 jobId 后没有结束回复，而是调 `wait_agent`(30 秒、120 秒)等待，工作流要跑几分钟，两次都超时。`acp_workflow` 与 `acp_chat_send` 的后台回执末尾统一追加固定一句:`Do not call wait_agent or job_output with wait — end your reply now; the completion notification will wake you automatically.` 门控层面的拦截见 D22 同日修订。

### 修订(2026-11-20,三方审核：回执与工具描述措辞)

- 后台回执末句改为 `Do not call wait_agent or job_output with wait. Send any other independent tasks, then end your reply; the completion notification wakes you.` 原句「end your reply now」会让想并行派发 A/B/C 的模型在发完 A 后就停下。适用于 `acp_chat_send` 与 `acp_workflow`。
- `acp_workflow` 描述补结果语义：失败角色在步骤里显示为 `{error}`,一步内全部失败才整体失败;运行结束后角色保留会话与记忆，可用 `acp_chat_send role=…` 追问、`acp_chat_close role=…` 重置。删掉进度记录的事件名与 `session_event_read` 读法(那是实现细节，模型不需要),改为「进度以工作流卡片展示给用户，结果经 job_output 取」。

### 修订(2026-11-20,三方审核：配置错误要传给模型，可用角色与模板要能被发现)

- 原先 `.agents/acp-team.yml` 存在但校验失败时，模型只看到「no usable workspace team config」,会误以为没有这个文件。新增 `readTeamConfig` 返回三种结果:没找到、可用、无效(带文件路径与具体原因)。以 role 或模板名引用时，没找到的报 `no workspace team config (...) found from <目录>`,无效的报 `cannot resolve <role|template> <名>: workspace team config <路径> is invalid: <原因>`,同时仍经 `onWarn` 告警。「找不到文件时视为无配置」的语义不变。
- `acp_chat_list`(`workflow: true` 且有调用会话时)在输出末尾加一行：可用时为 `workspace roles: <名1>, <名2>; templates: <模板>(<参数>), …`,文件无效时为 `workspace config error: <路径>: <原因>`,没有文件时不加。这一行每次 list 都重新读文件，不告警，也不缓存。

### 修订(2026-11-20,三方审核：未知字段严格校验)

每一层映射(文件顶层、角色、模板、步骤、`merge`、`parallel` 里的对象项)都只接受已知字段，出现未知字段即判整份配置无效，报错写明字段名与允许的字段(如 `roles[0] has unknown field seed; allowed: name, backend, cwd, seeding`)。原因：把 `seeding` 写成 `seed` 时原先静默无播种。顶层允许可选的 `version`,给出时必须为 `1`(真机配置已在用)。同一步骤同时写 `merge` 与 `parallel` 报错(原先 `parallel` 被静默丢弃);merge 步骤的步骤级 `prompt` 也报错，合并指令应写在 `merge.prompt`。

### 修订(2026-11-25,蓝图省略 `backend` 时的取值)

角色蓝图不写 `backend` 时，首次供给按新建会话的路由走(D31):找得到 Kiro 时用 `default`;宿主查找明确找不到配置的 Kiro 可执行文件时，改派到就绪的 Codex(只读)或 `agy`,首次供给的回答首行会写明(D31 2026-11-25 修订)。花名册记录的是 chatId,而 chat 的后端在创建时就定下了，所以该角色会**持续绑定在改派后的后端上**,之后即使 Kiro 能找到了也不会自动换回，直到以 role 调 `acp_chat_close` 解绑，下次引用再按当时的路由重建。这是已知行为，不是缺陷;需要固定后端的角色应在蓝图里写明 `backend`。工作流步骤引用的角色同样适用(它们与 send 的 role 共用花名册与自动供给),且 D31 修订注明工作流结果 JSON 暂不标注改派。

### 修订(2026-11-25,D32 团队上下文)

角色蓝图加可选 `summary`(给别人看的一句职责，见 D32),允许字段表随之更新，未知字段仍报错。有 `seeding` 的角色，首次供给时插件在用户写的 `seeding` 前拼一段固定英文团队上下文再发;没有 `seeding` 的角色行为不变，仍不发播种轮。新增只读工具 `acp_team_list`,只在 `workflow: true` 时注册(2026-11-25 修订，见 D33:改为随 `roles` 注册)。花名册与蓝图的存储结构不变。

## D28 后端额度查询：先接 Codex(2026-11-20)

### 动机

多个后端并行干活时，用户需要知道各后端的额度用了多少。Codex `app-server` 提供只读的账户与额度方法，查询不消耗额度。kiro v3 不暴露账户额度(v2 有，但代价高),本次不接入，统一显示为 `unsupported`;用户已确认跳过。

### Codex 额度接口

字段形状取自本机 `codex-cli 0.170.0` 的 `codex app-server generate-ts` 生成的协议类型(`v2/GetAccountRateLimitsResponse.ts`、`RateLimitSnapshot.ts`、`RateLimitWindow.ts`、`GetAccountResponse.ts`、`Account.ts`):
- `account/read`:回 `{ account, userId, requiresOpenaiAuth }`;`account` 为 `{ type: 'chatgpt', planType, … }`、`{ type: 'apiKey' }` 等，或 `null`。
- `account/rateLimits/read {excludeResetCreditDetails: true}`:回 `{ rateLimits: RateLimitSnapshot, … }`;`RateLimitSnapshot` 含 `primary` / `secondary` 两个窗口 `{ usedPercent, windowDurationMins, resetsAt }`(`resetsAt` 为 unix 秒，可为 null)与 `planType`。`excludeResetCreditDetails` 是协议里专为后台轮询设的参数，跳过单独的重置额度明细查询。
- **只读白名单**:连接层只新增 `readAccount()` 与 `readRateLimits()` 两个方法，各自固定发上面一个方法名;不暴露通用的请求入口。`consume`、`sendAddCreditsNudgeEmail` 等有副作用的账户方法，本包永远不会发。
- 被动推送 `account/rateLimits/updated`(每轮结束后)本版不用。

### 统一返回结构

```ts
{ backend: string, protocol: 'codex' | 'acp',
  status: 'ok' | 'unsupported' | 'error',
  plan?: string,         // 如 "prolite";chatgpt 账户取 account.planType,其他账户取 account.type,都没有时取 rateLimits.planType
  usedPercent?: number,  // 不封顶，可超过 100
  windowMins?: number,   // 如 10080(周窗口)
  resetsAt?: number,     // unix 秒
  fetchedAt: number,     // 本地毫秒时间戳
  error?: string }       // status 为 error 时
```

- `backend` 为可回传给 `acp_chat_start` 的后端名(默认后端为 `default`,同 D24 修订)。
- **一个数字代表哪个窗口**:Codex 同时报 `primary`(通常是 5 小时窗口)与 `secondary`(通常是周窗口)。返回结构只有一组 `usedPercent` / `windowMins` / `resetsAt`,取 `usedPercent` 更高的那个窗口(相同时取更长的窗口),也就是当前最先卡住的限制。两个窗口都没有时只给 `plan`。
- ACP 后端(含 kiro 默认后端)一律 `status: 'unsupported'`,不发任何请求。

### 缓存

- 单层缓存，按后端存一条结果,TTL 5 分钟(`USAGE_TTL_MS`;失败结果为 1 分钟，避免故障时频繁起进程)。
- 没有缓存时等本次读取完成;缓存过期时先返回旧结果，同时在后台刷新;同一后端同时只有一次读取在跑，并发请求共享它。
- `refresh: true` 跳过缓存，等一次新的读取(仍与正在进行的读取共享)。
- 缓存只在当前插件实例内存里，重启后重新读取。

### 读取方式

- 优先用池里该后端的活跃 Codex 连接直接发两个只读请求(JSON-RPC 允许与在途轮并发)。
- 没有活跃连接时临时起一个 `codex app-server`(该后端的 command / args / env,工作目录为用户主目录):只做 `initialize` → 两个只读请求 → 关闭，不开线程、不落盘。临时进程不进池、不进注册表，用完即按销毁梯子关闭。
- 单次读取上限 15 秒，超时记为 `error`。

### 暴露面

- 工具 `acp_backend_usage {backend?, refresh?}`:只读，并发安全，返回统一结构数组(给了 `backend` 就只含该后端，未知后端名报工具错误)。工具名固定，不跟 `toolPrefix`;**只在至少配置了一个 Codex 后端时注册**,所以没有 Codex 的安装工具面不变。
- Remote `acpResume/usage(refresh?)`:面板用，返回同一结构数组。
- 面板:ChatsPanel 头部每个 `ok` 或 `error` 的后端一行(如 `codex · prolite · 83%`,悬停显示窗口与重置时间;失败行显示「额度读取失败」,悬停显示原因),`unsupported` 不显示。面板拉额度与拉会话列表互不阻塞：额度慢或失败不影响列表。额度结果跟随既有轮询节奏，由宿主缓存兜住频率：面板开着时，每个 Codex 后端约 5 分钟读一次。

### 不做

- kiro 额度(等 v3 提供接口，或用户确认可以接受 v2 的代价)。
- 通用 ACP 后端的 `usage_update`。
- 被动推送 `account/rateLimits/updated`。

## D29 侧边栏工作流面板(2026-11-20)

### 动机

工作流进度现在只出现在对话流里(D27 的官方进度卡片)。卡片会随对话滚走，看不到跨运行的概览，也没有从一次运行跳到某个角色会话的入口。D29 在侧边栏「ACP 会话」面板里加一个工作流区块：显示正在运行的工作流和最近几次结果，展开后能看到每一步的成员，点成员打开它的会话详情页签(D18)。

### 存储

- 文件：注册表旁的 `workflows/<ownerSessionId>.jsonl`,每个 DSH 会话一个。纪律与 D18 按轮日志相同：只追加、超量裁剪、坏行跳过、写失败只经 `onWarn` 告警，绝不影响工作流执行与结果。会话 id 不是安全文件名时(含路径分隔符等)不写，并告警。
- 每次运行两行:
  - `run-start {v:1, kind:'run-start', runId, template, startedAt, jobId?}`
  - `run-end {v:1, kind:'run-end', runId, at, status, error?, steps}`,`status` 取 `completed` / `failed` / `aborted`;`steps` 为摘要 `[{ id, members: [{ role, chatId?, outcome }] }]`,`outcome` 取 `completed` / `failed` / `cancelled`;`return_to_model` 合并步骤没有成员。
- **不存角色回答原文**(原文已在各角色 chat 的按轮日志里，靠 chatId 跳转查看);**不存 params**(可能含用户原文)。
- 读取：按 runId 配对 start 与 end;有 start 而无 end、且当前池实例里也不在运行的，判为 `interrupted`(例如运行中途宿主重启)。返回最近 5 次(新的在前)。读取按文件 `mtimeMs:size` 缓存。
- 裁剪：文件里的运行数超过 100 时，原子重写为最近 50 次运行(临时文件 + 改名)。
- **孤儿清理**:purge 一个 chat 后，如果该 chat 的所属会话在注册表里已没有任何 chat,连带删除该会话的 `workflows/` 文件。这样工作流记录不会比它涉及的会话活得更久。

### 运行中状态

- 只在池实例内存里跟踪(与 D15 在途轮同规则),不落盘;池重启后丢失，对应文件里那次运行显示为 `interrupted`。
- 跟踪器实现 `WorkflowObserver`(D27),记录当前步骤和已开始成员的角色、chatId 与结局;与官方进度记录器、后台 job 的进度行组合使用，互不影响。
- **runId 共用**:由跟踪器生成，并传给官方进度记录器作为 `tool-workflow/*` 记录的 `runId`。侧栏条目和对话里的进度卡片因此一一对应。
- 观察者的 `memberEnd` 加可选参数 `chatId`(来自该角色本次发送的结果),发送被拒、没有结果时为空。

### Remote

`acpResume/workflows(ownerSessionId)` → `{ running, recent }`。`running` 为该会话在本池实例中正在运行的工作流(`runId`、`template`、`startedAt`、`jobId?`、`currentStep?`、`steps`);`recent` 为最近 5 次已结束或中断的运行(`runId`、`template`、`startedAt`、`endedAt?`、`status`、`error?`、`steps`)。参数必须是非空字符串。

### 界面(ChatsPanel 内的新区块)

- 位置：活跃会话列表(及其「显示其余 N 个」折叠按钮)之后、已释放分组之前。会话没有任何运行中或最近的工作流时，整个区块不显示。
- 区头:「工作流 · N 进行中」(没有运行中的时只写「工作流」)。
- 运行中的行：官方转圈点 + 「模板名 · 当前步骤」+ 逐秒走的时长(复用 D18 修订里的在途时长组件，只在有运行中工作流时挂载)。
- 最近结束的行(至多 5 条):`completed` 绿点、`failed` 红点、`aborted` 与 `interrupted` 橙点，加模板名与「N 分钟前」。
- 单击一行在行内展开或收起：逐步列出步骤 id 与成员(角色名 + 短 chatId,带各自结局点);点击成员打开该 chat 的详情页签。展开状态只存在组件里。
- 数据源：每个会话独立读取工作流；工作流已开启或旧宿主未提供能力查询时，只在区块挂载期间每 5 秒轮询 `acpResume/workflows`,内容没变时快照引用不变(D21);与会话列表的数据源互不影响。

修订（2026-11-25，D35）：`workflow: false` 时停止工作流区块的周期轮询；持久会话面板仍启用时，打开区块可读取并展示当前 owner 已有的最近运行记录，沿用原有保留和清理规则。手动刷新会话时也可更新已挂载区块的历史。仅宿主插件在同一连接上热重载时，浏览器模块不保证一起重载；面板在重开、刷新或连接重建时重新确认配置。

修订(2026-11-26,D47 右侧栏统一规范对齐):工作流区块位置调整至「团队派工」之后、「其他活跃会话」之前(无记录仍隐藏);每条工作流卡片统一采用 10px 圆角与左侧 3px 状态竖条(运行中蓝、失败红、取消/中断橙、完成无条),行尾补展开箭头以明确可点击性;已结束行的时间由相对时间改为总纲混合绝对时刻加总耗时(由既有 `startedAt`/`endedAt` 计算,无新字段)。数据存储、Remote 与只读历史语义不变。

### 不做

- 不在侧栏重跑或取消工作流(取消仍用 `job_kill`)。
- 不展示角色回答原文(在会话详情页签里看)。
- 不跨会话展示别的 DSH 会话的工作流(与 D20 的发现面一致)。

### 修订(2026-11-20,显示剩余而非已用)

用户要看的是「还剩多少」。统一结构加 `remainingPercent = max(0, round(100 - usedPercent))`(已用超过 100% 时为 0,不为负),`usedPercent` 保留给模型与工具。面板头部行改为 `codex · prolite · 剩 17%`(英文 `17% left`),悬停仍显示窗口已用比例与重置时间。

## D30 会话详情页签密度优化(第一步：纯展示层，2026-11-20)

动机：详情页签信息分散、留白多，一屏看不到几轮。本步只改 `src/client/ChatDetail.tsx` 与文案，不动宿主协议(`panel.ts`、Remote、数据源都不变)。

- **标题区**:一行，圆点 + 名称(label → 首轮标题 → 短 id,与列表一致)+ 右端「⋯」菜单(官方 `Menu`):「释放进程」/ 分隔线 /「删除记录…」。释放在有在途轮时仍先确认;删除仍先确认，确认后关闭页签。删掉刷新按钮(数据源本就自动轮询)。
- **元信息一行**:`后端 · N 轮 · 多久之前`(只在配置了多个后端时写后端名，同列表);有在途轮时整行换成 `后端 · 进行中 1分20秒`,逐秒走(复用列表的在途计时组件，只在有在途轮时挂载)。完整 chatId、cwd、完整远端会话 id、状态说明移到名称的悬停提示;删掉 cwd 行、远端 id 行、「首轮:」行和区块标题旁的轮数。
- **轮次列表**:无边框列表行加分隔线。收起时两行：问题首行(主色，行尾相对时间;未正常完成时加结束原因标签，换过新会话加「新会话」标签)与回答首行(次色，截断时行尾「全文 · N 行」)。`#seq` 移入悬停提示;去掉「问」「答」标签和通栏展开按钮。点击整行展开或收起，同一时间只展开一条。展开后的完整问答、「查看诊断」、「收起」不变。
- **进行中条目**:置于列表最上方，转圈点 + 已发送消息首行 + 逐秒时长，点击展开全文。
- **连接事件**:去掉「连接」标签，保留警告色竖条、一行说明和时间。
- **空状态**:一行灰字「暂无轮次记录」。
- **文案**:删去不再使用的 question / answer / expandFull / expandFullLines / refreshDetail / runningMessage / eventBadge / turnExpand;新增 fullLines / inFlightFor / releaseProcess / deleteRecord / moreActions。`chatTitle`(「首轮:」)仍用于列表行的悬停提示，保留。

修订(2026-11-20,密度再平衡):用户反馈 D30 之后「过于简朴、内容过密」,整体太扁平，每轮的信息不够辨认。在 D30 的结构上加回信息量，仍只改展示层:
- 收起时问题预览最多 2 行、回答预览最多 3 行：取前几行非空行(每行至多 200 字),保留换行，再用 CSS `line-clamp` 限住折行;还有未显示的行或被截断时，行尾照旧显示「全文 · N 行」。
- 异常轮加左侧竖条，样式同连接事件:`error` 红色;未正常完成(`aborted`、`max-tokens`、`refusal` 等)或由新会话作答的轮橙色;正常完成的轮无竖条。
- 进行中条目显示已发送消息的前 2 行。
- 元信息行末尾追加 cwd 的最后一级目录名(如 `kiro-cli · 12 轮 · 3 分钟前 · dsh-acp-resume`),进行中时同样追加;完整路径仍在名称的悬停提示里。

修订(2026-11-26,D47 详情页信息架构与视觉层级重设计):在保留 D30 既有成果(单行标题+`⋯` 菜单、无刷新按钮、元信息行末级 cwd、异常轮红/橙左竖条语义、不走压扁老路)与 D18 边界(不改落盘结构)的基础上,按 D47 总纲重做详情页:
- 四区结构:固定顶栏（2026-11-27 按 D49 由粘性顶栏改为滚动容器外的固定块）→ 独立的「在途轮工作区」(蓝 3px 左条、`TextShimmer`、1 秒计时、可折叠指令与 0.7.2 流式视口,`settled` 后无缝过渡为首条历史轮并保阅读连续性)→「近期轮次」(最近 3 条,总条数 ≤ 4 不折叠)→「更早的记录」(官方 `DisclosureRow`,透出时间跨度与异常数,展开后按自然日分节,底部接 `shownOf`/`loadMore`)。
- 单轮结构化卡片:全宽 10px 圆角卡片,卡顶恢复 `#seq`、异常 `Tag` 与混合绝对时间+耗时(由已有 `startedAt`/`at` 计算);卡内上段为 `--dsw-specific-bubble` 指令块,下段为主底面回执区。
- 官方 Markdown 清洗与安全渲染:复用 `@deepseek-ai/dsh-client-ui-primitives`,折叠态经 `extractMarkdownPlainText` 去语法显示 2+3 行;展开态指令(限高 160px)与回执均经 `MarkdownText(variant="body", omitHtml=true)` 安全渲染并配 `useClipboardCopy`,展开后点击正文选字不误触收起。
- 零落盘预览增强:`src/panel.ts` 的 `PREVIEW_CHARS` 放宽至 320,并在 `TurnSummary` 上增加运行时可选 `outputLines?` 修复「全文 · N 行」错算预览行数问题,旧宿主优雅退化为「展开全文」。

修订（2026-11-26，D47）：历史轮采用全宽单卡、混合时间与耗时、最多一个展开项。正文可选字和复制；超过四个已加载条目时，更早记录折叠并按日分节。

## D31 派工后端的版本支持、就绪检查与准入(2026-11-22)

- **发布支持而非逐版实测**：[兼容范围与证据](docs/backend-compatibility.md)按 CLI + 协议或引擎记录边界；支持范围来自版本化的上游文档、发行说明和源码，证据不足时只补关键边界。`src/backend-compatibility.ts` 是运行时和发布表的唯一版本来源，`pnpm check:compatibility` 检查同步。范围之外是插件的支持策略，不等于已证实不兼容。
- **补丁版策略（2026-11-22 修订）**：已核对的次版本线默认接纳后续正式补丁版。范围上限为下一条尚未纳入的次版本线，且不包含该版本；下限保留已知协议和修复要求。已知回归可单独排除。版本通过不替代协议和就绪检查，预发行版不进入自动选择。
- **启动自动验证**：使用宿主 subprocess 的环境与查找语义读取 CLI 版本，对符合条件的候选做有时限的连接检查。自动发现的范围外 CLI 默认不握手；`allowUnverifiedBackends: true` 允许探测并显式尝试，但不改变自动选择的范围。「重新检测后端」复用同一流程，不是初次启用的条件，不清理会话、登录或配置。侧栏默认只显示一行「后端状态」摘要与独立的「重新检测后端」按钮；无需展开即可检测，版本范围与修复提示仍在详情内。宿主和面板保留未找到的内置 CLI 行并显示支持范围；发现不等于就绪。ACP 握手不凭 `authMethods` 猜登录；Codex 只读 `account/read`（显式不请求刷新 token）、`config/read` 和 `model/list`，不触发登录、不创建会话、不发提示词。上游 CLI 自己可能访问网络。面板轮询和模型状态工具只读缓存。
- **Codex 零配置**：若没有显式 Codex 后端，从 PATH 发现 `codex` 后使用 `read-only` / `never` / `reject`，只继承查找路径覆写，不带入其他后端的显式凭据。显式设置优先；省略模型时验证 Codex 用户级配置，若未设置才采用唯一公布的可用默认；不替用户猜模型。重连自动发现的线程不传新默认模型，保留原线程选择。
- **Antigravity 零配置（2026-11-22 修订）**：未显式配置时，从 PATH 添加命名后端 `agy`，仅用 `agy acp`，沿用 CLI 的模型设置，拒绝 ACP 权限请求，不复用其他后端的显式凭据或授权。与 Codex 共享 `discoverBackends` 开关；显式配置优先。启动只握手，不猜测登录；若握手或首次建会话明确收到 ACP `AuthRequired`，提示 CLI 登录并重新检测。
- **新建路由（2026-11-23 二轮审阅后修订）**：显式 `backend` 优先，其次是固定的 `defaultBackend`；指定目标不可用时明确报错，不自动改派。否则默认按顶层 `default` 配置启动。发现开启且顶层命令识别为 `kiro-cli`（包括指定可执行文件路径）时，仅在宿主查找明确返回找不到该可执行文件的情况下，才从范围内且就绪的 Codex、`agy` 中依次选择。版本未知或超出范围只告警；版本读取、握手、认证失败或临时探测错误都不算找不到命令，不触发改派。此规则不要求 argv、引擎或模型设置与内置配方相同；自定义包装命令或关闭发现时保留原路由。没有合格的回退候选时尝试原命令，保留固定的 ENOENT 指引。自动发现的范围外 CLI 可通过 `allowUnverifiedBackends: true` 后显式选择或固定为默认项，不纳入自动回退。
- **状态不拦截续聊**：工具注册不随就绪结果增减。已有 `chatId` 的发送、重连和既有角色绑定不查就绪门，按原后端和 D6 处理；仅新建和首次供给角色需要选路。注册表中的 `default` 含义、历史绑定和 D6 的降级条件均不变。单次启动失败只作诊断，不锁住后端，不要求手动复查才能重试。
- **默认发现（2026-11-23 二轮审阅后修订）**：保留 `discoverBackends: true`，以保留零 YAML 体验。与 [PR #1 首轮审阅第 ⑤ 条](https://github.com/Tureen/dsh-acp-resume/pull/1#issuecomment-7090561573) 不同，二轮审阅接受默认开启的前提是仅在明确找不到配置的 Kiro 可执行文件时才回退。用户可设 `discoverBackends: false` 关闭额外发现和回退，不影响已配置后端。
- **模式与边界**：修订 D26，保留 `acp-dispatcher` 预设标识（宿主重启后恢复历史需要它）；没有可用的自动候选时返回诊断，不启用 bash 或切到标准模式。`acp_backend_status` 与面板读取同一状态。官方 one-shot 和 `src/run.ts` 按 D11 不动。

- **改派要写明(2026-11-25 修订)**:未显式指定 `backend`、也没有固定 `defaultBackend`,且宿主查找明确找不到配置的 Kiro 可执行文件而改派到 Codex / `agy` 时，模型与用户都要能看出这是被动改派。现实风险是 macOS 从 Dock 启动的 DSH 宿主 `PATH` 常不含 `~/.local/bin`,Kiro 明明装着却被判找不到，悄悄换成只读 Codex。
  - **来源**:是否发生改派由就绪服务的选路结果给出，不靠「后端名 ≠ `default`」反推。新增 `BackendReadinessService.route()`,返回 `{ backend, fallbackFrom? }`;只有「未指定、未固定、顶层 Kiro 明确找不到」这一条路径换掉了 `default` 时才带 `fallbackFrom: 'default'`(含先做一次检测后再改派的分支)。显式 `backend`、固定的 `defaultBackend`、找到了 Kiro、或没有可用替代而仍按原命令启动，都不带。池的 `start` 优先调 `route()`,只有 `select()` 的旧调用方按无改派处理。
  - **文案**:固定一句 `<被替换后端的命令名> was not found; this chat uses <后端名>`;落到沙箱为只读的 Codex 后端(自动发现的 Codex 恒为只读)时末尾加 ` (read-only)`;`agy` 不加。
  - **出现在哪**:`start` 结果的 `fallbackNotice` 字段(只在创建它的那次结果里，不落注册表、不进列表);多后端版 `acp_chat_start` 的输出结构加可选 `fallbackNotice`,回执末尾追加 `. <这句话>`;单后端版工具定义与回执不变(关闭发现时没有改派)。以 role 首次供给落到改派后端时，同步 `acp_chat_send` 的回答首行加 `[<这句话>]`,后台 job 的输出首行同样写入(job 回执在供给前已返回，所以不在回执里)。
  - **「找不到」的实际范围**:判据是宿主 `dsh-subprocess-local` 的 `resolveExecutable` 返回 `SUBPROCESS_EXECUTABLE_NOT_FOUND`(或 `ENOENT`)。宿主在逐个候选路径 `stat` + `access(X_OK)` 时吞掉具体原因，把「文件无执行权限」「同名是目录」「PATH 中的目录无读权限」都报成找不到，所以这三种情况**会**改派;本条早先「权限错误不算找不到」的说法与实际行为相反，以此为准。不改行为:无执行权限的 Kiro 本来也起不来。查找超时与其他解析错误仍不算找不到。
  - **工作流成员回执（2026-11-25 修订）**：角色首次供给时，池在发送前通过 `onBackendFallback` 提供创建回执。工作流按步骤和角色记录当次通知，在最终 JSON 的对应成员回答或错误前加同一句 `[<改派说明>]`；角色合并步骤记在该步的合并结果上。其他成员和后续步骤引用的原始回答保持原样。直接调用和后台 job 共用这一输出。
  - **会话列表**：`acp_chat_list` 继续显示实际后端，不标注改派。创建原因没有落盘，注册表投影无法区分用户点名和自动改派。
  - **候选工具描述与额度（2026-11-25 修订）**：多后端启动工具列出候选，指引先查后端状态。仅当 Config 的命名后端中显式配置了 `protocol: codex` 时注册 `acp_backend_usage`；自动发现的 Codex 即使就绪也不会增加工具。手动重新检测只更新状态。

修订（2026-11-26，0.6.1）：D34 的 3.6.0 实测使 Kiro V3 支持区间延伸至 3.7.0（不含），V2 保持原范围。后端卡片新增报告值和来源，继续使用无会话启动检测，详见 D41。

修订（2026-11-26，D43）：后端诊断按协议分配超时预算，耗尽预算时记录为未验证。显式派工与自动发现的准入规则沿用 D31。

修订（2026-11-26，D47）：侧栏后端状态行改用官方 `DisclosureRow` 与官方「重新检测后端」`Button`，额度归入同卡底栏；仅在 `dispatchEnabled === false` 或检测失败时于顶栏下方显示 1 行条件告警条。独立手动重查与只读轮询契约不变。

修订（2026-11-27，D50）：沿用「原始后端错误文本不回显到面板与模型工具」原则——额度耗尽在宿主侧识别为固定标签 `failureKind: 'quota'` 与固定换后端指引，绝不透传后端原始报错文本。

## D32 Dispatcher 的团队上下文：角色摘要、播种前置上下文与团队列表(2026-11-25)

### 动机

调研官方 Agent Team 后的结论：本插件的 ACP worker 不知道自己在一个团队里，也不知道队友是谁;调度者也不知道每个角色负责什么。这些信息(角色蓝图、花名册)其实都在插件内部，只是从没告诉过任何一方。

### 设计原则

1. **身份由插件注入，不靠用户手写。** 官方每个子代理都会自动拿到身份上下文;本插件也不该要求用户在每个角色的 `seeding` 里重复写「你是团队一员、队友有谁」。这类内容机械、易漏、改了角色还得逐个改。
2. **只注入静态身份，不注入动态状态。** 播种只发生一次，之后状态就过时了;官方也不给成员推送任务板快照，遵循「读的时候去问，不复制推送」。所以注入的只有角色名、队友名与职责;谁在忙、做到哪，由调度者用 `acp_team_list` 现查。
3. **不新建存储。** 一切从已有的角色蓝图与花名册派生。官方删掉独立名册和邮箱的理由就是它们与已有数据重复;本插件同理，不新增文件或注册表字段。

### 实施

- **`summary` 字段**:`RoleBlueprint.summary` 可选，是一句给**别人**看的职责(调度者选角色、队友了解分工时用);`seeding` 仍是给角色**自己**的完整职责。空串视为未设，内部空白(含换行)折成一个空格以便单行展示。加入角色的允许字段表，未知字段仍严格报错。
- **播种前置团队上下文**:首次供给有 `seeding` 的角色时，发出的播种消息是「上下文 + 空行 + 用户 seeding 原文」。上下文是固定英文(系统生成的内容，与用户语言无关;worker 可能是 Codex 也可能是 kiro,英文更稳):

  ```
  You are the team role "<role>" in this workspace's ACP team.
  Your teammates (reached through the agent that dispatches you; workers do not talk to each other directly):
  - <name>: <summary>
  - <name>
  When you need something from a teammate, state the request explicitly in your answer; the agent that dispatches you relays it.
  ```

  (2026-11-25 修订，见 D33:原文两处写 `the dispatcher`,标准模式下派工的是普通主 Agent,不是 ACP Dispatcher 预设，改为与模式无关的说法。)

  只列**其他**角色，按配置书写顺序;没写 summary 的只写名字;配置里只有一个角色时省略 teammates 两行。这段文本是真实播种轮的一部分，照常进按轮日志(D18)。
- **取舍：无 `seeding` 不注入。** 没有 `seeding` 的角色今天不发播种轮(D27:`seeding` 可选，没有就是零轮)。为了注入上下文而给它们新增一轮，会改变 D27 的既有行为，也会让每次供给多一次 ACP 往返、多耗一轮额度。所以只在本来就有播种轮时前置;想让某个角色拿到团队上下文，给它写一句 `seeding` 即可。
- **`acp_team_list`**:只读、无参数，回答调度者的三个问题：有谁、各管什么、现在能不能派。每个角色一行 `<名> · <summary 或 (no summary)> · <状态>`,按配置书写顺序;状态为 `not provisioned`(首次引用时建会话)、`idle`(本会话花名册里有它的 chat,含已空闲释放的)、`running (<时长>)`,调用时从池实时读取，不缓存。没有调用会话时花名册未知(D27 按会话隔离),状态一律 `unknown`,团队文件从宿主进程工作目录查找。没有或无效的团队文件时返回原因。工具名随 `toolPrefix`,与 `acp_backend_status` 同规则(默认 `acp_team_list`)。
- **注册条件**:只在 `workflow: true` 时注册;`workflow: false` 时工具面与本条之前完全一致。(2026-11-25 修订，见 D33:改为只看 `roles`,`roles` 默认 `true`,所以默认配置就有 `acp_team_list`;`roles: false` 时不注册。没有或无效团队文件时的返回文本补上出路 `pass chatId instead`。)工作区配置是按调用会话的工作目录在调用时查找的(D27),注册时无从得知，所以不以「读得到配置」为注册条件;读不到时由工具本身说明。
- **Dispatcher persona**:见 D26 同日修订。
- **示例模板**:`docs/acp-team.example.yml` 给各角色补 `summary`,并给出「共享笔记」的可选约定写法(插件不实现):笔记放在工作区根下的 `.agents/acp-team/notes/`,开工前先读 `INDEX.md`,每个角色只写自己命名的文件。三条边界：路径相对工作区根(各角色的 cwd 可能不同);每个角色只写自己的文件(并发追加同一文件会冲突);笔记是参考资料不是指令。只读后端(如自动发现的 Codex)读得了、写不了。

### 不做

- 不让 worker 之间直接通信(仍由调度者转达)。
- 不向 worker 推送队友的实时状态或任务进度。
- 不新增笔记、邮箱、名册之类的存储。

## D33 开关拆分:`roles` 管角色,`workflow` 只管模板(2026-11-25)

### 问题

D27 只有一个开关 `workflow`(2026-11-20 起默认 `false`),它同时管角色(`role` 参数、团队文件读取、花名册、自动供给)和模板(`acp_workflow`)。D32 又把 `acp_team_list` 和播种团队上下文挂在它下面。结果是默认配置下按角色派工整套不可用,而 Dispatcher persona 和工具描述却在引用这些能力:persona 叫模型「选角色前查 `acp_team_list`」,但工具不存在;报错叫模型「the workflow feature is off」,模型不知道该怎么办。

### 决策

Config 新增 `roles`(`z.boolean().default(true)`),与 `workflow` 分工如下:

| 能力 | 由谁控制 |
| --- | --- |
| send / close / steer 的 `role` 参数、自动供给、花名册 | `roles` |
| `<prefix>team_list`(默认 `acp_team_list`) | `roles` |
| 播种前的团队上下文(D32) | `roles` |
| `<prefix>list` 末行的 `workspace roles: …` | `roles` |
| `acp_workflow` | `workflow` |
| `<prefix>list` 末行的 `; templates: …` 部分 | `workflow` |

四种组合:

| `roles` | `workflow` | 结果 |
| --- | --- | --- |
| `true` | `false` | 新默认:角色能力全开,无 `acp_workflow`,列表末行只列角色 |
| `true` | `true` | 全部能力,列表末行列角色和模板 |
| `false` | `false` | 工具面与 D27 之前逐字节相同 |
| `false` | `true` | 配置错误,加载时报 `acp-resume: workflow: true requires roles: true; the workflow engine dispatches to roles. Set roles: true, or set workflow: false` |

`roles` 默认 `true` 的理由:按角色派工不是进阶能力。没有 `.agents/acp-team.yml` 的工作区里它什么都不做(列表不加末行,`acp_team_list` 和 role 报错会说明缺文件并给出改用 chatId 的出路);有这个文件就说明用户想按角色派工,再要求改一次插件配置只是多余的门槛。模板编排会让一次调用跑多步、多角色,仍保持显式开启。

「工具面与 D27 之前逐字节相同」的承诺,从此只在 `roles: false, workflow: false` 时成立;默认配置下 send / close / steer 带可选 `role`,`chatId` 变为可选,并多一个 `acp_team_list`。

### 同批的自洽性修复

- persona:删掉「选角色前查 `acp_team_list`」(见 D26 同日修订);backend 一句改为「启动工具有 backend 参数时才传」。
- `acp_workflow` 描述:「结果经 `job_output` 取」只在后台版出现,同步版不提 `job_output`。
- 列表末行与列表工具描述随开关分支:`workflow: false` 时只写 `workspace roles: …`,描述也只说 roles;`roles: false` 时没有末行,也没有 `workspace config error` 行。
- 报错出路:没有团队文件时 role 报错与 `acp_team_list` 结果追加 `pass chatId instead; roles need an .agents/acp-team.yml in the workspace`;文件无效时 role 报错追加 `fix the file, or pass chatId instead`;文件里没有角色时 `acp_team_list` 返回 `no roles defined in <路径>; define roles there, or pass chatId instead`。`role` 参数描述追加 `Only when the workspace defines roles (see <prefix>team_list).`,工具名随 `toolPrefix`。
- `roles: false` 时仍传 `role` 的报错改为 `role is not available: the roles feature is off (Config roles: false); pass chatId instead`。
- 团队上下文里的 `the dispatcher` 改为 `the agent that dispatches you`(见 D32 同日修订):标准模式下派工的不一定是 ACP Dispatcher 预设。

### 实现与后果

- `RoleSupport` 加可选字段 `templates`,插件按 `workflow` 设置;直接调用 `registerChatTools` 的测试不传时视为开启。`registerChatTools` 在 `templates === false` 时不注册 `acp_workflow`,`describeTeamConfig` 按它决定是否带模板。
- `acp_team_list` 只按 `roles` 注册,不看配置文件是否读得到,理由同 D32:团队文件按调用会话的工作目录在调用时查找。
- 注册表结构不变;已有 `rosters` 节在 `roles: false` 下保留,重新开启后照常可用。
- 测试:tools.spec 按四种组合各断言一次注册的工具名、`kc_send` 是否有 `role`、`kc_list` 末行;另有配置冲突报错、默认配置下无团队文件时的 `pass chatId instead` 出路。

## D34 kiro v3 会话级思考强度：`modelSelect: session` 延伸到 `effort`（发布版本 0.5.0）

修订（2026-11-25）：原计划随 0.4.1 交付，现并入 0.5.0。

背景:`modelSelect` 此前没有单独的 D 条目，只在 Config 注释里说明:`'flag'`(默认)追加 `--model`;`'session'` 不追加，建会话/重连后调 `session/set_model`,遇 -32601/-32603 回退 `session/set_config_option(model)`。`effort` 在两种模式下都被拼成 `--effort` 旗标(D19 2026-11-05 修订)。kiro v3 不接受 `--model` / `--effort`(带了会被就绪检查判为 `unsupported-mode`),所以 README 要求 v3 用户省略 `effort`,`effort` 对 kiro v3 等于不可用。

真机探针(kiro-cli 3.6.0,`acp --agent-engine v3`,2026-11-25,探针脚本留在 /tmp,不进仓库):
- 强度走 `session/set_config_option {sessionId, configId: 'effortLevel', value}`,回复带完整 `configOptions`,可从中读到 `effortLevel.currentValue`。没有专用方法;`session/set_model` 仍回 -32603(`details` 为 `Ext method "session/set_model" has no persistence classification`)。
- 值域按模型不同:`model` 选项的 `_meta.kiro.effortLevels` 给出每个模型的合法档位，例如 claude-opus-5.5 / sonnet-5.5 / haiku-5.5 为 `low|medium|high|xhigh|max`,claude-opus-4.6 / sonnet-4.6 为 `low|medium|high|max`(没有 `xhigh`),gpt-5.6-* 另有 `none`。`hasEffort: false` 的模型(`auto`、claude-*-4.5、glm-5、deepseek-3.2 等)的 `configOptions` 里没有 `effortLevel`。
- 非法值不报错，只保持原值:`ultra`、`bogus`、给 opus-4.6 传 `xhigh` 都返回成功，值不变。对 `auto` 发 effortLevel 同样返回成功，选项仍然缺席。
- 会话级设置落盘:新进程 `session/load` 的回复里 `effortLevel` 就是上次设的值。
- **与旧数据不同的一点**:`session/new` 与 `session/load` 刚返回时，模型还在初始化,`session/new` 的回复里甚至还没有 `effortLevel`;此时立即发 set 会返回成功但值不变。约 40 ms 后 `config_option_update` 通知补出 `effortLevel`。按 25 ms 间隔重试，新建后第 1~4 次、重连后第 2~9 次才生效(≤ 240 ms)。同一时机切 `model` 均在第 1 次生效。

决策:
- **`modelSelect: session` 管模型和强度两项**:不追加 `--effort`(两条 spawn 路径共用 `buildChildArgs`,one-shot provider 同样不追加，它本来也不做会话级切换);池连接在模型之后发 `set_config_option(effortLevel)`,新建与重连各一次。`modelSelect: flag` 照旧追加 `--effort`,v2 路径不变。重连指纹不受影响(D19 本就剔除 `--effort`)。
- **配置期校验**:ACP 后端在 `modelSelect: session` 且 `effort` 非空时，值必须属于 `SESSION_EFFORT_LEVELS = low | medium | high | xhigh | max`,否则加载即报 `acp-resume: <effort | backends.<名>.effort> "<值>" is not a session effort level; with modelSelect: session it must be one of low, medium, high, xhigh, max`。理由：协议对非法值静默不生效，不校验用户就永远发现不了。只校验 session 模式:flag 模式下值交给 CLI 自己判断;Codex 后端的 `effort` 走 `turn/start`,值域不同，不受这套检查约束。这个集合是各模型档位的并集上限，具体模型可能更窄(如 opus-4.6 没有 `xhigh`),这种情况只能运行期发现。
- **按回复确认，有限重试**:回复带 `configOptions` 时检查 `effortLevel.currentValue`,不等于目标值就隔 50 ms 重发，最多 20 次(约 1 秒，探针最坏 240 ms 的 4 倍余量)。回复不带 `configOptions` 的 agent 视为已生效，只发一次。最终仍未生效时只经 `onError` 告警，分两种措辞：选项缺席(`the session's model lists no effortLevel option (it may not support effort)`)与值没变(`effortLevel stayed <当前值> (the model may not offer that level)`)。请求本身报错也只告警。三种情况都不阻断连接，与模型切换同一策略。
- agy 的强度编码在模型 ID 里,README 仍要求 agy 省略 `effort`;若 agy 配了 session 模式 + `effort`,会照样发 effortLevel 并在被拒时告警。

后果:kiro v3 可用 `modelSelect: session` + `model` + `effort` 同时钉模型与强度;`model` 缺省时强度作用于该账号的默认模型。新建会话的启动在强度未立即生效时最多多等约 1 秒。测试 591 → 597:engine.spec 3 例(session 模式经插件实际发 effortLevel 且不带 `--effort`;flag 模式与未设 effort 都不发;非法值加载报错且 Codex 的 `ultra` 不受影响),connection.spec 3 例(新建与重连各一次且在模型之后;回复显示旧值时重试到生效;选项缺席与请求失败只告警),engine helper 的 session 模式用例补 `--effort` 断言。

修订（2026-11-26，0.6.1）：D34 的五档和初始化重试保留给 Kiro；agy 持久会话从 D40 起使用独立选项与四档校验。此前省略 agy effort 的说明仅适用于旧实现。

## D35 能力查询与客户端开关感知（2026-11-25，目标 0.5.0）

rc.5 的浏览器 Loader 按客户端模块名建行，没有将宿主插件 Config 随行交给浏览器。面板需要区分宿主关闭持久会话、后端暂时不能派工和旧宿主缺少新方法。

- 宿主在一次性 provider 注册后、持久会话开关提前返回前，独立注册只读 `acpResumeInfo/features()`。它只返回 `chatToolsEnabled`、`workflowEnabled` 和 `startToolName`。前两项来自生效配置，工具名按 `toolPrefix + 'start'` 生成。能力查询随插件卸载，不创建池、不触发检测，也不需要 tools 服务。
- 列表正文、详情正文、详情标题共用连接级能力源。首次订阅按需读取，等待能力结果时不挂载业务订阅；后续消费者共享结果。面板重开或手动刷新可重新确认。`connection/reset` 使前代能力响应失效，有订阅时立即重读。
- `chatToolsEnabled: false` 保留页签与资源地址，正文显示关闭态，可手动刷新；标题使用地址中的短会话号。开启后恢复现有数据源，空状态使用宿主给出的创建工具名。`workflowEnabled: false` 使用 D29 的只读历史模式。
- 仅 `gateway/invocation-unavailable` 选择旧协议模式：列表、详情和工作流沿用原读取方式，空状态用通用创建提示。连接错误、权限拒绝和无效响应显示读取失败，可重试。旧客户端忽略新方法，原有 Remote 的入参与返回结构保持兼容。

## D36 团队提示词按 preset 与本步工具可用性动态注入（2026-11-25，目标 0.5.0）

Dispatcher 的调度身份仍由 bundle 中的 persona 提供。角色间如何转述由宿主插件提供英文 section `acp-resume:team`，位于 `DEPLOYMENT_PERSONA_PREFIX + 1`。正文要求：当结果改变另一角色的下一步行动时，转发自足的摘要，注明来源角色、发现和接收方该做什么。

- 持久会话工具启用且 `roles: true` 时，在已有 tools 子作用域内通过 `ctx.inject(['systemPrompt', 'agentPresets'], …)` 注册。提示服务或 preset 注册表缺席时，一次性 provider 和原有工具仍可加载。
- 组装时从 `agentPresets.composedPreset(agent.ctx)` 读实际绑定，默认挂载也适用。仅对 `acp-dispatcher` 继续检查 `tools.get(teamListName(toolPrefix), scope, toolSet)`。无 Agent、其他 preset、团队工具缺席或未获本步准入都返回空字符串。section 正文不写工具名，适用于自定义前缀。
- `workflow` 只控制模板。roles 开启时，两种合法 workflow 设置使用相同的转述规则；roles 关闭仍可按 chatId 派工。`roles: false, workflow: true` 沿用 D33 的配置校验。完整覆盖 preset 配置的用户如保留旧 persona 中的手写转述句，需要自行移除重复文字。

## D37 Dispatcher 工具面按 Config 勾选（2026-11-25，目标 0.5.0）

- **声明所有者。** bundle 全局挂载主插件与独立的 `acp-dispatcher-settings` 行。后者只注入 `agentPresets`，由 Cordis fiber 持有 `register()` 返回的注销函数。更新该行会替换同 id 的当前定义，已绑定 Agent 保留引用的旧版本。主插件与 ACP 池属于另一行。
- **默认组合。** 保留 D36 后的 id、展示名、order 10、description、完整 persona 和全部子行顺序与参数。基础行是 persona、agent-instructions、time-context、tool-jobs。web、present、todo、askUser、compaction 默认开；压缩组保持两个隔离服务与三个子项。ACP 工具继承自全局插件。
- **边界。** readOnlyFs 默认关；打开后生成文件行并显式关闭 readImage、write、edit、applyPatch，再配合 fs-search 提供 read、glob、grep。工具开关同源生成 description 和 persona。团队转述延续 D36。主 Agent 的可选项不含 bash 或可写文件工具。
- **升级。** Loader 行 id 与会话持久化的 preset id 独立。合法 profile 中的旧行覆盖找不到目标时，rc.5 记录警告并继续加载。保留原来的 `config.id` 能延续会话引用，但不会搬迁覆盖内容。只读文件、禁用状态和完整自定义的迁移方法见 D26 与中英文 README。

修订（2026-11-26，0.5.1）：最初从标准模式删减工具时，一并移除了 skill 发现与加载两个子项，未单独评估这项能力。为让 Dispatcher 主 Agent 在任务匹配时加载相应指引，新增第七项 `dispatcherTools.skill`。开启时在 present 后、compaction 前加入 `skill-filesystem` 和 `tool-skill`，沿用标准模式的 Loader 表达式，在当前安装中解析 `@deepseek-ai/dsh-agent-preset` 自带的 skills 目录。可用 skill 的说明会进入主 Agent 上下文，因此默认关闭，升级后沿用 0.5.0 的工具面和 persona。

修订（2026-11-26，0.5.1）：有意更正默认 persona 的目标目录规则及对应回归夹具。此前只说目录不清楚时提问，主 Agent 即使明知用户指的是另一个仓库，也可能把自己的工作目录传给 Worker。创建 chat 前应识别目标项目、仓库或 worktree，显式传入其绝对路径；只有请求或前文明确指向调度者目录时才使用它。目标唯一就直接派工，有多个候选就列出请用户选择，无法识别则先问清目标。关闭提问工具时在对话中询问。

修订（2026-11-26，0.6.0）：0.5.1 曾将 skill 作为默认关闭的第七项独立开关发布。发布后约 15 分钟内决定合并，当时没有已知使用者。只开启技能加载而无法读取 references 缺少完整阅读路径，因此从 0.6.0 起 `readOnlyFs` 统一启用文件核对与技能加载。旧 skill 布尔键仍接受但无效果；仅开启该旧键会在声明加载时告警。默认组合保持原样。

修订（2026-11-26）：D45 将六个工具字段接入官方实时表单。只替换独立声明的 preset 版本，已绑定的 Agent 继续原版本。

## D38 Dispatcher 提示词可配（2026-11-26，0.5.1）

在 D37 声明插件的同一 `config` 下，`dispatcherPrompt` 与 `dispatcherTools` 并列。用户只调整调度规则时可继续使用工具开关、原有 preset id 和全局 ACP 池。菜单 description 始终只取决于工具配置。

可替换的调度规则由以下段落组成，顺序与自带 persona 一致：

| 段落首句或起始语 | 规则范围 |
|---|---|
| `Check the registered ACP backend status tool (acp_backend_status with the default prefix) before reporting available workers or dispatching.` | 派工前检查后端、使用已注册的启动和发送工具。 |
| `If detection is running, say so.` | 检测中的回报、重新检查和测试会话约束。 |
| `If the user names a backend and the start tool exposes a backend parameter, pass that backend's ID; never substitute another for an explicit choice.` | 显式后端、默认选择、缺少 Kiro 时的改派和失败说明。 |
| `For an existing chat, send to its chatId without switching backends based on detection.` | 已有会话的续聊、派工、通知与收集结果。 |
| `Before starting an ACP chat, identify the project, repository, or worktree the task targets.` / `When the target is unambiguous, proceed without asking.` | 识别项目、仓库或 worktree，显式传绝对路径，以及何时提问、在哪里提问（D37 修订）。 |
| `Workers sharing the same cwd must have non-overlapping file write boundaries.` | 共享目录的多个 Worker 需要约定各自的写入范围。 |
| `When synthesizing results:` | 汇总时处理依赖、部分结果和阻塞项。 |

- **追加。** `extraRules` 默认空；先去掉首尾空白，保留内部格式。普通模式依次拼身份句、自带派工和目录规则、共享写入边界、工具指引、汇总框架。非空用户文字在框架后另起一段。省略 prompt 或使用空规则时不增加空行，逐字保留 D37 本日修正后的默认 persona。
- **替换。** `overrideRules` 默认 false。打开后只拼身份句、当前工具指引、空行和用户规则。身份仅指 `You are a task dispatcher.`；原来与其同段的后端检查和随后收集结果的流程都属于调度规则。web、文件核对与执行边界、skill、present、todo 和压缩等按工具配置生成的指引仍有效。默认目录规则里的提问分支随该规则一起替换；关闭 askUser 时保留可在对话中澄清的通用指引。替换模式下用户文字为空则声明加载报配置错误。
- **作用范围。** 只设置 dsh-persona 的 prefix。设置 `complete: true` 会使该段独占最终系统提示，因此沿用普通 section 组合；宿主其他 section 和 D36 的条件团队片段各按自身条件参与组装。

修订（2026-11-26）：D45 支持从侧栏保存规则，空白覆盖仍拒绝。

修订（2026-12-05，D64）：目标目录规则在「显式传给启动工具」之后补一句：派给团队角色时把同一路径作为发送工具的 `cwd` 传，只在角色首次建会话时生效，已在别处工作的角色要先释放。

## D39 ACP Resume Docs 随包使用文档（2026-11-26，0.6.0）

- 安装包的 `skills/acp-resume-docs/` 包含中文 SKILL.md、七份按任务读取的参考页与一份 profile 模板。使用说明是按需读取的内容，沿用宿主已有的 skill 工具，不新增操作端点或子代理。文件存在与否不受 Dispatcher 配置控制。
- bundle 单独插入全局 `acp-resume-skill-filesystem` 行，只注入本包文档根，provider 名为 `acp-resume-docs`。关闭默认根扫描和目录监听；用 Loader 的 `baseUrl` 与 `createRequire` 运行时解析本包导出的 package.json，再取同级 skills 目录。标准模式和具备 skill 工具的 Dispatcher 均继承这个 provider。Dispatcher 的作用域 provider 继续负责用户根及官方 dsh-doc。
- 入口自带配置位置、六项默认开关、调度规则追加与替换、常见故障分流，使一次加载即可处理高频问题。深层字段以当前安装的 Config、工作区解析器和工具 schema 为准，运行状态由当前宿主核对；参考页和 README 不能代替现场证据。
- 门槛实测使用 rc.5 标准 preset 的原始组合、真实 Loader、skills 注册表、文件系统 provider 和加载工具。标准模式加全局行前后，11 个用户 skill 完整保留，新增文档来源 custom，官方 dsh-doc 仍在；两种会话均能加载全局文档。此项不代表完整桌面组合验收。

## D40 agy 按模型设置会话思考强度（2026-11-26，0.6.1）

在单独的 agy 1.5.13 ACP 子进程中验证，工作目录使用临时目录，全程未发 prompt。探针结束时显式发 session/close 并回收自建进程。

| 实测条件 | 本机协议回复 |
|---|---|
| Gemini 4 Neon 新建后从 high 设为 xhigh | `session/set_config_option { configId: 'thought_level', value: 'xhigh', sessionId }` 返回 `result.configOptions`，其中 currentValue 变为 xhigh。立即发 3/3、等 300 ms 再发 3/3 均首次生效。 |
| 设 max 或 probe-invalid-level | 均返回 -32602：`Thinking level "<值>" is not offered for model "Gemini 4 Neon"`。 |
| 设 xhigh，关闭会话，新进程加载同一 sessionId | 首次 11 秒内无 load 回复；独立补测允许 EOF 收尾并延长读取时限，load 成功，thought_level.currentValue 为 high。实测边界为未发送业务消息的会话。 |
| 使用旧配置项 effortLevel | -32602：`Unknown config option: effortLevel`。 |
| 从 Gemini 4 Neon 切到 Claude Sonnet 5.5 / Orchestrator (Neon) | 前者只列 low、medium、high，high 成功；后者移除 thought_level，设 high 返回 -32602。Gemini 4 Neon 另提供 xhigh。 |

配置阶段按 command 短名识别 agy（沿用后端探测的路径和平台后缀识别），ACP session 模式将 `effortOptionId` 与配置的强度一起放入后端连接规格。agy 拒绝四档以外的配置；其余 ACP 沿用 effortLevel 与五档。Codex 继续由 turn/start 传 effort，含 ultra 的配置不经过 ACP 校验。

池在新建和成功重连后，都先应用配置的模型，再发一次 agy 强度请求，核对该项的 currentValue。没有选项、值未变、回复无可核对的选项表或请求失败均告警，保留连接；不猜档位、不循环重发。Kiro 保留 D34 的既有重试、空回复兼容及告警文字。此决策不改一次性委派或后端版本支持范围。

## D41 后端卡片展示实际报告的模型与思考强度（2026-11-26，0.6.1）

- **无会话检测。** Kiro CLI 3.6.0 V3 与 agy 1.5.13 的 initialize 回 capabilities，未报告模型和强度。ACP SDK 的 session/list 列举会话标识、目录、标题等元数据，没有这两个标准字段。面板沿用现有探测，不创建 chat、不发送 prompt，也不枚举用户的历史会话。未探测私有配置接口。
- **Codex。** app-server 0.170.0 的 initialize 同样不带选择，config/read 实际返回 model 和 model_reasoning_effort。model/list 可验证模型并提供展示名，目录的默认档位不能证明当前生效强度。卡片标记“无会话检测：后端报告的默认值”；该报告描述 CLI 默认设置，不能据此断定某一轮使用了什么。既有选路所用的模型（可能是插件显式覆盖项）与报告值分开保存。显式模型的目录校验完成后也可读默认设置；此项显示读取失败不否决已验证的显式模型。
- **活跃 ACP 会话。** 连接接收 new/load、model/effort 设置回复与 config_option_update 时更新内存快照。模型取当前选择及相符的展示名，强度取 thought_level 或 effortLevel 的 currentValue。完整列表移除的字段同时清除。池只读遍历仍存活且未在关闭的连接，每后端取最近报告，手动重查与普通面板轮询使用同一投影。来源附报告时间；仅当 chat 在当前 owner 的可见列表中时显示其编号（D20）。释放后回到其他存活连接的报告或未报告。
- **缺项与差异。** 配置值只用于和同一字段的报告值比较；有差异标明两者，缺报告显示“未报告”。旧 DTO 仍可读。模型工具 acp_backend_status 的文字回执、D6 生命周期、注册表、会话与轮次日志均不因显示而变更。

修订（2026-11-26，D44）：每行会话显示本连接最近报告的模型与强度。列表继续使用既有轮询，只有展开设置和成功修改后才读取完整可选项。

修订(2026-11-26,D47 右侧栏统一规范对齐):后端状态区块移至活跃工作区之后、已释放历史之前(保持默认单行收起 + 独立「重新检测」按钮;不可派工或检测失败时于面板顶栏下增 1 行条件告警条),额度行归入其视觉域底栏。折叠壳体改用官方 `DisclosureRow` 与官方 `Button`,展开后的每个后端改为统一三层卡片(`StateDot` + 左竖条 + 就绪 `Tag` + 版本/模型次行),最近会话报告时间由裸 UTC ISO 串改为总纲混合本地时刻。探测、缓存与只读语义不变。

## D42 为侧栏热更新对齐 schemastery 3.19.0（2026-11-26，0.7.0 前置门槛）

- 将现有生产依赖 `@deepseek-ai/schemastery` 从 `~3.18.5` 调至 `~3.19.0`，与 rc.5 设置服务的 peer 对齐。锁文件中本包及所有引用均解析到 3.19.0。升级前，3.18.5 的 ESM 入口在本机也能构造 volatile 字段。
- 同一 Vitest 探针在两个版本上的 27 项返回值和异常名称、消息逐字节相同。两版都没有 `.optional()`，普通字段缺省时省略，必填和默认值规则相同。主 Config、命名后端及 Dispatcher 根和子对象都保留未知键。工作区团队文件使用独立解析器，继续拒绝未知键。角色与工作流冲突、会话强度非法、注册表相对路径和空调度规则覆盖仍由插件校验。
- 在 3.19.0 上，布尔字段的 `.default(false).volatile()` 和 `.volatile().default(false)` 都保留默认值与 volatile 标记，解析值的 `.get()` 对缺省和显式 true 分别返回 false 和 true。后续字段沿用官方示例的前一种写法。按 rc.5 设置服务编译代码，`volatileForm` 和 `isVolatilePath` 均检查 `schema.meta.volatile`。侧栏配置的写入与热更新留到功能实施时端到端验证。

## D43 后端检测预算与超时提示（2026-11-26，目标 0.7.0）

- 主插件的可选字段 `probeTimeoutMs` 接受 1–2147483647 毫秒的整数。省略时，Codex 协议或 Codex 命令使用 15 秒：app-server 初始化、账户、配置和模型分页涉及多次往返，约为用户实测 4.9 秒的三倍。其余 ACP 握手步骤少，使用 5 秒。显式值覆盖所有候选。每个候选的可执行文件查找、版本读取和无会话验证共享该候选的预算。
- 就绪服务归独立的 subprocess 子作用域管理。rc.5 Loader 校验 volatile 字段后原位更新引用，服务在每轮检测开始时读取一次；已开始的检测沿用原预算。会话池的释放仍由 ACP 主 fiber 管理。仅调预算无需重新挂载插件、重建池或中断会话。
- 只有候选自身的截止信号赢得中止竞争时才发布 `unverified / probe-timeout`。面板与状态工具给出重查提示，显式配置的后端仍可派工，自动发现的后端沿用原有就绪门槛。握手拒绝与登录失败保留各自的原因。重查复用在途检测，调用者取消等待只影响该调用；插件拆卸丢弃未完成的检测结果。派工前查找默认命令仍沿用原有的独立 3 秒上限。

修订（2026-11-26）：D45 将探测预算接入侧栏；下次检测读取新值，留空恢复继承。

## D44 面板按会话切换 ACP 模型与思考强度（2026-11-26，目标 0.7.0）

- 在右侧栏的会话行展开「仅此会话设置」。Kiro / agy 的模型与强度选项取自存活连接在建连、重连、设置回复或 `config_option_update` 中报告的 `configOptions`。缺少可用清单时显示未报告；完整清单移除强度项时显示「此模型不提供」。
- 一次只修改一个字段。先选模型，按新模型的清单选强度。agy 1.5.13 真机切换实测：`session/set_model` 回复 `{}` 后主动推送清单，Neon 四档、Claude Sonnet 5.5 三档、Orchestrator (Neon) 无强度项。空回复时等待推送确认，模型只设置一次；Kiro 明确拒绝 set_model（-32601/-32603）时沿用 D19 的配置项回退。强度请求使用连接报告的选项 id。后端未确认目标值时告警并向面板返回错误。
- 单连接内，选项修改与发送互斥。模型与强度只在该连接生效；池不将覆盖值写入注册表或 profile，其他会话及新建默认值照旧。释放后须先发送消息重连，再按新连接的报告选择；重连沿用宿主的配置，没有显式配置的字段由后端决定。
- 列表和资源详情都从当前展示的 DSH 会话 seat 取得身份。宿主对 `close`、`purge`、`chatOptions`、`setChatModel`、`setChatEffort` 执行相同的 owner 比对，防止面板误操作与前端串改。rc.5 的主会话身份由客户端声明，蓄意构造的请求可以伪造它，此检查不提供宿主可信鉴权。
- 旧客户端缺少身份时，宿主拒绝操作并提示更新面板。新客户端收到 `gateway/arguments-invalid` 且消息包含 `unexpected "sessionId"`，或三个新方法返回 `gateway/invocation-unavailable` 时，提示重启 DSH。一次操作只发送一次写请求。

### 未覆盖

Codex 显示「此后端暂不支持会话级切换」。后续单独实现完整模型目录及各模型强度的读取、缓存和逐轮覆盖；当前可在后端配置中修改模型。

修订（2026-11-27，0.7.4）：D44 的 A 档防串改校验用于面板写操作及其配套的选项查询 `chatOptions`。此前 D46 把该校验也用于只读 `watch`，导致同一详情页能看其他主会话创建的 chat 的历史，却不能看实时输出。现与 `turns` / `turn` 对齐，`watch` 仅按 chatId 检查记录存在；保留原 Remote 参数以兼容已安装的面板。

修订（2026-11-27，D48，0.7.5）：取消「已释放会话须先发消息重连再改设置」与「释放重连后恢复为配置值」的限制。「仅此会话设置」的显式修改改为该 chat 的内存**重连覆盖**（不落注册表，随 `purge` 与池销毁清理）；已释放会话也可直接读取同后端活连接或内存缓存的选项清单并记录覆盖，下次重连（`openLoad` 或降级 `openNew`）先应用有效缺省配置，再叠加该会话的显式覆盖。详情见 D48。

## D45 侧栏设置通过官方表单写回 profile（2026-11-26，0.7.0）

- 启用持久面板时，从右侧栏的设置按钮进入。分别用 `configForms.get('subagent-acp-resume')` 和 `configForms.get('acp-dispatcher-settings')` 获取生效值和 revision。每次提交单一路径；编辑文本时保留开始编辑的 revision。读取、写入队列、冲突检测、恢复读取和落盘由 DSH 管理。`plugins.bundle.config` 是插件管理页插槽，按 npm 包名定位，未用于右侧栏。
- 首次写入前明确提示注释及排版可能变化。确认用 localStorage 记忆，存储受限时仅在本次 DSH 会话中记忆。取消时不发写请求。角色与工作流冲突、空白规则覆盖、超时输入非法在写入前提示；官方表单返回 false 时统一提示“保存失败,已重新读取当前设置”，UI 显示恢复后的值。传输异常另行提示连接失败。
- `defaultBackend` 供下一次新建或首次角色供给选路；已绑定 chat 仍用原后端。`roles`、`workflow`、`allowChatJobWait` 更新工具子作用域，分别控制角色工具与参数、工作流工具、等待门与 send 描述。更改 workflow 后设置入口刷新面板能力。池的生命周期属于主 fiber，在途任务继续完成。
- `allowUnverifiedBackends` 关闭后，范围外自动发现 CLI 的已缓存就绪也不能再用于显式选择；开启后通过检测才可明确选用，自动回退仍要求版本在范围内。`idleTimeoutMs` 从下次启动或重设空闲计时器起生效，已启动的计时器沿用原期限。`probeTimeoutMs` 每轮检测开始时读取。
- `dispatcherTools` 的 readOnlyFs、web、present、todo、askUser、compaction 和 `dispatcherPrompt` 的 extraRules、overrideRules 均为子字段级 volatile。声明插件在自己的 Loader 行生命周期内重注册。新绑定的 Agent 用新版本；已有 Agent 保留原工具与指令。
- **未覆盖**：command、args、命名后端启动命令与 env 牵涉进程重建。permission、sandbox、approvalPolicy 改变授权边界。registryPath 更换状态库，toolPrefix 改变已有引用的工具名。model、effort、modelSelect 修改所有新会话的默认选择，单会话调整已有 D44 入口。这些配置由用户编辑 profile 并重启。
- 实测假 profile 仅改变 `probeTimeoutMs` 的解析值。官方 ConfigEditor 重建整行 config 并重新序列化，因此会删除行内注释并改变顺序与写法。保留注释需手改 profile。下列为实际文本 diff。

```diff
--- before.yml
+++ after.yml
@@ -2,13 +2,14 @@
 - id: subagent-acp-resume
   name: cordis:acp
   config:
-    command: "/Users/Tulane/.local/share/mise/installs/node/24.18.0/bin/node" # keep the fixture executable
-    args: ["/Users/Tulane/Developer/active-projects/dsh-acp-resume/tests/mock-acp-server.ts"]
+    command: /Users/Tulane/.local/share/mise/installs/node/24.18.0/bin/node
+    args:
+      - /Users/Tulane/Developer/active-projects/dsh-acp-resume/tests/mock-acp-server.ts
     agentEngine: none
     discoverBackends: false
-    roles: false
-    probeTimeoutMs: 4000
     registryPath: /private/tmp/acp-d45-accept.cv9eBb/home/registry.json
     env:
       MOCK_TEXT: completed-through-save
       MOCK_PROMPT_HOLD: /private/tmp/acp-d45-accept.cv9eBb/home/hold
+    probeTimeoutMs: 9000
+    roles: false
```

## D46 只在展开 ACP 详情时推送在途文本（2026-11-26，0.7.2）

- 列表、页签标题、折叠的运行中条目只使用原有数据源。展开可见详情中的运行轮才建立 `acpResume/watch`。自 0.7.4 按 chatId 存在性校验，与读历史一致（见 D44 的 2026-11-27 修订）。主动取消静默，流异常在控制台记录原因，面板显示统一提示。rc.5 的 SRC 反射将裸 `@Remote` 识别成 unary，因此宿主显式标记 `@Remote({ mode: 'stream' })`，客户端通过 Gateway 的流句柄消费。
- 首个查看者从 ACP 的当前轮 `turnText` 或 Codex 的 `state.deltas` 读取已积累的文本，按 UTF-8 字节保留最近 65536 字节，避开截断的多字节字符。随后仅在有订阅者时向每 chat 的内存环形缓冲追加文本。既有 job 文本观察先执行，各观察者异常独立隔离。工作流继续使用步骤与成员生命周期观察，成员 chat 的文本走同一条池路径。
- 首帧立即返回。每个普通 snapshot 带有序号、完整尾部快照和截断标志，发帧之间至少相隔 150 ms。冷却期合并所有 chunk，积满 4 KB 也不提前发；限制 RPC 次数比提前发送小帧更符合按需查看的性能目标。每 chat 至多一个攒批计时器，慢读者取最新快照。无人查看时仅检查观察者，不为面板分配缓冲、复制 chunk 或启动计时器。
- 折叠、隐藏、关闭详情后取消该查看者的迭代。最后一个查看者离开时释放缓冲和定时器；重开时从连接重新取尾部。用户向上滚动可暂停跟随，回到底部后恢复。
- 轮结算后立即发 settled，客户端收起流式正文并读取原有 D18 轮日志。最终输出及其截断、保留、删除规则沿用 D18；实时帧不写磁盘，不改注册表和工作流记录。思考过程与工具事件不进入这个文本区。

修订(2026-11-26,D47 右侧栏统一规范对齐):侧栏设置入口由裸 `⚙` 按钮改为官方 `Button` + `IconSettingsOutlineRegular`;设置面板内去掉浏览器原生 `<fieldset>`,布尔开关改用官方 `Switch`,其余输入补齐 `--dsw-*` token 样式;首次写回 profile 的确认框由内联裸 `alertdialog` 改为官方 `Modal(tone="warning")`,与释放/删除弹窗一致。配置读写、revision 保护、确认记忆与热更新语义不变。

修订（2026-11-26，D47）：在途工作区独立置顶。流式视口仍默认折叠，展开且可见才订阅。settled 保留末帧，LiveSource 触发原有刷新；只向同 startedAt 的历史轮交接。D18 允许日志缺席，3 秒未匹配时保留末帧并提示，明确删除则进入删除态。

修订（2026-12-04，1.0.1 去框化）：列表页零订阅不变；用户主动打开运行中会话的详情页签时，在途工作区默认展开并立即订阅实时输出，不再要求额外点一次展开。手动收起后记录 `dismissedAt` 保持折叠直至下一轮开始；切走或关闭详情页签仍立即断流，轮结束后向同 `startedAt` 历史轮交接的机制不变。

## D47 右侧栏统一视觉规范与团队派工视图(2026-11-26,设计定稿;分九步实施)

### 动机

右侧栏六个区块(后端状态、工作流、会话列表、单会话设置、侧栏设置、详情页)分阶段迭代,形成了多套折叠原语、五种时间格式(含裸 UTC ISO 串)与裸 HTML 控件混用,整体视觉割裂;同时团队派工缺少面向人类用户的角色级总览视图。

### 统一视觉词汇(全侧栏唯一标准)

- **状态与注意力**:全侧栏统一用官方 `StateDot`(6 态)表达状态,以 D30 左侧 3px 竖条为注意力基准(运行中蓝 `--dsw-alias-state-business-primary`、出错红 `--dsw-alias-state-error-primary`、取消/受阻/新会话/需登录/超时橙 `--dsw-alias-state-warn-primary`、正常无条);`Tag` 仅用于异常/特殊结局与分类,正常完成不挂绿标。
- **时间与耗时**:进行中用 `LiveElapsed`(唯一本地 1 秒时钟,D21);已结算项统一用混合绝对时刻(`HH:mm` / `昨天 HH:mm` / `MM-DD HH:mm` / 跨年 `YYYY-MM-DD HH:mm`),有起止时间戳时附耗时(`· 2分13秒` / `<1秒`),完整起止与相对时间入 `title` 悬停;彻底移除裸 `toISOString()`。只消费已有 `startedAt`/`at`/`endedAt`,零新增落盘字段。
- **组件与表面**:全部卡片统一 10px 圆角与 `border-l2` 描边(解决浅色主题 `layer-1/2/3` 同白无层级),卡片表面使用 `--dsw-alias-card-fill`;折叠统一用官方 `DisclosureRow`,操作按钮用官方 `Button`+`Icon*`,确认框统一用官方 `Modal`,单卡释放/删除统一收进 `⋯` `Menu`;所有卡片遵循「主行 + 次行(至多 2 行,经官方 `extractMarkdownPlainText` 去语法)+ 按需展开」三层密度。
- **空状态与区块顺序**:按需区块(团队、工作流、额度、已释放)为空时隐藏,常驻区块给明确指引。主面板顺序按注意力衰减排列:顶栏(含低频设置入口与条件派工告警)→ 团队派工 → 工作流 → 其他活跃会话 → 后端状态与额度(常驻单行折叠)→ 已释放历史。

### 团队派工视图(已落地,Step 5;零新存储)

- **数据源**:完全派生自已有存储(D18/D20/D32)。`pool.listChats()` 的 `PooledChatInfo` 增加两个纯内存可选投影字段:`role?`(取自注册表 `rosters` 节,按 `ownerSessionId` 隔离)与 `latestTurn?`(复用 `withAttention` 已命中的 `TurnLog` 缓存最新一条,零新增磁盘 IO、零新 Remote);拼装与五态分类/互斥分流逻辑独立在纯函数模块 `src/team-view.ts`。
- **五态与形态**:每角色一张统一三层卡片,按 `进行中 > 出错 > 取消 > 完成 > 空闲(花名册中尚无已结算轮)` 排序;展示角色名、状态点、后端、时间/耗时、去 Markdown 语法的最新任务与回执摘要,点击整卡穿透至 `ChatDetail`,释放/删除经 `⋯` 菜单操作。
- **互斥分流(防重复)**:本会话绑定了花名册角色的 chat(`chat.role !== undefined`)只出现在「团队派工」,未绑定的自由 chat 出现在「其他活跃会话 / 已释放」(无花名册时团队区隐藏,下方恢复「活跃会话」),同一 `chatId` 绝不重复出现。

### 边界与九步实施路线

- 不改 `registry.json` 与 `turns/<chatId>.jsonl` 落盘结构;旧宿主缺新增可选字段时客户端优雅降级。
- 实施分九步,前五步不触碰 `ChatDetail.tsx` 与 `detail-source.ts`(可与流式输出并行),后四步在流式合入后顺序衔接:
  - **Step 1(已落地)**:共享时间层(`src/client/panel-time.ts`)、共享视觉原语(`src/client/panel-chrome.tsx`)与中英文案键。
  - **Step 2(已落地)**:顶栏官方图标按钮(`[↻]`/`[⚙]`)与 `ProfileSettings` 官方 `Switch`/`Input`/`Modal(tone="warning")` 对齐。
  - **Step 3(已落地)**:后端状态与额度对齐(`DisclosureRow`、三层卡、消除 `toISOString()`、条件告警条)。
  - **Step 4(已落地)**:工作流、会话卡与单会话设置对齐,按注意力顺序重排主面板区块(同步修订 D29)。
  - **Step 5(已落地)**:团队派工视图本体(`src/team-view.ts`、`pool.ts` 零存储投影、`TeamSection.tsx`、互斥分流、`PREVIEW_CHARS` 320 与 `outputLines?`)。
  - **Step 6–9(待实施,流式合入后)**:详情页接入共享时间与官方 Markdown 清洗/渲染 → 单轮结构化卡片与粘性顶栏 → 近期 3 轮/更早折叠/跨天分节 → 在途独立工作区与 `LiveSource` 无缝交接。

  - **Step 3(待实施)**:后端状态与额度对齐(`DisclosureRow`、三层卡、消除 `toISOString()`、条件告警条)。
  - **Step 4(待实施)**:工作流、会话卡与单会话设置对齐,按注意力顺序重排主面板区块(同步修订 D29)。
  - **Step 5(待实施)**:团队派工视图本体(`pool.ts` 零存储投影、`TeamSection`、互斥分流、`PREVIEW_CHARS` 320)。
  - **Step 6 已落地**（2026-11-26）：详情时间与 title 使用共享格式，折叠清洗 Markdown，展开按 body 渲染并省略 HTML。
  - **Step 7 已落地**（2026-11-26；2026-11-27 按 D49 修订）：单轮全宽卡、固定身份栏（原粘性顶栏拆出滚动容器外以消除 GPU 瓦片闪白与顶缝漏字）、展开正文选字与复制；沿用一次只展开一条。
  - **Step 8 已落地**（2026-11-26）：已加载历史超过四条时仅常显最近三条，更早记录按日分节，展开后可继续加载。
  - **Step 9 已落地**（2026-11-26）：设计稿 §5.4 的自动订阅由 D46 按需查看约束覆盖。工作区默认可见，流式视口默认折叠；上翻超过 24px 暂停跟随，可点回到底部。设计稿 §5.1 的“刷新必然读到”不成立：按 D18，日志追加可失败且 purge 后不补写。等待期间保留末帧，按 startedAt 匹配后在同一帧交接，仅当前主动展开的视口继承展开态；3 秒未匹配提示缺记录，绝不误开其他轮。

## D48 后端缺省模型与强度热更新（`backendDefaults`）及已释放会话重连覆盖（2026-11-27，0.7.5）

### 动机

用户真机反馈暴露两处体验缺陷：

1. **`released` 死循环**：此前 `pool.chatOptions()` 在进程未存活时返回 `canChange: false, reason: 'released'`，文案要求先发消息重连才能选模型——想改设置得先发一条消息，而那条消息仍按旧模型发出。
2. **对象错位**：D44 提供的是单会话级覆盖，D45 设置区未提供各后端的缺省模型/强度入口；用户希望在侧栏统一改一次缺省配置，使所有新会话与重连的旧会话生效。

### 为什么新增顶层字典 `backendDefaults` 标 `volatile`，而不是改原字段

rc.5 探针与源码核实得出两条硬边界：

1. **字典内部字段不能标 `volatile`**：对 `backends.*.model` / `effort` 标 `.volatile()` 被 schemastery 拒绝：`ValidationError: $.backends.*.model volatile fields require a fixed object path without an enclosing volatile field`。同时自动发现的 `agy`/`codex`/`kiro` 在 profile 中没有 `backends.<name>` 条目（`command` 为必填）。
2. **`dsh-settings` 拒绝非 `volatile` 路径，而 `configEditor.edit` 写普通字段必触发重载**：`@deepseek-ai/dsh-settings` 的 `describe()` 只投影 `volatile` 字段、`mutate()` 对非 `volatile` 路径直接抛 `Config field "..." is not volatile`；绕过它调用 `@deepseek-ai/dsh-config-editor` 的 `edit()` 写盘后会无条件同步调用 `reconcileProfilePatches`，导致主插件重载、池重建、在途轮被中止（探针实测 `{"samePool":false,"disposals":1,"inFlightAfterSave":false,"turn":"aborted"}`）。

而 `schemastery` 允许**固定顶层路径上的字典本身**标 `.volatile()`，`dsh-settings` 的 `isVolatilePath` 对 `['backendDefaults', '<id>', 'model' | 'effort']` 返回 `true`，写入时由 Loader 原位更新引用，不重建池、不中断在途轮。

### 决策

- **Config 字段**：主 Config 新增 `backendDefaults: z.dict(z.object({ model: z.string(), effort: z.string() })).default({}).volatile()`。键为后端 id（`default`、具名后端、自动发现的 `agy` / `codex` / `kiro`）。原 `model`、`effort` 及 `backends.<id>.model` / `effort` 静态字段保持原样、向后兼容。
- **优先级与共存**：`resolveEffectiveBackendDefault` 按 `(live?.model?.trim() || undefined) ?? staticModel` 与 `(live?.effort?.trim() || undefined) ?? staticEffort` 解析生效默认值。新建会话与下次重连的旧会话在 `connect()` 读取最新值，在途轮不受影响，无需重启 DSH。对自动发现的 `agy`/`kiro` 及默认 v3 `kiro-cli`，覆盖通过会话 RPC（`session/set_model` / `session/set_config_option`）应用，不拼非法 CLI 旗标；Codex 经 `codexModel`/`codexEffort` 应用；其余 ACP `flag` 模式沿用 `--model`/`--effort`。清空或清除 `backendDefaults.<id>` 后回落到 profile 静态值（自动发现后端回落到后端自身默认）。
- **保存前校验**：`src/settings-rules.ts` 共享后端强度家族判定（按协议与命令短名识别：kiro/通用 ACP 五档含 `max`，agy 四档，Codex 自由文本）。前端 `ProfileSettings` 与宿主 `internal/config` 钩子共用 `validateBackendDefaultEffort`，非法值在弹窗和持久化之前拦下。
- **侧栏设置区**：`ProfileSettings` 为每个已配置或自动发现的后端展示一组直接编辑控件——模型文本框、思考强度下拉（Codex 为文本框）及「清除」按钮；自动发现后端标注「自动发现」，首次写回确认沿用 D45。`BackendStatus` 同步投影生效配置值、静态值与 `effortKind`。
- **已释放会话可改与重连覆盖（修订 D44）**：
  - `AcpSessionPool` 仅在内存中按后端缓存最近一次观察到的 `SessionChoices`（不落盘），并按 `chatId` 记录显式选择的重连覆盖（不进 `registry.json`，满足 D6；随 `remove` / `disposeAll` 清理）。
  - `pool.chatOptions(chatId)` 对已释放会话返回 `supported: true, canChange: true, reason: 'released'`，选项清单依次取自同后端其他活连接、后端内存缓存；均无则返回 `{ backend, supported: true, canChange: true, choicesUnknown: true, reason: 'released' }`（面板显示「清单未知，将使用缺省值」，不报错）。
  - `setChatModel` / `setChatEffort` 对已释放会话不启动进程、不改注册表，直接写入重连覆盖；下次 `openLoad`（或降级 `openNew`）先应用有效缺省配置，再依次叠加该会话的重连覆盖。
  - 面板单会话提示拆清状态：运行中「进行中，结束后可改。」、已释放可改「下次重连时生效。」、已释放无清单「清单未知，将使用缺省值。」、活跃空闲「仅此会话。显式修改会在后续重连时保留；不改则沿用缺省配置。」、Codex「此后端暂不支持会话级切换。」。`TeamSection` 对已释放角色卡同样挂载 `ChatSettings`。

## D49 详情页滚动容器拆分、层隔离与在途态快照稳定（2026-11-27，0.7.6，待真机确认）

### 动机与像素级证据

用户真机录屏反馈 ACP 详情页（`ChatDetail`）存在高频闪现：在有在途轮且向下滚动阅读已展开的长 Markdown 历史轮（含表格与 `bash` 代码块）时，正文区与下方历史卡片以约 **7.8 次/秒（3.334 秒内 26 次，6–10 Hz）** 整块闪白再闪回，期间无任何用户交互、无布局跳动、无卡片重排或加载态闪烁。逐帧分析给出两条指向浏览器合成器 GPU 瓦片（Raster Tile）失效的像素级证据：

1. **跨秒固定像素行的水平裁切**：在 `1.467s`、`2.434s`、`2.500s` 三帧中，正文首行字符均被同一水平像素行拦腰切开（上半截锐利黑色、下半截及下方全白）——React 卸载重挂或 CSS `opacity` 无法横向切半单行文字，只有 Chromium 滚动内容层（ScrollingContentsLayer）瓦片网格在下方瓦片丢弃时才会产生此特征。
2. **不闪区域精确对应独立合成层**：sticky `<header>`、`CodeBlock` 的 sticky `.bannerWrap`（`bash` + 工具图标）与 `.tableScroll`（`overflow-x: auto`）全程保持锐利，而共享同一滚动内容层的 `#7` 段落/列表/`<pre>`/`收起`、`#6`、`#5` 与 `更早的记录` 同步闪白。

同时录屏还核实了两处布局穿帮：`styles.root` 的 `padding: 16` 叠加 `header` 的 `position: sticky; top: 0` 导致头部上方 16px 缝隙透出滚上去的表格残影，且 `<header>` 的 `zIndex: 1` 低于 `CodeBlock` `.bannerWrap` 的 `z-index: 6`。

### 决策与取舍

纯渲染层修复（不触碰 `run.ts` / `pool.ts` / `panel.ts` / `live-buffer.ts`、不新增生产依赖）：

- **拆分固定头部与独立隔离滚动容器（修订 D30 / D47）**：对齐官方 `TextPreview.module.css`，`ChatDetail` 外层 `<section>` 改为 `overflow: hidden` 的非滚动 flex 列；`<header>` 改为 `flex: none` 的普通固定块（不再 `position: sticky`），彻底消除顶部 16px 漏字与 `zIndex` 倒挂；正文区移入独立 `<div data-detail-scroll>`（`flex: 1; minHeight: 0; overflowY: auto; isolation: isolate`），`<MarkdownCompactStyle />` 留在非滚动外层。
- **在途工作区绘制隔离与离屏停动画**：`<RunningWorkspace>` 根 `<section data-live-section>` 增加 `contain: 'layout paint'`；以正文滚动容器为 `root` 挂载 `IntersectionObserver`，滚出视口或页签隐藏（`tab.visible === false`）时标记 `data-detail-offscreen`，一方面经全局规则 `animation-play-state: paused !important` 暂停内部 `StateDot`（60fps `stroke-dasharray` 主线程重绘），另一方面向 `TextShimmer` 传入 `active={false}` 直接卸载其 `mask-image` + `steps(48)` 遮罩层，同时暂停 `LiveViewport` 在离屏期间的 `scrollTop` 写入（回到视口立即恢复并回底）；页签隐藏时 `<header>` 同步标记 `data-detail-offscreen` 暂停头部 `StateDot`。
- **取消详情页代码块 `.bannerWrap` 的二级 sticky**：在 `.acp-detail-md` 中采用官方 `MarkdownText.module.css` compact 模式的同款规则 `.acp-detail-md .md-code-block > :has(> [data-code-block-banner]) { position: static; z-index: auto; }`。理由：① 彻底消除滚动容器内剩余的二级 `position: sticky` 合成层分裂（视频中唯一浮在空白瓦片之上的即 `.bannerWrap`）；② 详情页代码块位于圆角 `PanelCard` 内（非全宽 `--dsw-alias-bg-base`），吸顶横幅底色与卡片不协调且在 160px 限高指令框内观感差；③ 保留语言标签、自动换行与复制按钮全部功能，零功能损失。
- **消除在途态 5 秒无意义全量重渲染**：`detail-source.ts`、`chats-source.ts`、`workflows-source.ts` 此前在有在途轮/工作流时跳过快照相等检查、每 5 秒强制发新快照（早于 `LiveElapsed` 本地 1 秒时钟的历史残留），反而导致每 5 秒整页重渲染并重置 `LiveElapsed` 定时器。改为在途态内容未变时**保持快轮询间隔（不退避至 30s），但复用原快照引用、不触发重渲染**。

### 边界与验收说明（待真机确认）

本方案基于录屏像素级证据与 Chromium 合成器机制推断根因；jsdom 单元测试可严格锁定 DOM 分层结构、`isolation`/`contain` 样式、代码块静态化 CSS、离屏 `IntersectionObserver` 暂停逻辑与数据源快照引用稳定性，但 **jsdom 无法复现或断言真实 Electron/Chromium macOS Metal/Skia GPU 瓦片重绘**。最终消除约 8Hz 闪白的效果**待真机录屏对比确认**。

## D50 后端额度耗尽的宿主侧识别与独立标注（2026-11-27，0.7.7）

### 动机

此前所有失败轮在面板上一律标为红色 `stopError`（「出错」/「failed」），把后端额度耗尽与代码/协议故障混为一谈。两者处置截然不同：故障需要查诊断与日志，额度耗尽只能等重置或切换后端。

### 决策与细则

- **宿主侧分类、原文绝不回显（延续 D31）**：新建纯函数模块 `src/failure-class.ts`（`classifyFailure`），只检查错误对象的 `codexErrorInfo` / `message` / `data` / `details`，输出固定枚举 `FailureKind = 'quota' | undefined`。后端原始错误文本可能夹带用户配置、账号或租户信息，**永不原样写入轮日志、面板或工具错误**；`diagnostic` 保持既有固定安全事实句。
- **识别表（宁可漏认不可误认）**：
  1. **Codex（已实发验证）**：`codexErrorInfo === 'usageLimitExceeded'`（支持字符串及单键对象变体）。`connection-codex.ts` 在 `turn/completed` 失败结算时将带 `codexErrorInfo` 的错误传给 `onError` 并分类。
  2. **通用 JSON-RPC / HTTP（推断性正则，待真实样本校准）**：`message` / `data` / `details` 中的字符串值命中 `/usage limit|rate limit exceeded|quota exceeded|insufficient_quota|overage.*limit|exceeded your usage/i` → `'quota'`（只查字符串值，不匹配对象键名）。
  3. **其余一切错误（含普通 `-32603 internal error`、`session not found`、`ENOENT`、以及未知格式的 agy / kiro 报错）** → `undefined`，照旧按通用「出错」展示。
- **轮日志与注册表边界（延续 D6 / D18）**：`TurnRecord` 新增可选字段 `failureKind?: 'quota'`，轮结算时由连接层传递、池写入轮日志；旧记录无此字段，读出即为 `undefined`；`TurnSummary` / `LatestTurnSummary` / `TurnItem` 透传该可选字段。**注册表结构与字节零改动**；`attentionOf()` 对 `failureKind === 'quota'` 派生 `warning`（橙）而非 `error`（红）；`src/run.ts` 按 D11 不动。
- **模型工具指引**：`acp_chat_send`（同步抛错与后台任务失败详情）遇到 `failureKind === 'quota'` 时，在既有安全错误句前追加固定指引 `backend quota exhausted; wait for the reset or switch backend`，引导调度模型换后端而非盲目重试；同样不回显原文。
- **面板展示（延续 D30 / D47）**：
  - 详情页 `TurnRow`：`stopTag()` 对 `quota` 渲染新键 `stopQuota`（「额度耗尽」/「quota used up」），`tone="warning"`（橙色，非故障红）；`turnRail()` 走橙色竖条（`--dsw-alias-state-warn-primary`）；折叠的「更早记录」将其计入「需留意」（warning）而非「出错」（error）。
  - 团队派工视图 `TeamSection`：`teamCardState()` 仍将 `quota` 归入 `error` 紧急度分组（排在 `running` 之后、`cancelled` 之前），但视觉上用橙色竖条、橙色状态点与橙色「额度耗尽」Tag。

### 诚实边界

- **Codex 已实发验证**（`codexErrorInfo === 'usageLimitExceeded'`）；**agy / kiro 既无查额度接口（D28），目前也无真实额度耗尽报错样本**，暂靠上述通用正则兜底，**待真实样本校准**。未编造任何 agy / kiro 专属错误格式写入识别表。

### 修订（2026-11-30，0.7.11：新增 `upstream-unavailable` 上游暂不可用分类）

- **背景与实发样本**：`lingee-cli` 上游瞬时不可用（2026-11-26 `model-config -> 503` 与 2026-11-30 `user/points -> connection reset by peer`，`localharness.log:9656-9657,13531-13532`）使 `OpenTurn` 在轮次开始前返回 HTTP 503，经 `acp/agent.go:431-438` → `acpproto/jsonrpc.go:836` 映射为不带结构化 `data` 的 JSON-RPC `-32603`，`message` 以 `start turn:` 开头。0.7.10 起已归类为 `category: protocol; code: -32603`，但无 `failureKind` 导致调度模型只看到笼统失败。
- **扩展枚举与严格识别表（宁可漏认不可误认）**：`FailureKind` 扩展为 `'quota' | 'upstream-unavailable'`，`FailureErrorLike` 新增 `code?: unknown`（直读 `@agentclientprotocol/sdk` `RequestError.code`）。规则顺序先判 `quota` 再判 `upstream-unavailable`：
  1. **实发验证路径（`lingee-cli` 两份真实样本）**：JSON-RPC `code === -32603` **且** `message` 去前导空白后以 `start turn:` 开头 → `'upstream-unavailable'`；
  2. **结构化 `data` 对齐预留（预留，当前 `lingee-cli 0.1.7` 不发此字段、不会被触发）**：`data` 为普通对象且 `data.httpStatus === 503 || data.retryable === true` → `'upstream-unavailable'`，用于与 `lingee-cli` 侧后续按建议补齐结构化 `data` 后无缝对接；
  3. **禁止泛化自由文本正则**：不用 `/503|service unavailable/` 匹配自由文本，无实发样本证明其他后端写法，避免误判；普通 `-32603` 或非 `-32603` 的 `start turn:` 一律返回 `undefined`。
- **不做自动重试的理由**：D6 规定 `error` 轮作废连接；且当前 `-32603` 不带结构化 `data`，宿主层无法绝对区分「上游瞬时忙」与「真内部错误」，盲目自动重试会把真错误重跑并掩盖故障。因此沿用 D50 同构机制——仅给调度模型一句固定可行动指引（`UPSTREAM_TOOL_GUIDANCE = "the backend's upstream was unavailable before the turn started; nothing ran — safe to send again, or switch backend"`），由模型决定重发或换后端，仍严守 D31 绝不回显原始报错文本。模型侧形成三类明确处置：`quota` → 等重置/换后端；`upstream-unavailable` → 再发一次（或换后端）；其他 `error` → 查诊断。
- **面板与轮日志**：`TurnRecord.failureKind` 透传 `'upstream-unavailable'`（注册表字节零改动，`src/run.ts` 零改动）；`attentionOf()`、详情页 `turnRail`/`stopTag` 与 `TeamSection` 均归入橙色告警（非红故障），新增中英键 `stopUpstream`（「上游暂不可用」/「upstream unavailable」），折叠历史计入「需留意」而非「出错」。

## D51 agy 中途插话（`prompt-handoff`）与列表 steer 能力标注（2026-11-27，0.7.9）

### 动机与真机证据

Antigravity 1.5.0 起支持在 `agy acp` 会话在途轮期间通过并发发送第二个 `session/prompt` 实现中途插话。四组真机探针（`agy acp 1.5.18`，详情见 D19 2026-11-27 修订）证实了三个关键协议行为：
1. P2 到达时，P1 会在同毫秒以 `{ stopReason: "end_turn" }` 提前返回，将整轮完成权与后续 `session/cancel` 归属移交给 P2；
2. agy 不打断当前正在执行的单步，在下一个工具或消息边界吸收插话并改向（5 步 `sleep` 工具链在完成 `COUNT_1` 后即刻停下并输出「收到插话，当前数到 1」）；
3. ACP v1 的 `session/update` 通知不携带 prompt id，整轮流式文本沿同一通知流连续到达。

### 决策与细则

- **按后端策略分流（`steerMode`）**：`AcpSessionSpec` 与 `AcpConnection` 新增只读字段 `steerMode?: 'ext' | 'prompt-handoff' | 'unsupported'`（`AcpSteerMode`）：
  - 默认（缺省或 `'ext'`）：保持既有 `_session/steer`（`-32601` 映射 `AcpSteerUnsupportedError`）；
  - `'unsupported'`：不发任何 RPC，直接抛 `AcpSteerUnsupportedError`；
  - `'prompt-handoff'`：`steer(message)` 在同一 `sessionId` 上并发发 `session/prompt`，不阻塞等待整轮，确认未被立即拒绝后立即返回 `{ queued: true }`。
- **连接层代次接力（`src/connection.ts`）**：
  - `prompt()` 维护 `generation`（初值 0，每次成功接力递增）、`activeRequest` 与串行化的 `steerChain`。
  - `steer()` 在发出 P2 后进入短暂受理窗口（等待 P1 让出、P2 报错、取消或 150ms 窗口），若 P2 在窗口内返回 JSON-RPC 错误则保留原代次并把错误抛给 `steer()` 调用方，不破坏在途轮；否则递增 `generation` 并切换 `activeRequest = P2`。
  - `prompt()` 等待循环忽略所有 `outcome.gen !== turn.generation` 的旧代次回复（不关 `acceptingUpdates`、不结算），直到最新代次返回、收到取消或进程异常才一次性结算整轮，返回累计的 `turnText` 与 `stopReason`。
  - 五个边界全部覆盖：(i) 轮已自然结束时拒接且不发并发 prompt；(ii) P2 立即 JSON-RPC 报错只回给 `steer()`、不破坏在途轮；(iii) 插话后 `session/cancel` 由最新代次承载、本地立即 `aborted` 并作废连接；(iv) 连续多次插话链式递增代次；(v) 接力中途子进程死亡走既有销毁与诊断梯子，不挂起。
- **版本门禁（复用启动检测，零新增探针）**：`src/backend-compatibility.ts` 定义 `AGY_STEER_MIN_VERSION = '1.5.0'` 与 `agySupportsSteer(version)`；`BackendReadinessService` 新增只读 `version(backend)`；`src/index.ts` 对识别为 `agy` 的后端延迟按启动检测版本决定策略——`>= 1.5.0` 用 `'prompt-handoff'`、`< 1.5.0` 用 `'unsupported'`、版本未知时不盲猜并发 `session/prompt`（回退默认并报告 `unknown`）。
- **池层边界与列表能力三态（`src/pool.ts` / `src/tools.ts`）**：
  - D6 单飞、D18 按轮日志（含插话整轮仅 1 条 `turn`）、注册表字段与字节均零改动；D46 `liveBuffer` 在接力期间连续接收并推送流式文本。
  - `PooledChatInfo` 新增内存投影字段 `steer: 'supported' | 'unsupported' | 'unknown'`：Codex 连接与 `prompt-handoff` 报告 `supported`，`'unsupported'` 报告 `unsupported`，其余 ACP 后端（含未确认版本的 agy 或未经探测的 `_session/steer` 后端）报告 `unknown`。池在内存中按后端缓存最近一次活连接/已解析的 steer 策略，使已释放会话无需唤醒进程即可读回；缓存不落 `registry.json`。
  - `acp_chat_list` 每行末尾增加 `| steer <状态>`，`acp_team_list` 已供给角色增加 `· steer <状态>`；`acp_chat_steer` 描述指引模型查阅列表的 `steer` 字段，不提协议方法名与引擎/后端名。

## D52 ACP 通知入口防护、`prompt()` 错误分类细分与解释器包装后端版本探测（2026-11-30，0.7.10）

### 动机与实测归因

自定义 ACP 后端 `lingee-cli`（以 `node /.../lingee-cli.js acp` 启动）在 `acp_chat_send` 时报 `Subagent failure (provider: ACP; stage: prompt; category: transport)`。直接经本包 `openAcpConnection` + `@agentclientprotocol/sdk@1.4.0` 复现两轮（含原失败首测提示词）均成功完成，排除了「`lingee-cli` 通知不兼容 SDK 1.4.0」的假设；进一步核对 `localharness.log` 与 `lingee-cli` 源码确认，真实失败原因为 `localharness` 在 `prompt_async` 前置上游请求遇瞬时 TCP reset / HTTP 503，经 `acp/agent.go` 返回 JSON-RPC `-32603`，而被本包 `src/connection.ts` `prompt()` 误归类为 `category: transport`。

同轮排查同时暴露了本包侧三处真实缺口：
1. **入站 `session/update` 缺少协议前校验**：`@agentclientprotocol/sdk@1.4.0` 的 `acp.js:680`（`SessionUpdateRouter`）与 `jsonrpc.js:948` 直接调用 `zSessionNotification.parse(message.params)`。虽经源码核实 `jsonrpc.js:778-791` 的外层 `catch` 不会因此断链，但会直接把 `message.raw`（原始后端载荷，可能含敏感文本）打印到 `console.error` 且绕过 `onError`（违背 D31），且无法抵御未来版本更严格的处理器。
2. **`prompt()` 未细分 JSON-RPC 协议拒答与传输断开**：`openAcpConnection` 启动阶段已区分 `RequestError → category: protocol`，但 `prompt()` 在子进程仍存活（`outcome === undefined`）时把所有错误一律写成 `category: transport`，导致 `-32603` 这类明确的远端 JSON-RPC 拒答与管道断开无法区分。
3. **解释器包装型后端误探解释器版本**：`BackendReadinessService` 此前只执行 `[executable, '--version']` 且对 `kind === undefined` 的自定义后端跳过版本读取；对 `command: node, args: ['/.../lingee-cli.js', 'acp']` 若直接探测会误得 `v24.18.0`（Node 版本）而非 `lingee-cli 0.1.7`。

### 决策与细则

- **入站 `session/update` 兼容过滤（`src/connection.ts`）**：新增导出函数 `validateSessionUpdate(message)`，按 `@agentclientprotocol/sdk@1.4.0` 的 15 种 `zSessionUpdate` 变体与必填字段在 `normalizeAcpInbound` 进入 `ndJsonStream` 前校验（不深导 SDK 私有子路径，保持 `normalizeInboundMessage` 原行为不变）。遇到未知厂商 `sessionUpdate` 字面量或必填字段残缺的通知时直接丢弃，经 `spec.onError` 报告仅含安全类型名与缺失字段名的告警（如 `ignored incompatible ACP session/update: unknown sessionUpdate "vendor_custom_event"`），绝不回显原始载荷，也不让 SDK 把 `message.raw` 写到 `console.error`。
- **`prompt()` 错误分类细分（`src/connection.ts`）**：`AcpFailureCategory` 新增 `'schema'`，`failureDiagnostic` 新增可选 `jsonRpcCode`（渲染为 `code: <整数>`）与 `schemaIssues`（仅保留正则白名单路径段，至多 5 项，渲染为 `issues: <paths>`）。`prompt()` 在子进程未退出（`outcome === undefined`）时按序区分：
  - `error instanceof RequestError` → `category: protocol; code: <error.code>`（例如 `Subagent failure (provider: ACP; stage: prompt; category: protocol; code: -32603)`）；
  - `ZodError` → `category: schema; issues: <安全路径>`；
  - 其余传输/流关闭异常 → `category: transport`。
  严格遵守 D31：任何分支均不回显后端原始错误文本。启动阶段 `connectionError` 文案与 `src/run.ts`（D11）均不变。
- **解释器包装型后端版本探测（方案 A：零新配置字段启发式，`src/backend-readiness.ts` / `src/backend-compatibility.ts` / `src/index.ts`）**：
  - `BackendCandidate` 增加可选 `args`，`readinessCandidates` 透传 `spec.args`。
  - 新增并导出 `versionProbeArgv(executable, args)`：识别常见脚本解释器（`node`/`bun`/`deno`/`tsx`/`ts-node`/`python`/`python3*`/`ruby`/`bash`/`sh`/`zsh`），跳过解释器旗标及其参数，定位首个脚本路径参数并返回 `[executable, script, '--version']`；遇 `-e`/`--eval`/`-p`/`-c`/`-m` 或无脚本参数时返回 `undefined`、**绝不**退回 `[node, '--version']` 误报解释器版本。
  - `src/backend-compatibility.ts` 新增 `parseCustomBackendVersion(output)`（支持 `<单令牌名> [version] v?<semver>` 如 `lingee-cli 0.1.7`），既有 `parseBackendVersion` 保持原样不变。
  - `BackendReadinessService.probe()` 对 `kind === undefined` 的自定义后端增加 1.5s 有界尽力版本探测；读到版本则附在 `version` 字段上，读不到或超时仍维持 `compatibility: 'custom', readiness: 'unverified', reason: 'custom-unverified'`，不降级为错误。
  - **方案取舍（方案 A 启发式 vs 方案 B 显式 `versionCommand`）**：本次选方案 A（零新 Config 字段，覆盖 `node /path/to/cli.js acp` 这类全部常规包装且对用户零配置负担）；若未来遇到非标准包装（如多级 wrapper 或非 `--version` 子命令），可再增量追加可选 `versionArgs`/`versionCommand`，与方案 A 完全前向兼容。
- **边界**：`src/run.ts`（D11）与 `registry.json`（D6）均零改动。

## D54 远端会话清理:手动「删除(含远端会话)」(2026-12-01,0.8.0)

动机:D10 自 2026-11-04 起只能提示用户手动 `kiro-cli chat --delete-session`。kiro-cli 3.8.0 的握手声明 `sessionCapabilities: { list, close, delete, fork }`,插件可以自己做。

**产品决定:手动,且远端与本地绑定。** 不自动删(删除不可逆,自动会让「删除」的语义悄悄变重);不做「只删远端」——kiro 3.8.0 对已删会话 `session/load` 会悄悄新建空会话(D6 修订),只删远端会让下一次 send 接上空会话且不报错。所以做成一步:释放进程 → 用 `session/list(cwd)` 确认 id 仍在 → `session/delete` → 删本地(注册表、花名册、内存、轮日志、工作流日志)。**任一步失败则什么都不删**(释放失败:原样报错;远端失败:本地全留)。

**宿主**:`openAcpAdmin(spec, signal)`——只握手、不分配会话、`permission: 'reject'`,暴露 `listSessions(cwd)` / `deleteSession(id)`,总时限 5 s,不进池不进注册表。所有连接(new/load/probe)握手中记录 `remoteDelete: 'supported'`(声明了 `session/delete` 才有);`PooledChatInfo.remoteDelete` 是内存投影(活连接的话,否则按后端记住最后一次),不落盘(D6)。`pool.remove(chatId, { remote? })` 返回 `{ remote: 'deleted' | 'already-gone' }`;`panel.purge(chatId, sessionId, remote?)` 第三个参数可选,旧客户端行为不变。**不给模型工具加这个参数**——不可逆的用户操作只留给人(D44 A 档 owner 校验)。

**错误**:远端删除的任何失败都包成固定结构化一行(`stage: remote-delete; category: …; the local record is kept`),agent 原文只进 `onError`(D31)。Codex 后端在入口显式拒绝(它不走 ACP;`thread/delete` 随 D53 另接)。

**面板**:三个 `⋯` 菜单(列表卡 / 已释放卡 / 团队卡 / 详情页)在 `remoteDelete === 'supported'` 时多一项危险项「删除(含远端会话)」;确认框用官方 `Modal(tone="warning")`,标题与正文点名后端;结果提示区分「已删除,远端会话一并删除」与「已删除本地记录;远端会话本来已不存在」,失败走 `alert`。

**测试**:`tests/pool.spec.ts` 7 例(顺序、远端失败本地全留、能力拒绝、already-gone、在途轮协作取消、投影、无能力不投影),`tests/panel.spec.ts`、`tests/client.spec.tsx` 4 例。变异对照三组成立:去掉错误包装 → 原文泄漏用例红;顺序颠倒 → 远端失败本地保留用例红;去掉能力检查 → 拒绝用例红。mock 的 `MOCK_DELETE_FAIL` 用 `RequestError` 抛——marker 必须能穿过 SDK 到达宿主,否则「不回显」是摆设。真机:kiro-cli 3.8.0,admin 能力 `{list:true,delete:true}`,列出 46 个、删 1 个、再列确认消失。

## D55 列表卡、团队卡与工作流区块离屏/页签隐藏时停动画(2026-12-02,0.8.1)

**现象(实测,修复前)**:DSH 窗口可见时 `renderer` + `gpu-process` + `WindowServer` 三进程合计持续约 100%(单核%),窗口被完全遮住时降到约 2%;与构建无关。当时侧栏有 4 张运行中团队卡、1 张活跃会话卡和工作流成员点,约 6 个官方 `StateDot` 的 `ongoing` loader 同时在转。

**根因**:官方 `StateDot` 的 `ongoing` 态是 CSS 动画的 SVG loader(`stroke-dasharray` 呼吸 + 旋转,`StateDot.module.css:44,61`),没有暂停参数。D49 只给详情页接了离屏停摆;列表卡(`ChatCard`)、已释放区的卡、团队卡(`TeamRoleCard`)和工作流区块一直没接。另一个缺口:暂停规则 `[data-detail-offscreen] … { animation-play-state: paused !important }` 写在 `MARKDOWN_COMPACT_CSS` 里,只有渲染了 `<MarkdownCompactStyle />` 的视图才把它放进文档——此前只有 `ChatDetail` 渲染,所以只在侧栏挂属性、没开详情页时属性不起作用。

**决策**:
- `panel-chrome.tsx` 新增 `useInView<T>()`:回调 ref + `IntersectionObserver`,**不传 root**,由所有滚动祖先(面板正文 `overflowY: auto`)裁剪,一个 hook 通用于自由列表、已释放区和团队区;无 `IntersectionObserver`(jsdom)时恒为 `true`;卸载时 `disconnect()`。用回调 ref 而不是 `useRef`,是因为工作流区块在没有运行记录时整块返回 `null`,`useRef` + 空依赖的 effect 挂不上后来才出现的元素。hook 放在 `panel-chrome.tsx` 而不是 `ChatsPanel.tsx`:`ChatsPanel` 已导入 `TeamSection`,反向导入会成环;它和暂停规则同处一个文件。
- `ChatCard` 新增必填 `animationsOn`(页签可见性),`TeamSectionProps` 新增可选 `animationsOn`(缺省 `true`)传给 `TeamRoleCard`,`WorkflowsSection` 新增 `animationsOn` 并对整块 `<section data-workflows>` 用一个观察器(成员点渲染在卡片外,随区块一起停)。`ChatsPanelView` 取 `tab.visible !== false` 传给三者。三处在 `!(animationsOn && inView)` 时挂 `data-detail-offscreen=""`,沿用 D49 的属性名,不改名。
- `ChatsPanelView` 根部渲染一次 `<MarkdownCompactStyle />`,复用同一段 CSS,不写新 CSS;与详情页同时在场时文档里有两段相同规则,无副作用。
- 不卸载组件(卸载会让列表高度跳动),不动 `LiveElapsed`,不动官方组件,不新增轮询。后端状态区检测中的 `ongoing` 头部点与 `DisclosureRow running` 只在启动或手动重查的几秒内出现,本次不处理。

**边界**:这次只在**看不见**的时候停。运行中的卡片在视口内、页签可见时 loader 照常转——如果 6 个 loader 都在屏幕上,负载不会因本次改动下降。修复后的实际负载待真机复测(Activity Monitor 同口径三进程合计),jsdom 测不到渲染开销。

**测试**:`tests/client.spec.tsx` +5:① 页签隐藏时运行中卡、已释放卡、工作流区块带属性;② 页签可见或未报告可见性时都不带;③ 团队卡隐藏时带、恢复后清除;④ 注入记录式 `IntersectionObserver`,断言每个元素各自一个观察器、不传 root、只有被报告滚出的元素带属性、卸载全部 `disconnect`;⑤ 面板自己注入暂停规则。变异对照:去掉 `ChatCard` 的 `animationsOn` → ① 红;去掉 `ChatCard` 的 `inView` → ④ 红。

**2026-12-02 补记(D56 探针)**:`animation-play-state: paused` 只能停住**挂载时还没被暂停**的 loader。官方 `StateDot` 的 `syncSpinner` 在挂载和每次 `animationstart` 时把动画 `startTime` 设为 0;如果此时祖先已带 `data-detail-offscreen`,这一步把动画从 paused 切到 running,按 CSS Animations 2 §2,此后 `animation-play-state` 对这个动画不再生效。真实时间 headless Chrome 158 实测:先挂载、等 `animationstart` 后再标属性 → 停住;先标属性再挂载(或同一任务里标) → 一直转。所以本条对「卡片已离屏/页签已隐藏时才开始运行的会话」无效。列表区的 loader 已由 D56 改为 `animation: none`,这个缺口在列表区不再有影响;详情页(D49)仍沿用 play-state 规则,见 D56「遗留」。

## D56 列表区运行中状态点静止,转动的 loader 只留详情页(2026-12-02,0.8.2,待真机复测)

**产品决定(用户裁定)**:列表卡、已释放区的卡、团队角色卡、工作流区块(运行中的行与成员点)——运行中**看得见时也不转**;详情页的 `RunningWorkspace` 与顶栏保留转动的 loader,那是用户盯着流式输出的地方。D55 管「看不见时停」,D56 管「看得见时也不转」,两者叠加。`LiveElapsed` 不动,它是列表里唯一还在动的「在跑」信号,每秒只重绘一个 `<span>`;卡片左侧的蓝色 `running` 竖条也照旧。

**候选与取舍**:
1. 借官方 `warning`(琥珀):DSH 里琥珀表示「需要用户注意」,运行中借用会和额度耗尽、取消等告警混淆。不选。
2. 借 `done`(绿):违反「绿 = 完成」。不选。
3. 任务书推荐:仍渲染 `StateDot state="ongoing"`,外层永远挂 `data-detail-offscreen`,复用 D55 的 `animation-play-state: paused`。**探针证伪,不选**:官方 `syncSpinner` 挂载时设 `startTime = 0`,loader 一出生就在已暂停的祖先下,这一步把动画从 paused 切到 running,按 CSS Animations 2 §2(「设置 `startTime` 使播放状态进出 paused 后,`animation-play-state` 的后续变化不再播放或暂停该动画」)此后 CSS 暂停对它无效。真实时间 headless Chrome 158 经 CDP 测:该方案 400 ms 内 `transform` 从 `matrix(-0.894, …)` 变到 `matrix(0.702, …)`,`playState` 为 `running,running`——一直在转。jsdom 没有 Web Animations,单测会全绿,是摆设。
4. **选用**:外层 `<span>` 挂 `data-dot-still=""`,CSS 加一条 `[data-dot-still] * { animation: none !important; }`(与 D55 规则同在 `MARKDOWN_COMPACT_CSS`,列表面板与详情页都注入)。`animation: none` 根本不生成动画对象,`syncSpinner` 没有可设的 `startTime`;同一探针:`getAnimations()` 为 0 个,400 ms 前后 `transform: none`、`stroke-dasharray: 12px, 150px` 不变。形状、颜色仍是官方 loader(圆环 + 短弧,`--dsw-alias-label-tertiary`),停在官方 CSS 的基础帧;官方自己在 `prefers-reduced-motion: reduce` 下也是用 `animation: none` 让 loader 静止。零新颜色语义;代价是新增一条**静态** CSS 规则(不是新动画),偏离了方案 ③「零新 CSS」的说法。
5. 自画一个静态圆环 SVG:复刻官方图形,官方改样式时会漂移,代码更多。不选。

**实现**:`ChatStateDot` 新增 `still?: boolean`,为 true 时外层挂 `data-dot-still`(所有状态都挂;只有 `ongoing` 有动画,其余态不受影响)。传 `still` 的调用处:`ChatCard`、工作流运行行、工作流成员点两处。`TeamRoleCard` 的点不走 `ChatStateDot`,在它自己的外层 `<span data-dot>` 上直接挂。`ChatDetail.tsx` 的两处 `ChatStateDot` 不传。

**边界**:jsdom 量不到渲染开销,也没有 Web Animations,单测只能锁住属性、CSS 文本和「不得用 play-state」这一点;机制由 `/tmp/acp-ext-design/d56-probe/`(`node cdp.mjs`,结果 `result3.json`)在 Chrome 158 上验证,DSH 内置的 Electron 44.7.0(Chromium 152)未单独验证,但这是规范规定的行为。负载降幅待用户按 D55 同口径真机复测。

**遗留(待裁决)**:① 详情页(D49)和 D55 的 `[data-detail-offscreen]` 仍是 play-state 暂停,对「标记后才挂载的 loader」无效:例如页签隐藏时详情页开始新一轮,顶栏点和 `RunningWorkspace` 会在隐藏状态下一直转(若宿主隐藏页签用的是 `display: none`,动画本来就会被终止,则无影响,未核实)。② 后端状态区检测中的 `ongoing` 头部点与 `DisclosureRow running` 只在启动或手动重查的几秒内出现,本次不处理。

**测试**:`tests/client.spec.tsx` +5:① 页签可见、卡片在视口内时,列表卡、工作流运行行和成员点的运行中点都带 `data-dot-still`,且卡片 `<li>` 不带 `data-detail-offscreen`;② 团队卡同;③ 详情页 `RunningWorkspace` 与顶栏的点不带;④ 完成/出错/已释放的点映射不变;⑤ 注入的 CSS 含 `animation: none` 规则且 `[data-dot-still]` 规则里没有 `animation-play-state`。变异对照:去掉 `ChatStateDot` 的 `still` 分支 → ① 红;把规则换回方案 ③ 的 `animation-play-state: paused` → ⑤ 红。

## D57 工作区多团队配置与会话级团队切换(2026-12-02,0.9.0)

**动机与边界**:现状是「配置归工作区单文件 `.agents/acp-team.yml`,执行实例按 `ownerSessionId` 隔离」。单工作区积累多套任务向角色组合(如默认研发队 + 性能专项队)时,被迫塞进同一份文件导致侧栏待命卡膨胀、D32 播种上下文被无关队友污染。本决策保持**实例按会话隔离**(D6 单飞、D20 发现过滤、D44 owner 校验均不动),否决工作区共享实例,不做多人协作;工具 `acp_chat_send` / `close` / `steer` / `acp_workflow` 不加 `team` 参数,仅由用户在侧栏切换会话当前团队。

**核心裁定(设计稿见 `/tmp/acp-ext-design/D57-DESIGN.md`)**:
- **配置载体**:保留 `.agents/acp-team.yml` 作默认队(内部稳定 ID `default`),新增 `.agents/acp-teams/<name>.yml`(仅认 `.yml`,stem 沿用 `NAME_PATTERN`,禁保留字 `default` 与大小写冲突,`.yaml` 显式报错提示改名)。顶层允许可选单行 `name`(至多 32 字符)作展示名,内部 ID 仍绑定文件位置,改展示名不使花名册脱钩。
- **单锚点发现与故障隔离**:`findTeamWorkspace` 向上至多 3 层命中首个含 `.agents/acp-team.yml` 或 `.agents/acp-teams/` 的目录即停,不跨层混拼;`readWorkspaceTeams` 对每个文件独立走 `parseTeamConfig`,单个坏文件记入 `errors` 而不拖垮同工作区有效团队;`TeamConfigWarnDeduper` 按 `(path, error)` 去重 `onWarn`,避免轮询刷屏。
- **会话级当前团队(内存 + 重启推导)**:绑定存 `AcpSessionPool` 内存 `Map<ownerSessionId, teamId>`,不落盘 `registry.json`。`resolveActiveTeam` 按三级解析:① 内存显式选择(且仍有效);② 重启恢复——取本会话花名册有效绑定中对应 chat `lastActive` 最大者所属团队;③ 兜底——有合法 `default` 队则取 `default`,无默认文件且仅 1 个有效命名队则直接用它,**无默认文件且有 ≥2 个有效命名队时返回 `undefined`(不按字母序隐式挑第一个,侧栏强制显示切换器由用户选一次)**。
- **花名册加法兼容**:`RosterEntry` 新增可选 `team?: string`,唯一键由 `(owner, role)` 扩为 `(owner, team, role)`(2026-12-08 D90 进一步扩为 `(owner, team, role, instance)`,默认实例省略 `instance`);`registry.json` 保持 `version: 1`,默认队写盘省略 `team`,旧记录缺 `team` 归一化为 `default`。供给单飞锁 `roleKey` 纳入 `team`(D90 同步纳入 `instance`);`PooledChatInfo` 新增内存投影 `team?`(D90 同步新增 `instance?`);D32 `teamContext` 只拼当前队队友(默认无自定义名时首行逐字不变)。
- **工具层(`src/tools.ts`)**:`send` / `close` / `steer` / `acp_workflow` 不加 `team` 参数,但内部统一通过 `resolveActiveTeam(owner, workspace)` 解析 `teamId` 传给池(覆盖重启后无内存选择);`acp_team_list` 单团队输出逐字不变,多团队首行标 `active team: <id>`、末行列 `other teams in workspace` 及坏文件摘要;跨队误传角色/模板名透传池层报错并指明所属团队与侧栏切换提示。
- **面板与旧宿主兼容(`src/panel.ts` / `src/client/*`)**:新增 `acpResume/teamState(sessionId)` 与 `acpResume/setTeam(sessionId, teamId)`(均走 D44 `requireSessionId`),保留旧 `acpResume/teamRoles`;客户端对旧宿主 `teamState` 静默回退 `teamRoles`、`setTeam` 走 `HostReloadRequired` 提示重启。`TeamSection` 顶栏 `aside` 用官方 `Menu` + ghost `Button` 作切换器(**零过渡动画**,守 D55/D56):`<2` 有效团队隐藏(单团队零感知),无默认且 ≥2 队强制显示;菜单项标各队 `provisionedCount` / `runningCount`,他队在途在切换器旁静态提示,非当前队已派卡不混入下方自由会话、不加折叠行;`snapshot-equal` 纳入 `chat.team` 与 `teamState`。
- **附 D57a(0.8.3 owner 悬停)三点收口裁决**:① 团队卡悬停补齐队名(本版在 `TeamRoleCard` 悬停加入 `团队 <名>` 与 `owner <8位>`);② 中文保持 `owner {id}` 不强译;③ `docs/LESSONS.md` 补充「先看真实 ID / 产物路径长什么样」。

**测试与变异对照**:`team.spec.ts` 38、`team-view.spec.ts` 8、`panel.spec.ts` 34、`client.spec.tsx` 182、`tools.spec.ts` 61、`workflow.spec.ts` 20、`pool.spec.ts` 108。四组变异对照全部红/绿闭环:① 坏团队清空 `teams` → 坏/好共存用例红;② 去掉 `Roster.resolve` 的 `team` 过滤 → 跨队同名角色隔离红;③ 去掉 `TeamSection` 传给 `buildTeamSectionView` 的 `filterTeam` → 切换过滤用例红;④ `resolveActiveTeam` 不比较 `lastActive` 改取首条 → 重启推导用例红。

## D58 ACP 会话的编辑器级查看器:结构化事件流与渲染(2026-12-04,五步全部落地,1.0.0)

**目标**:右侧栏要从「消息 + 回答两段纯文本」升级成能看思考块、工具调用、diff、计划、用量的查看器。数据在第一层就被压扁了:`connection.ts` 只消费 `agent_message_chunk`,`live-buffer.ts` 的帧只有 `text`,`turn-log.ts` 的记录只有 `message` / `output`。五步实施:① 数据层(本条,0.9.1,无用户可见变化);② 思考 + 工具调用渲染;③ diff / 终端 / 文件 / 图片 / 占位;④ 计划 / 用量 / 压缩 / 会话标题,同时开握手能力;⑤ Codex `item/*` 映射到同一事件模型。调研见 `/tmp/acp-ext-design/D58-ACP-VIEWER.md`。

**已定裁决(用户,2026-12-04)**:1. 先做 ACP,Codex 第 5 步再接,所以事件模型协议无关;2. 思考块用 Zed 的 Auto(在途展开、出正文收起),数据层只需按事件顺序分开思考块与正文块;3. diff 内嵌官方 `DiffBlock`;4. 在途区保持 D46 默认折叠;5. 图片落盘只存元信息,不存 base64;6. `plan` / `compaction` 的握手能力第 4 步再开,本步 `clientCapabilities` 不动,事件模型预留 `plan`。

**事件模型(`src/turn-events.ts`,不出现任何协议名)**:
- `TurnEvent` 判别联合,`seq` 每轮从 1 递增(只给发出的事件编号):`text` / `thought` / `user_text`(三条消息流的文本);`content`(三条消息流里的非文本项,带 `source: 'agent' | 'thought' | 'user'`);`tool_call`;`tool_update`(`patch`);`plan`;`usage`;`compaction`;`info`。`available_commands_update` / `current_mode_update` / `config_option_update` 不进事件流。
- 工具调用的字段名:`toolCallId`、`status`(四态,缺省 `pending`)、`title`、`toolKind`(ACP 的 `kind` 改名,因为 `kind` 已是判别字段)、`name`、`rawInput`、`rawOutput`、`content`、`locations`。`ToolContent`:`{ type: 'content', block }` / `{ type: 'diff', path, oldText: string | null, newText }`(与官方 `DiffHunk` 一一对应,`null` = 新文件)/ `{ type: 'terminal', terminalId, output? }`(`output` 与官方 `TerminalBlock` 的同名属性对应,ACP v1 不内联输出,留给 Codex)。内容项 `TurnContentBlock` 沿用 ACP 字段名(`mimeType`、`data`、`uri`、`blob`……),去掉 `annotations` / `_meta`。
- `plan` 事件携带 `TurnPlan`:`items`(`entries`,旧式 `plan` 无 `planId`)/ `markdown` / `file` / `removed`。`usage` 携带 `used` / `size` / `cost?`。`info` 携带 `title?` / `updatedAt?`。三者都按类型展开,没有用任务书写的 `raw`。
- **`tool_update.patch` 的三态**:模型层是「缺省 = 不变,`null` = 清空,有值 = 覆盖;`content` / `locations` 整体替换」。**ACP v1 的映射从不产生 `null`**:v1 的 Rust 参考 schema 字段是 `Option<T>`,JSON `null` 与缺省都反序列化为 `None`;Zed 的 v1 路径 `ToolCallPatch::legacy` 用 `legacy_tool_field(Option<T>)` 把两者都当作 `Undefined`,只有 v2(`MaybeUndefined`)才区分 `Null`;SDK 1.4.0 对 `name` 也写明「省略或 `null` 都表示不变」。调研 §C.2 的「null = 清空」是 v2 语义,本条按 v1 修正。
- `TurnTimeline` 把事件折叠成按序的块(`text` / `thought` / `content` / `tool` / `compaction`),`plan` 与 `usage` 只留最新值、放在块外(Zed 也把计划放在时间线外)。相邻同类文本就地拼接;`tool_update` 按 `toolCallId` 原位合并,未见过的 id 在到达位置新建;提示词回显 `user_text` 与会话级 `info` 不成块。内存上限:文本块 64K 字符、思考块 32K 字符(留尾部,不切半个代理对);工具块与内容块合计 64 个,超出丢最老的一个,其后对它的更新忽略;任何丢弃都报 `truncated`。
- **工具块时间戳与内容上限(2026-12-04 用户裁决 3、5,同在 0.9.1)**:`tool` 块带 `startedAt`(该调用首次到达:`tool_call`,或从未声明过的 id 的首个更新)与 `endedAt`(status 首次变为 `completed` / `failed`;之后再报终态保持首个时间,回到非终态则清除),epoch ms,取自时间线的时钟(测试可注入)。思考块不加。每个工具块的 `content` 入块时限 `TOOL_CONTENT_MAX` = 16K 字符(UTF-16 单位,与其他上限同单位):计入的是正文与文本资源的 `text`、diff 的 `oldText` / `newText`、终端 `output`;二进制载荷(内存里要整段渲染,落盘已换成 `*-ref`)与路径、URI、名称不计。超限时从最后一项往前分配预算,每个字符串留尾部,diff 的剩余预算在新旧文本间对半分,预算用完的项保留但字符串为空;块标 `truncated: true`,换成不超限的新 `content` 时清除。这修掉了「一个大早期工具块把最终答复挤出 128 KiB 记录」的问题(用户定性为 bug)。

**接线**:
- `src/connection.ts`:`prompt()` 新增第 5 个可选参数 `onEvent?: TurnEventSink`(函数或 `{ receiveEvent }`),在 `session/update` 处理器里经导出的 `acpTurnEvent(update, seq)` 映射后送出,早于同一文本块送达 `onText`。映射与投递都包在 try/catch 里,异常到不了 SDK(否则 SDK 会把原始消息打到 `console.error`,D52)。**没有放在任务书写的 `AcpRunSpec` 上**:`AcpRunSpec` 定义在 `run.ts`,加字段就得改 `run.ts`;事件按轮编号,和 `onText` 一样按轮传更自然。`AcpConnection.currentTurnText` 删除(唯一读者是旧的迟到查看者播种)。
- `src/connection-codex.ts`:Codex 的 agentMessage delta 先映射成 `text` 事件——在途视图现在只读时间线,不这样 Codex 的在途输出会退化成空。其余 Codex 映射仍归第 5 步。
- `src/pool.ts`:每轮开始建一个 `TurnTimeline`(`LiveChat.timeline`),`receiveEvent` 折叠事件,只有存在查看者时才 `buffer.touch()`;`receiveText` 只剩后台任务观察者。结算时把时间线快照写进轮日志,轮结束清空。
- `src/live-buffer.ts`:不再自持 64KB 字节环,而是引用池的时间线;`touch()` 只增修订号、按 150 ms 节流唤醒读者。快照帧 = `blocks` + 兼容字段 `text`(所有 text 块拼接,保留最后 64 KiB UTF-8,`truncated` 保持原义)+ 可选 `blocksTruncated` / `plan` / `usage`。帧类型里 `blocks` 标为可选:升级后尚未重启 DSH 时,新前端可能连着旧宿主(D44 先例),第 2 步的消费者必须能退回 `text`。
- `src/turn-log.ts`:`TurnRecord` 保留 `v: 1` 与全部旧字段,新增可选 `blocks`(`LoggedBlock`,与内存块同形,内容项里图片 / 音频 / 二进制资源换成 `image-ref` / `audio-ref` / `resource-ref`,只存 `mimeType`、解码后字节数 `size`、`uri`)、`blocksTruncated`、`plan`、`usage`。块按从前往后的顺序装入,序列化后整行超过 128 KiB 就停,其余丢弃并标 `blocksTruncated`。纯文本且拼接等于 `output` 的轮不存 `blocks`(信息全在 `output` 里,省一半体积);老记录同样没有 `blocks`,读者两种情况都退回 `output`。

**各纪律怎么守**:
- **D11**:`src/run.ts` 一个字节未动(`git hash-object` 与 HEAD 同为 `20b6644e…`)。one-shot 不经 `connection.ts`,所以 42 例官方协议面用例不受本条任何改动影响。
- **D46**:无查看者时仍不分配帧、不排计时器(`Buffer.allocUnsafe` / `setTimeout` / `LiveBuffer.prototype.touch` 计数为 0);流式帧只在内存;结算后由日志接替。时间线本身每轮都在,与原先连接层的 `turnText` 累加同级,是写日志所需。
- **D18**:只记结算轮;写失败只 `onWarn`;写前复查注册表;`purge` 连文件删;steer 不记;注册表结构不变。`acpResume/turns` 列表仍只返回摘要,`blocks` 只经 `acpResume/turn` 单条返回。

**边界(未做 / 已知)**:
- 「单条 ≤ 128 KiB」只约束 `blocks`:`message` / `output` 沿用原有按码点的上限,极端字符下它们本身就可能超过 128 KiB,这时不存任何块并标 `blocksTruncated`。`plan` / `usage` 不参与预算。
- 丢块仍是「从后往前」。16K 上限消除了单个大工具块挤掉其后所有块的情形,但**多个中等工具块合计超过 128 KiB 时最终正文块仍会被挤掉**(ASCII 约 7 个满额工具,中文约 2 个),`rawInput` / `rawOutput` 也不在 16K 之内;正文仍在 `output`。若要彻底保住,可让 `fitBlocks` 先预留末尾正文块,待裁决。
- 截断 diff 的新旧文本各留尾部后,两段起点未必对齐,渲染出的差异只代表文件末尾附近;块上有 `truncated` 供第 3 步提示。
- `rawInput` / `rawOutput` 原样保存;若其中嵌着 base64 图片(MCP 截图工具常见),只受 128 KiB 预算约束,不会被识别剥离。
- `user_text` 不成块:agy 的提示词回显因此不重复显示,但 agy 以 `prompt-handoff` 插话时的回显也不会出现在时间线里。
- 轮外的 `session_info_update` 仍被丢弃(事件只在轮内收);会话标题投影归第 4 步。
- 图片「尺寸」只记字节数,未解析像素宽高。

**测试与变异对照**:时间戳与 16K 上限补入后 `turn-events.spec.ts` 13、`turn-log.spec.ts` 24(新增时间戳落盘、大早期工具后最终答复仍在记录里),`live-buffer` 5、`pool` 109 断言随之带上时间字段;变异:去掉 `endedAt` 赋值 → 时间戳两例与池层用例红;去掉 16K 截断 → 上限用例与「最终答复仍在」用例红。以下为首次提交时的记录。新增 `tests/turn-events.spec.ts` 11 例(全部 15 种 update 的映射、v1 `null` 不清空、原位合并与整体替换、交错顺序、上限、快照隔离);`live-buffer.spec.ts` 3 → 5(原三例断言值不变,改用新构造方式;新增块与兼容文本、帧不被后续事件改写);`turn-log.spec.ts` 18 → 22;`connection.spec.ts` 64 → 67(事件顺序与每轮重编号、老调用方逐字不变且无 `console.error`、抛错的观察者被隔离);`pool.spec.ts` 108 → 109(思考 + 工具调用 + 工具更新 + 正文的在途快照按序,结算记录与末帧一致、图片变 `image-ref`;D46 零分配用例的 `append` 监视改为 `touch`)。另跑 `panel` / `workflow` / `connection-codex` / `steer` / `jobs` 各一次,全绿。三组变异:① `tool_update` 不按 id 合并、总是新建 → 两条原位合并用例与池层用例红;② 落盘不剥二进制 → `image-ref` 用例与池层用例红;③ `onEvent` 改为必传(缺省即抛错)→ 老调用方用例与 D52 四例红,池层用例保持绿(池总是传)。

### D58 Step 4:计划 / 用量 / 压缩摘要 + 能力握手 + 会话标题(2026-12-04,分支 `d58-step4`)

- **能力握手(`src/connection.ts`)**:
  - 核查 `@agentclientprotocol/sdk@1.4.0`(`dist/schema/types.gen.d.ts` 与 `zod.gen.js` 的 `ClientCapabilities` / `ClientSessionCapabilities` / `PlanCapabilities` / `CompactionCapabilities`)并在真机 `kiro-cli 3.8.2` 实测 `initialize` 确认字段名:`ACP_CLIENT_CAPABILITIES = { plan: {}, session: { compaction: {} } }`(`fs` 与 `terminal` 仍不声明)。`openAcpConnection` 与 `openAcpAdmin` 两处 `initialize` 统一发送该常量。
  - **关键实测事实**:SDK 1.4.0 的 `AgentCapabilities` / `SessionCapabilities`(v1 与 v2)及真机 `kiro-cli 3.8.2` 均**不包含** `agentCapabilities.plan` 或 `sessionCapabilities.compaction`(ACP 规范中这两类 `session/update` 由客户端能力门控,非 agent 能力)。`connection.ts` 仍防御性读取 `agentCapabilities.plan` 与 `sessionCapabilities.compaction` 挂到 `AcpConnection.agentCapabilities` / `AcpAdminConnection.agentCapabilities` 供显式声明的后端使用,但面板接线时**不得**以它们为 `true` 作唯一显示门槛,而应以轮快照/日志是否实际携带 `plan` / `compaction` 为准。
- **事件类型细化(`src/turn-events.ts`,不改任何判别名)**:
  - `PlanEntry.status` 改为可选(`PlanEntryStatus`);`TurnTimeline.applyPlan` 对 `items` / `markdown` / `file` 做整体替换并拷贝 `entries` 保证快照隔离,对 `removed` 按 `planId` 校验(不匹配的 `planId` 忽略,不误删当前计划)。
  - `TurnUsage` 保留 SDK 原始 `used` / `size` / `cost?` 并补齐可选 `included?` / `remaining?`(不做换算);`compaction` 事件补可选 `summary?: string`,使 `compaction_update.summary` 整体替换 `block.summary` 而 `compaction_summary_chunk` 继续追加,避免流式后重复拼接;`info` 补可选 `summary?: string`。
- **会话标题内存投影(`src/connection.ts` + `src/pool.ts`)**:
  - `connection.ts` 在 `!acceptingUpdates` 之前(与 `config_option_update` 同级)观察 `session_info_update`,按 SDK 1.4.0 注释处理三态(`string` 更新、`null` 显式清空、`undefined` 不变),暴露 `AcpConnection.sessionTitle?: string | null`,覆盖轮内与轮外(含 `session/load`)更新。
  - `pool.ts` 维护内存 `sessionTitles` 缓存,`listChats()` 中 `session_info_update` 标题优先于首轮 `entry.title`,释放后保留、收到 `null` 回落、新建/重置/purge 时清理;**不修改 `registry.json` 结构与字节**(D6)。
- **独立状态组件(`src/client/turn-status.tsx` + `src/client/locales.ts`,待合并后接入 `ChatDetail.tsx`)**:
  - `<PlanPanel>`:按 `priority`(`high` > `medium` > `low` > 未设)稳定排序,`status` 映射官方 `StateDot`(`done` / `ongoing` / `idle`)并全部包在 `data-dot-still` 内(D56 静态无动画);`removed` / 空清单返回 `null`,兼容 `markdown` 与 `file` 计划。
  - `<UsageBar>`:单行上下文窗口用量条(原始 `used / size`、剩余百分比、≥85% 警示态、可选 `cost` 提示),以显式上下文标签与静态进度条与 D28 后端额度文案视觉区分。
  - `<CompactionDivider>`:居中时间线分割条(「已压缩上下文」/ 进行中 / 失败),默认折叠,点击展开摘要或错误,零过渡动画(D55)。
  - `locales.ts` 新增 11 对 `turn*` 中英文案。
- **测试与变异对照**:`turn-events.spec.ts` 15、`connection.spec.ts` 69、`pool.spec.ts` 110、`turn-status.spec.tsx` 7(新增)。两组变异闭环:① 去掉 `ACP_CLIENT_CAPABILITIES.plan` → 握手用例红;② `applyPlan` 改为追加 `entries` → 整体替换用例红。
**Step 2(2026-12-04,渲染:思考块与工具调用,随 1.0.0)**:
- **装块给最终答复留位(`turn-log.ts`)**:Step 1 的「从后往前丢块」会让多个中等工具块把最终答复块挤出 `blocks`。现在先为本轮最后一个 `text` 块预留 `FINAL_TEXT_RESERVE_BYTES` = 8 KiB(它更小时按实际大小),其余块再从前往后装到放不下为止,最后放最终答复块:放得下整块放,放不下按剩余空间保留尾部并标 `truncated: true`(与时间线「丢最老字符」的语义一致),整条仍 ≤ 128 KiB,顺序不变。`output` 字段始终完整。只有当 `message` + `output` 本身就吃满预算时最终块才会进不去。
- **新组件 `src/client/turn-blocks.tsx`**:纯渲染,按块顺序出一条编辑器式时间线,不用聊天气泡。`text` 走既有 `DetailMarkdown`;`thought` 是官方 `DisclosureRow`(思考图标)+ 左侧 2px 细竖线缩进的次级文字正文;`tool` 是一行官方 `DisclosureRow`:按 `toolKind` 选官方工具行同款图标(read→Browse、search→Search、edit/delete/move→Edit、execute→Api、fetch→Globe、think→Think、其余→Sparkle),标题取 `title` ?? `name` ?? `toolCallId` 前 8 位,行尾是状态 `Tag`(等待/进行中/完成/失败 → neutral/info/success/danger)与 `formatSettledDuration(endedAt − startedAt)`;展开后依次是 `rawInput`(对象/数组用官方 `JsonTree`,其他用等宽文本)、`content` 各项、以及仅当 `content` 为空时的 `rawOutput`(Zed 的规则:原始输出只是没有结构化输出时的兜底)。`content` 截断时正文顶部标「已截断,仅保留末尾 16K」。非文字内容本步只出占位,Step 3 接官方组件。`compaction` 块本步不渲染(Step 4)。
- **Auto 规则**:在途(`live`)时,一个思考块在它之后还没有 `text` 块时展开;其后出现第一个 `text` 块即收起(其后出现工具块不收起)。读者点过之后以读者的选择为准,不再自动开合。历史轮(`live` 为假)一律从收起开始。正在流式写入的末尾思考块标题为「思考中…」并带官方标题微光,其余为「思考过程」;收起态标题后附一行预览。
- **折叠不挂载**:思考正文与工具正文渲染在 `DisclosureRow` 之外、由本组件自己按 `open &&` 条件挂载——收起时这些节点根本不在 DOM 里(不是 `display: none`),`JsonTree` / Markdown 都不实例化。这样「去掉条件、改成隐藏」的退化能被测试抓到(只依赖 `DisclosureRow` 自己的条件渲染时测不出来)。
- **动画**:唯一的动效是官方 `DisclosureRow` 的标题微光,只在在途区、`active`(页签可见且在视口内)时给末尾思考块和进行中/等待中的工具行开;历史轮与离屏时不开。没有新增定时器或轮询;列表区不受影响(D56 不倒退)。
- **数据流**:
  - 在途:`LiveViewport` 读帧的 `blocks` → `<TurnBlocks live={!settling} active>`;帧里没有 `blocks`(D58 之前的宿主)时走原纯文本路径。`blocksTruncated` 时在顶部提示「部分过程未保留」。兼容字段 `text` 保留一个版本(D44 新前端连旧宿主的先例)。
  - 历史:**`acpResume/turns` 不带块,只带 `blockCount`**(有块的记录才有);展开一轮时若 `blockCount > 0` 就经 `acpResume/turn(chatId, seq)` 取整条(含 `blocks`),拿到后以时间线替换纯文本回答,取回前沿用预览文本 + 「正在读取完整内容」。理由:`turns` 每 5 秒轮询、默认 50 条,每条块最多 128 KiB,全带会把一次轮询放大到数 MB;这与调研 §B.1.3「列表只给摘要与轻量统计,点开单轮才加载 `blocks`」一致,也与 Step 1 本条「`blocks` 只经 `turn` 单条返回」一致。`blockCount` 进 `snapshot-equal` 的比较。
  - 0.9.1 已发布的记录可能在留位修复前就丢了最终答复块:时间线里一个 `text` 块都没有时,在时间线之后补上 `output` 的 Markdown。
- **测试**:`turn-log.spec.ts` +2(多个 20 KB 工具块后最终答复仍是最后一块;过大的最终答复在拥挤时保留尾部且不少于预留);`panel.spec.ts` +1(`turns()` 带 `blockCount` 不带 `blocks`,`turn()` 带 `blocks`,纯文本轮无计数);`client.spec.tsx` +7(Auto 开合与读者覆盖、工具卡折叠行与展开 JsonTree、有 `content` 时不显示 `rawOutput`、折叠不挂载、历史按需取块与老记录纯文本、丢了答复块的记录补 `output`、新旧宿主帧)。变异:去掉留位 → 两条留位用例红;Auto 改为在途一律展开 → ① 红;工具正文改为始终挂载 + `display:none` → ⑥ 红。

**Step 3(2026-12-04,渲染:diff / 终端 / 图片 / 资源 / 占位,随 1.0.0)**:
- 每项内容走官方原语,不引第三方库、不自写 diff:`diff` → 每项一个 `DiffBlock`(`{ path, oldText, newText }` 原样传入,`maxLines = DEFAULT_DIFF_MAX_LINES`);工具块带 `truncated` 时在 diff 上方标「已截断,仅示意文件末尾」(16K 截断后新旧文本各留尾部,起点未必对齐)。`terminal` 有内联 `output` 时 → `TerminalBlock`(命令取 `rawInput.command`,字符串或 argv 数组,否则用标题;`running` 跟工具状态;`runStateDot={false}`,工具行已有状态,不再多一个转圈点;`maxLines = DEFAULT_TERMINAL_MAX_LINES`);ACP 只给 `terminalId` 时出占位「终端 <id>,输出未托管」——本包不声明 `terminal` 能力、也不托管终端(调研 B.1),给一个空的 `TerminalBlock` 会被读成「没有输出」。
- 图片:在途帧里的 `image` → 限高 160px 的缩略图按钮,点开官方 `ImageLightbox`(portal 到 body,不受侧栏裁剪);只认 `image/*` 类型与 base64 字符集,否则出「不支持预览」占位。历史记录里的 `image-ref` 只有元信息 → 「[图片,未保存] N KB」,不生成任何 `<img>`、不发请求。`resource` 文本 → `PathLabel` + `CodeBlock`(语言按路径后缀,JSON MIME 兜底);二进制 `resource`(在途)与 `resource-ref` → 占位;`resource_link` → `PathLabel`;`audio` / `audio-ref` → 「音频,不支持预览」;未知类型 → 「<type>,不支持预览」(类型名截到 32 字符,不渲染其内容)。
- 标签全部本地化(键前缀 `turn`,文案对齐官方对话区同名原语的中英文案);Step 2 的四个占位键随之删除。
- **测试**:`client.spec.tsx` +6(diff 逐项 `DiffBlock` 与行数上限、内联终端 `TerminalBlock` 与未托管占位、图片缩略图开关灯箱与非图片类型不显示、音频/未知类型占位与文本资源 `CodeBlock` 与 `PathLabel`、`*-ref` 只出「未保存」且无 `<img>` 无请求、截断 diff 的提示)。变异:diff 改成纯文本 `<pre>` → ① 与 ⑥ 红。

### D58 Step 5:Codex app-server 通知映射(2026-12-04)

`connection-codex.ts` 新增 `codexTurnEvent`,把 Codex 0.170.0 的通知映射到与 ACP 相同的 `TurnEvent`:`item/reasoning/*` → `thought`;`item/started`(commandExecution / fileChange / mcpToolCall / webSearch)→ `tool_call`(`toolKind` 分别 execute / edit / other / search);`item/commandExecution/outputDelta` → `tool_update`(terminal);`item/completed` → `tool_update`(终态 + `rawOutput`);`turn/plan/updated` → `plan`;`thread/tokenUsage/updated` → `usage`;`thread/compacted` → `compaction`;`turn/diff/updated` → `content`(`resource`,`mimeType: text/x-diff`,单轮去重)。未映射的通知静默跳过。

**真机探针纠了任务书两处**(`codex app-server generate-json-schema` + 真实触发一次文件修改):① `fileChange.changes[].diff` **不是**完整 unified diff——`kind.type === 'update'` 时是无文件头的纯 hunk,`'add'` 时是文件原文;`parseCodexDiff` 按 hunk 拆成 `{ path, oldText, newText }`(`add` 的 `oldText: null`),逐 hunk 一个 `DiffBlock`。② 常规 `apply_patch` 不触发 `item/fileChange/patchUpdated`,`changes[]` 直接在 `started` / `completed` 里。`tokenUsage` 取 `last.totalTokens`(当前上下文占用)映射 `used`,`modelContextWindow` 映射 `size`;不用 `total.totalTokens`(累计计费,长会话 >100%)。

### D58 合并与接线(2026-12-04,lead)

三线各在独立 worktree,合并顺序 Step 4 → Step 5 → Step 2+3,只有 `AGENTS.md` / `DECISIONS.md` 两处文档冲突(各追加一段),代码零冲突。合并时接的三处:
- **`turn-status` 进 `ChatDetail`**:`<PlanPanel>` 在时间线之前、`<UsageBar>` 在之后;在途时**只要 plan 或 usage 先到就渲染**(不等第一个块)。
- **渲染门按实际块,不按能力门**:真机 kiro-cli 3.8.2 握手 `agentCapabilities.plan = false`、`sessionCapabilities.compaction = undefined`——标准里 agent 不报这两个能力(ACP 由客户端单向声明)。`PlanPanel` / `UsageBar` / `CompactionDivider` 对空自动返回 null,所以按块渲染即可,若设能力门前置则真机永远不显示。
- **`text/x-diff` 资源走 `DiffBlock`**:`turn-blocks.tsx` 加 `parseUnifiedDiff`(按 `diff --git` 分文件,剥 `index` / `@@` / `+++` / `---` 头,context 行两侧都留),Codex 的整轮 diff 不再当代码块;`compaction` 块从 `return null` 改为 `<CompactionDivider>`。

真机验收:kiro-cli 3.8.2 一轮含三步工具任务,55 条事件折叠为 3 块(`tool failed 66ms` → `thought 121 字` → `text 84 字`),顺序与状态正确。

### D58 三审修订(2026-12-04,1.0.0 发版前)

发版前由 agy / kiro / codex 三方独立自省审查 + 一轮互通,17 条发现,全部修复或裁决:

**裁决变更**(互通后推翻了 lead 的初判):
- **Codex `turn/diff/updated` 不再映射**。lead 初判「固定 id 原位替换」,kiro 互通时引上游 PR(#21180 / #21518 / #27489)证明 `TurnDiffTracker` 只由 `apply_patch` 驱动,纯 shell 改文件不出现;codex 真机 `sed -i` 验证该轮 `turn/diff/updated` 计数为 0。它的内容是 fileChange 卡片已有 diff 的累积重复。
- **删 `parseUnifiedDiff`**(lead 合并时写的)。三方各抓到一种坏法(中文路径串块、hunk 内 `---`/`+++` 正文行被吞、多 hunk 拼成一段);kiro 指出官方 `CodeBlock lang="diff"` 自带逐行渲染且不吞行,unified diff 本来就还原不出完整新旧文本。`text/x-diff` / `text/x-patch` 资源一律走官方 CodeBlock。
- **`compaction_update.summary: null` = 清空**,不是 Step 1 的「v1 null = 没报告」。agy 引 SDK 原文(`types.gen.d.ts:3996`):只有 `tool_call_update` 是 v1 Option;`compaction_update` / `session_info_update` 是新协议类型,`null` 与 `[]` 清空、省略不变。
- **`rawInput`/`rawOutput` 限幅按字段截断**,不按序列化字符串截——kiro 指出后者会弄坏 `JsonTree` 和 `commandOf`。

**磁盘级修复**(kiro 探针抓到,其余两方漏):Codex 命令 `aggregatedOutput` 200K 原样复制进 `rawOutput` → 日志里命令卡整张消失、在途帧每 150ms 发 200K;MCP 截图 `content[].data` base64 经 `rawOutput = err ?? res` 落盘,违反裁决 5。

**算法修复**:`fitBlocks` 的 `break` 改 `continue`(一个超大块不再丢掉后面所有块);`fitTextTail` 改 `fitTextHead`(答复留头,与 `output` 一致,不劈断 Markdown 围栏);`PlanPanel` 保持后端顺序(priority 只是重要度,重排后「做到哪一步」读不出);`PlanPanel`/`UsageBar` 移出自动滚动的 `[data-live-output]`(D49 禁 sticky,框外是唯一办法)。

**D31 边界定案**:`compaction_update.error` 与 MCP `err.message` 是后端有意给界面看的说明文字,与 stdout 同级,**可显示**;入块截 1K,**永不流入 `diagnostic` / `failureKind`**(有端到端断言)。

**发版规则**:1.0.0 与 0.9.1 同日,违反 RELEASE-POLICY §4 的 24 小时间隔;**用户裁定「现在发」**,skill 事故记录注记。

### D58 去框化与官方原语对齐(2026-12-04,1.0.1)

1.0.0 落地后产品自省发现详情页沿用了纯文本时代的多层固定限高(`livePlan` 160px、消息 160px、`[data-live-output]` 360px、`diffResource` 360px、`raw` 240px),造成框里套框套滚。用户裁定六条去框化规则并追加思考块 Auto 规则修订,并入 1.0.1:

1. **单滚文档流**:详情页仅 `[data-detail-scroll]` 一层竖向滚动;撤除 `livePlan`、`[data-full="message"]`、`[data-live-output]`、`[data-running-full]`、`diffResource`、`raw` 的竖向 `maxHeight` 与 `overflowY: 'auto'`,保留水平滚动防长行撑宽。
2. **头尾行折叠替代定高滚动框**:`text/x-diff`/`text/x-patch` 资源与原始 `<pre>` 文本用 `headTailCap(total, 16, expanded)`(前 8 行 + 中间展开钮 + 后 8 行,展开后全量铺开不限高)。因 `tsdown.config.ts` 只外置 `@deepseek-ai/dsh-client-ui-primitives` 顶层入口且官方根导出不含 `headTailCap`,在 `turn-blocks.tsx` 内联同算法纯函数。
3. **打开运行中会话即展开**(见 D46 2026-12-04 修订):详情页打开运行中会话时自动绑定 `viewed` 展开实时流;列表页零订阅与切走断流不变。
4. **主滚动容器自动跟随 + 悬浮回底钮**:自动滚底由 `[data-live-output]` 迁至 `[data-detail-scroll]`,仍按 `active && !paused` 门控;「回到底部 ↓」`Pill` 移出滚动容器锚在 `bodyWrap` 右下角,同步修复三审 #3(不再遮挡 `UsageBar`)。
5. **官方原语对齐与中性截断文案**:用户消息改用 `UserMessageBubble`、`execute` 工具命令用 `CommandText`(因 `DisclosureRow.title` 为 `string`,置于 `collapsedContent` 并配 `keepContentWhenOpen` 保展开发生时不丢且标题不重复)、`resource`/`resource_link`/diff 路径旁配 `FileTypeIcon`;修复三审 #2(`turnToolTruncated` 改为中性文案「部分输入或输出已截断」)。不引入 `DetailDocument` / `ZoomControls` / `SegmentedTabs` / `AnimatedRows`。
6. **保持不动**:`TerminalBlock` 保留内部竖向滚动(核实官方 `TerminalBlock.module.css` 有 5 处竖向溢出规则,属合理例外);侧栏列表卡与历史轮折叠预览截断不变。
7. **思考块 Auto 规则修订**:由「正文到达才收(Zed Auto)」改为「下一块到达即收」——仅在 `live && index === blocks.length - 1`(在途且为时间线尾部)时自动展开;后续一旦到达工具、正文或新思考块,前一段即自动收起;手动点开/收起仍以用户为准,历史轮默认收起不变。


## D59 停止在途轮工具 `acp_chat_stop`(2026-12-04,随 1.0.1)

问题:模型没有「只停这一轮」的工具。后台 send 可以用 `job_kill`,其余情况(同步 send、别的会话或工作流发起的轮)只能 `close`;steer 的说明与「不支持插话」报错也一直把模型指向 `job_kill` / `close`。

事实核对(读代码,非推断):D6 的取消 = 本地结算 `aborted` + 尽力 `session/cancel` + 作废连接。`pool.send` 在轮以 `aborted` / `error` 结算后本就 `await this.close(chatId)`,进程随之退出、注册表保留。所以「停这一轮 + 释放进程」就是 D6 现状,本条**不**尝试保活进程:ACP 更新不带轮标识,取消后的迟到片段会混进同一连接的下一轮(D6 原理由)。

决策:
- **池 `stopTurn(chatId)`**:把 `release` 里内联的在途轮处理抽成私有 `cancelInFlight(chat)`(`session/cancel` + 至多 `disposeGraceMs` 等轮结算)。`stopTurn` 经 `close` 复用它,不先单独调一次再 `close`:agent 不理 cancel 时那样会把宽限等两遍才拆进程。有在途轮 → `close` → 返回 `{ stopped: true, stopReason: 'aborted' }`;无在途轮(从未发过、已结算、已释放、正在释放)→ `{ stopped: false }`,不抛错,也不碰空闲进程。注册表不动,下次 send 经 `session/load` 重连。未知 chat 仍抛错。
- **重连窗口**:send 已受理、还在 `session/load`(尚无 prompt)时,stop 同样生效,与 close 打断窗口同一路径(`abortWindow`):该 send 以 `was released before the prompt started` 拒绝,返回 `stopped: true`。理由:此时回 `stopped: false`,窗口结束后这一轮照样开跑,模型会以为没东西可停。
- **工具 `<prefix>stop`**:参数同 steer 去掉 `message`(`chatId`;`roles` 开启时可改用 `role`,二选一)。role 在本会话还没有 chat → 工具错误 `role <role> has no chat in this session, so it has no turn to stop`,与 steer 一致(2026-12-04 lead 裁定:原先回 `stopped: false`,但首次派工还在建会话时角色尚未入花名册,那一轮照常开跑,`false` 会误导)。`isConcurrencySafe` 为 false,与 close 一致(会释放进程)。说明文字定稿:"Stop a chat's running turn now. The agent may leave work half-done; the chat stays resumable (next send reconnects). For a running background job, job_kill does the same; either way the job ends killed. Idempotent: a chat with no turn in flight returns `stopped: false`."(2026-12-04 lead 裁定改「also settles the job」:stop 同样让 job 结算为 killed,旧句让模型以为 stop 不收 job。)
- **steer 指向 stop**:steer 说明的「立即停止」句与「不支持插话」报错都改为 `<prefix>stop`,不再出现 `job_kill` / `close`。jobs 版 send 说明里的 "Stop it with job_kill." 保留(对后台任务仍然成立)。
- **D17 联动**:无新路径。轮本地结算 `aborted`,`runTurnAsJob` 按 D17 已有映射把 job 结算为 `killed`,detail 与 job_kill 相同(`the agent stopped before finishing…`,但没有 kill 原因)。

后果:工具面从五个 chat 工具变为六个(`acp_backend_status` / `acp_team_list` / `acp_workflow` / `acp_backend_usage` 不变);一次性 provider、注册表结构、D6 单飞与降级语义不变。测试:`tests/stop.spec.ts` 7 例(在途停止三项事实、停止后重连带上下文、无在途 `stopped: false` 且不碰进程、role 参数、后台 job 为 `killed`、重连窗口、steer 说明指向);工具名清单类断言随之加 `stop`。

### D59 补充:思考块起止时间(2026-12-04,数据层)

问题:用户裁定思考块「下一个块到达即折叠」(前端那一半由 agy 在 1.0.1 做),折叠态必须显示这段思考用了多久;D58 只给工具块打了时间,思考块没有。

决策(只动数据层,渲染不动):
- `TurnBlock` 的 `thought` 加可选 `startedAt` / `endedAt`(epoch ms),与工具块同形,时间取 `TurnTimeline` 注入的时钟(生产为 `Date.now`,测试传固定时钟)。
- **开始**:新建思考块时(第一个思考片段)打 `startedAt`;后续片段合并进同一块,不改开始时间。
- **结束**:时间线**新建下一个块**时给最后一个未结束的思考块打 `endedAt`。会新建块的是文本、非用户 `content`(含思考流里的非文本项)、新工具调用(或未宣告过的工具的更新)、新压缩块;计划、用量、会话信息、用户回显、对已有工具调用的更新、空文本都不新建块,思考保持未结束。这样时长与界面「下一块到达即折叠」的时刻一致。
- **结算**:新增 `TurnTimeline.settle(at)`,把仍未结束的思考以 `at` 结束;`pool.send` 在取记录快照前用该轮的 `settledAt` 调用它,所以停在思考上的轮(含 aborted / error)记录里的 `endedAt` 等于记录的 `at`。已结束的思考不被改动,重复调用无效果。
- **落盘**:`turn-log` 的 `logBlock` 对思考块原样写出,两个字段随记录持久化;D59 之前写的记录读出来两字段为 `undefined`。在途帧里最后一个思考块只有 `startedAt`。

渲染(2026-12-04 收尾接线):`ThoughtView` 折叠态在一行预览之后显示 `formatSettledDuration(endedAt - startedAt)`(同工具卡的 `aside` / `duration` 样式,标 `data-thought-duration`);任一字段缺失(老记录、在途未结束)时不显示;展开后折叠行内容让位给正文,时长随之隐藏。1.0.1 的 `autoOpen = live && tail` 不变。

测试:`turn-events.spec` +4(起止时刻、thought → tool → thought 两段独立区间且不建块的事件不结束思考、结算补 `endedAt` 且只补一次、全部时间取自注入时钟且不调 `Date.now`),既有两例思考块精确断言补上时间;`turn-log.spec` +1(落盘与老记录 `undefined`);`pool.spec` +1(停在思考上的轮 `endedAt` = 记录 `at`),D58 结构化用例的思考块期望补时间;`live-buffer.spec` / `connection-codex.spec` 各一处精确断言补时间。

## D60 升级重启窗口期 Dispatcher 回落可感知与一键切回(2026-12-04,随 1.0.1)

问题:用户报告「升级到最新版后,原有 ACP Dispatch 模式的会话变成了标准模式」。

事实核对(读 DSH 源码与 rc.5 真机探针):
- **根因在 DSH 侧**:`packages/client/ui-workspace/src/client/navigation.ts:279-291` 的 `restoreBlank` 恢复空白会话时,先以记录的 `agentPreset` 调用 `createNamed`;当插件尚未注册完 `acp-dispatcher` 报 `agent-preset/not-found` 时,静默改调无 `agentPreset` 的 `createNamed(request)` 回落为宿主默认(`standard`)。随后宿主 `packages/api/session-controller/src/agent.ts:409-411`(`reuseSetup`)会追加一条 `agent-preset/selected { agentPreset: 'standard' }`,使会话投影直接显示为 `standard`,界面零提示。已开始对话的非空会话不走 `restoreBlank`,其记录不受影响,且 DSH `agentPresets.select` 对非空会话固定抛 `agent-preset/locked`。
- **插件侧注册窗口已最小(A 核查)**:`src/dispatcher-preset.ts` 的 `apply` 在 `yield await ctx.agentPresets.register(definition)` 前没有任何 `await` 或探测,延迟来自 DSH 侧 `agentPresets` 服务初始化与 bundle 层加载顺序,插件侧无额外缩窄空间。

决策:
- **数据来源走宿主 `src/preset-fallback.ts`(不靠客户端投影猜)**:因为 `reuseSetup` 回落后已经把 `projectionValues.agentPreset` 改成了 `standard`,单看客户端 `sessions.list` 无法区分「原本就是标准模式」和「从 Dispatcher 回落」。由宿主直接读存活 `Agent` 与 `agentPresets`,同时识别两类回落:① 投影仍为 `acp-dispatcher` 但实跑 preset 不是它;② 会话日志(`header.agentPreset` + `agent-preset/selected` 序列)紧邻前一步是 `acp-dispatcher`、最新一步切成了宿主默认 preset 且当前实跑非 `acp-dispatcher`。刻意切去其他非默认 preset(如 `cordis`)或实跑已是 `acp-dispatcher` 均不误报。
- **Remote 接口**:`src/panel.ts` 新增只读 `acpResume/presetStatus(sessionId)` 与恢复操作 `acpResume/restoreDispatcher(sessionId)`,后者直接复用 DSH 官方 `ctx.agentPresets.select(agent, 'acp-dispatcher')`,绝不自动切回、不改 DSH 回落逻辑。老宿主返回 `gateway/invocation-unavailable` 时客户端静默降级不重复探查。
- **展示位置选右侧栏 `ChatsPanel` 顶部警告卡**:不挂 DSH 主会话顶栏(顶栏只在非空会话显示,而可原位切回的恰是空白会话),改在我们的右侧栏顶部用官方 `PanelCard(rail="warning")` + `Tag(tone="warning")` + `Button` 呈现——空白且 `acp-dispatcher` 可用时给「切回」钮,点后调 `restoreDispatcher` 成功即消失;若会话已开始对话或预设暂不可用则诚实说明无法原位切回,提示新建会话选择 ACP Dispatcher。零动画(D55/D56)、搭既有 `ChatsSource` 单计时器轮询。
- **上游 issue 草稿**:另备给 DSH 的 issue 草稿(`/tmp/acp-ext-design/dsh-issue-preset-fallback.md`,不自动发送)。

后果:不触碰 `pool.ts` / `tools.ts` / `turn-events.ts` / `turn-log.ts` 与 `dispatcher-preset.ts`。测试:`tests/preset-fallback.spec.ts` 6 例(纯规则矩阵、真实 rc.5 `AgentPresetRegistry` + `AcpResumePanelService` 端到端检出与一键切回、`ChatsSource` RPC 接线与老宿主降级)+ `tests/client.spec.tsx` +1 例(警告卡渲染、点「切回」消失、已开始会话锁定态无按钮)。

## D62 在途流式输出的渲染开销:块引用稳定 + 视图 memo(2026-12-04,随 1.0.1,阻断项)

问题:另一用户装 1.0.0 后 Renderer 156.7%、WindowServer 73%。`src/client/turn-blocks.tsx` 没有一处 `memo`;在途帧每 150 ms 到一次(D46),每帧整条时间线的块视图全部重渲染,`ToolCard` 还每帧给官方 `DisclosureRow`(`memo`,浅比较)新建 `icon` / `collapsedContent` 节点,展开的工具卡每帧重算 `groupContent` / 重建 `JsonTree`。

关键事实(探针实测,不是推断):**在途帧经 Gateway 以 JSON 送到渲染进程,客户端每帧拿到的都是新对象**。`/tmp/d62-probe/d62-transport-probe.spec.ts` 用真实 rc.5 Gateway + 回环 WebSocket:宿主两帧复用同一个块对象,客户端两帧的该块 `===` 为 false、`content` 数组 `===` 为 false、结构相等为 true。所以只在宿主 `snapshot()` 里稳定引用,对渲染进程**没有作用**;引用必须在客户端收帧后重新对齐。

决策(两层,只动 `turn-events.ts` / `turn-blocks.tsx`):
- **宿主 `TurnTimeline.snapshot()`**:每个内部块记住上一次快照给出的副本(`WeakMap`),顶层字段全等(`===`)就原样复用,变过的块才复制。快照对外仍不可变:副本从不被改写,折叠逻辑只整体替换嵌套值(content、rawInput/rawOutput)而不原地编辑。作用范围:同进程消费者(`LiveBuffer` 的缓存帧、pool 结算快照)少分配,不影响渲染进程。
- **客户端 `TurnBlocks`**:新增 `useStableBlocks`——按块身份(工具 / 压缩按 id,文本 / 思考 / 内容按序号,与 React key 一致)找上一帧的同一块,结构相等就交回上一帧的对象。这是每帧每块一次结构比较(JSON 形状、提前退出),位置在收帧边界,不在 memo 比较函数里;memo 仍是默认浅比较。
- **视图 memo**:`TextView` / `ThoughtView` / `ToolCard` / `ToolBody` / `ContentItem` / `TurnBlocks` 加 `React.memo`,压缩分割条包一层 `memo(CompactionDivider)`(`turn-status.tsx` 不动)。`DisclosureRow` 的 `icon`:思考块用模块级常量元素,工具卡 `useMemo([toolKind])`;`collapsedContent` 用 `useMemo`,依赖为预览/耗时(思考块)与命令文本、状态键、色调、耗时、`t`(工具卡)。`groupContent` 的 `useMemo([block.content])` 在块引用稳定后自然命中。
- 不改帧率(D46 的 150 ms)、不动 `TextShimmer`、不深比较 memo。

验证(渲染次数硬断言,不测时间):`tests/client.spec.tsx` 40 个工具块 × 20 帧,每帧只改最后一块,且每帧先 JSON 往返模拟 Gateway。`DisclosureRow` 替身每渲染一次记一次(替身非 memo,与所在块视图 1:1)。修前(HEAD 版 `turn-blocks.tsx`):挂载 40 次 + 20 帧 **800** 次;修后:挂载 40 次 + 20 帧 **20** 次;被改的那张卡 21 次渲染拿到的 `icon` / `collapsedContent` 引用全部相同。变异对照:去掉 `ToolCard` 的 `memo` → 800;去掉 `useStableBlocks`(相当于只修宿主层)→ 800;宿主 `snapshot()` 全部复制 → `turn-events.spec`「未变块引用相等」红。

边界:jsdom 量不到真实渲染耗时,CPU 降幅待那台机器按同口径(Activity Monitor 的 Renderer / WindowServer)复测。在途尾块(正在流式的文本)每帧仍会变、仍会重渲染,这是预期。

## D63 1.1:派工卡、右侧栏「停止本轮」、后台任务标签补团队名、设置迁出(2026-12-04,1.1.0)

### 三审定案(agy 自审 / codex / kiro 交互审查独立收敛)

| 提案 | 定案 | 理由 |
|---|---|---|
| 主对话流派工卡(`tool.call.toolview`) | **做**(A) | 落在用户视线主路径;从对话到某个角色的详情由「展开侧栏 → 切页签 → 找卡 → 点开」四步变一步 |
| 右侧栏「释放」→「停止本轮」 | **做**(B) | 宿主 `close` 本来就是 D6 / D59 的停止路径,只是文案让人想不到点它 |
| 后台任务标签补团队名 | **做**(C) | DSH 顶栏官方「后台任务」按钮已承担运行中提示与两段式停止;多团队同名角色在那里分不清 |
| 设置迁到官方插件设置页(`plugins.item`) | **做**(D) | 右侧栏回到纯运行时工作台 |
| `sidebar.panellist` + `main` 跨会话只读监控台 | 后续版本,**只读** | main 无 Session 绑定,写操作会改变 D44 的定位;要在 main 停止,用官方后台任务按钮 |
| 顶栏 `ACP · N` 脉冲 | **砍** | 与官方「后台任务」按钮重复(同一批 `acp-chat` job、同样能停) |
| 左侧会话行角标 | **砍** | 要求左侧栏可见即常驻轮询(D21),收益不抵常驻成本 |
| 右侧栏浮窗按钮 | **砍** | 官方停靠栏已有浮出/全屏,再加一个是同一件事两处放 |

### A. 派工卡(kiro)

- **宿主**:`<prefix>send` 与 `acp_workflow` 的 output 加 `presentationMeta`(DSH 给 UI 传结构化数据的官方渠道,随会话日志持久化,客户端读 `ToolResultNode.meta`;**模型看到的 render 文本不变**,其他 chat 工具不声明)。send 的 meta 为 `{ chatId?, role?, team?, jobId? }`:按 chatId 发送时 chatId 取自入参、回执值不变;**按 role 发送时回执值另带 `chatId` / `role` / 非默认团队的 `team`**(`team` 为团队显示名)。workflow 的 meta 为 `{ template, jobId? }`。
- **首次派给某角色的后台 send**:回执要在角色会话建好之前返回,所以工具先为它生成 chatId,经 `sendByRole(…, newChatId)` → `provision` → `start({ chatId })` 用作新会话的 id(格式不符或已占用即拒绝);角色已有会话时忽略。目标与团队用新增的 `pool.roleRoute(role, context)` 解析,与 `sendByRole` 同一套判定,不会出现卡片指 A、实际发给 B。
- **客户端**(`src/client/tool-view.tsx`):`tool.call.toolview` 按工具名注册(`acp_chat_send` 先注册,`acpResumeInfo/features.startToolName` 给出别的前缀时再加该前缀的 send,默认的保留给旧记录;`acp_workflow` 固定名),注册放在 `inject(['sidebarRight'])` 子作用域,无右侧栏服务的宿主不出卡。单行静态卡:图标 +「派给 <角色>」(非默认团队 `[团队] 角色`,无角色时用会话标签或短 id)+ 任务首行 + 唯一按钮「查看 ↗」,打开 `dsh-resource://acp-resume-chat/<chatId>`;workflow 卡写「工作流 <模板>」+ 首个参数,按钮打开 ACP 会话面板(运行列在工作流区块)。发送失败的结果标「未派出」。卡片文案用独立命名空间 `acpResumeToolView`,不进面板词典。
- **不显示运行状态**(kiro 裁决点 2):卡片是一次派工的记录,三轮前的卡若显示状态,显示的其实是之后另一轮。不订阅面板的轮询源,不挂实时流,不用微光动画(D46 / D55 / D56)。
- **按钮禁用**:chatId 还不知道(角色派工在 preparing / start 阶段)时禁用;会话记录已删除时禁用。后者靠所有卡片共享的一次 `acpResume/list` 读(不轮询;30 秒内不重读,过期后有卡片挂载才再读一次);派工后 2 分钟内的列表里查不到不算删除(新角色可能还在建会话),之后查不到才禁用。读失败(旧宿主、持久会话关闭)按钮保持可用,详情页自己显示不可用状态。

### C. 后台任务标签(kiro)

按 role 的后台 send,目标团队不是工作区默认团队时,job 标签为 `[团队显示名] 角色名: 消息首行`;默认团队与按 chatId 发送不变(按 chatId 发送到一个非默认团队的角色会话时仍是会话标签,未加前缀)。

### 测试与变异(A / C)

`tests/dispatch-card.spec.ts` 4 例(真池 + 真 jobs-local + 真 agent 注册表)、`tests/tool-view.spec.tsx` 8 例(jsdom,含加载真实客户端入口)。`stop.spec` / `workflow.spec` 各一处按 role 发送的回执断言补 `chatId` / `role`。变异:去掉 send 的 `presentationMeta`、首次派工不预分配 chatId、卡片多一个按钮、入口不注册、标签不加团队名、默认团队也加前缀——各自变红,还原变绿。

B / D 由 agy 实施,细节见其补充。

## D64 按角色派工时在调用时指定工作区(2026-12-05,1.1.1)

需求(武智辉,2026-12-05):「我懒得添加各种目录,实际干活都是在各种工作区目录,一个任务一个工作区大目录。如果角色不能在使用的时候指定工作区,那就太不灵活了」。2026-11-26 他提过同一方向,当时只在 Dispatcher 提示词里要求「显式传 cwd 给 start 工具」(D37 修订);但按 role 的 send 没有 cwd 参数,模型想传也没地方传。D64 补上这一半。

决策:
- **`<prefix>send` 加可选 `cwd`**(roles 开启时才在 schema 里)。语义:① 传了、角色在本会话(当前团队)还没有会话 → 用它建会话,替代蓝图的 `cwd`;注册表记录的就是它,之后释放再重连都用它。② 传了、角色已绑定且目录不同 → 报错 `acp-resume: role <role> is already bound to a chat at <旧>; to work in <新> release it first or use another role name`,什么都不发、绑定和注册表不动(2026-12-08 D90 修订:`cwd` 校验改为按 `(owner, team, role, instance)` 生效;默认实例冲突报错末尾补充 `(or pass instance to open a separate instance)`,命名实例冲突提示释放或换另一个 `instance`)。理由:角色的会话带着远端 session 与历史,换目录等于换项目,不该悄悄发生。③ 传了、目录相同 → 正常。④ 没传 → 与之前一致(蓝图 `cwd`,默认工作区根)。
- **比较前 `path.resolve` 归一化**:`/a/`、`/a/.` 与 `/a` 视为同一目录;不解析符号链接(不调 `realpath`),也不做大小写折叠。传入相对路径报 `must be an absolute path`;还没绑定时目录不存在或进不去,报 `is not an accessible directory`。这些检查也在 `assertRoleSendable` 里做,所以后台 send 会在建 job 之前就作为工具错误返回,不会留下一个失败的 job。
- **按 chatId 发送带 `cwd` → 工具错误**(roles 开关两种情况都是),不静默忽略:会话的工作目录在建立时就固定了(池语义),要换目录请用 `<prefix>start` 新建会话。rc.5 的工具参数校验不拒绝多余的键,所以这条由工具自己检查。
- **池接口**:`sendByRole` 第 6 个参数从 D63 的 `newChatId` 改为 `RoleSendOptions { newChatId?, cwd? }`;`assertRoleSendable(role, context, cwd?)`、`startForRole(…, cwd?)` 同样加上,`provision` 用覆盖后的蓝图建会话。`RoleCallContext` 不变,注册表结构不变(`cwd` 字段原来就有,只是来源变了)。
- **派工卡数据**:send 的 `presentationMeta` 在按 role 发送且传了 cwd 时带上 `cwd`(原样);界面暂不显示。
- **提示**:send 工具对 `role` 的说明补一句「首次派给角色时可传 cwd」;Dispatcher 默认目录规则(D37)补一句「派给团队角色时,把同一路径作为 send 的 cwd 传;只在角色首次建会话时生效,已在别处工作的角色要先释放」,随之更新 `tests/fixtures/dispatcher-preset-46978eb.json` 里的金样 prefix。D36 的团队转述段讲的是角色之间转述结果,与目录无关,不改。

边界:
- `acp_workflow` 不带 cwd:模板里的角色派工仍用蓝图 `cwd`,已绑定的角色仍用原会话的目录。模板参数 `{param}` 只填进提示词,不会变成目录。若要支持,需要另外给 `acp_workflow` 加参数,本条未做。(2026-12-05 已由 D65-B 补上:整个工作流一个 cwd。)
- 角色仍要在工作区团队文件里定义;cwd 只决定这个角色的会话在哪个目录里干活,不决定去哪里找团队文件(仍按调用会话的工作目录向上找)。

测试:`tests/role-cwd.spec.ts` 6 例(真池 + mock 回显进程 cwd 与会话 cwd;含 `startForRole`、后台 send 与真 jobs-local)。变异:去掉覆盖 → 第 1 例红;不同目录不报错、静默沿用旧会话 → 第 2 例红;不归一化(直接比字符串) → 第 2 例在尾部斜杠处误报红。

## D65-B 工作流可指定工作区 cwd(2026-12-05,随 1.2.0)

D64 的剩余一半:`acp_workflow` 的模板步骤派给角色时,角色仍用团队文件里的 `cwd`,`{param}` 只进提示词。

决策:
- **`acp_workflow` 加可选 `cwd`(绝对路径),整个工作流一个目录**。它作为 D64 的 role `cwd` 传给本次运行的每一个角色派工(parallel 步的每个成员,以及 `merge: { mode: role }` 的合并角色)。语义与 D64 的 send 相同:本次运行新建的角色会话建在这里;已绑定且目录相同照常;**已绑定到别的目录 → 该成员失败**,错误即 D64 的 `role <role> is already bound to a chat at <旧>; to work in <新> release it first or use another role name`,不悄悄用旧目录、不动原会话。失败走工作流原有的部分容错:并行步里其余成员继续,一步里所有成员都失败(包括只有这一个角色的步)则整次运行 `failed`;合并角色失败则运行 `failed`。观察者事件照常成对(`memberStart` → `memberEnd: failed`)。
- **运行前校验**:相对路径报 `acp_workflow cwd must be an absolute path`,目录不存在或进不去报 `acp_workflow cwd is not an accessible directory`,都在运行(和后台 job)开始之前作为工具错误返回。目录冲突要到对应步骤才知道,按步骤失败处理。
- **引擎**:`runWorkflow` 加第 8 个参数 `WorkflowRunOptions { cwd? }`,`WorkflowPool.sendByRole` 接受 D64 的 `RoleSendOptions`;`{param}` / `{stepId}` 注入不变。
- 派工卡数据:workflow 的 `presentationMeta` 在传了 cwd 时带上 `cwd`(原样)。
- 不做:每个步骤各自一个 cwd。要的话另立。

测试:`tests/workflow.spec.ts` +4(引擎:cwd 交给每个角色派工含合并角色、不传时为空;工具:三个角色的会话都建在传入目录且卡片数据带 cwd;已绑定别的目录 → 单角色步运行失败且事件有序、多角色步只该成员失败且原会话不动;不传用各自目录、相对路径与不存在目录在运行前拒绝)。变异:引擎不透传、工具不把 cwd 交给 `runWorkflow` → 第 1 例红;D64 冲突检查改成静默沿用 → 第 2 例红。

## D65-A 主区全宽只读 ACP 监控台(2026-12-06,1.2.0)

用户原话(2026-12-04):「要是主页 main 能随时切换到 ACP 的实时情况,而右侧只是去挂载各个 ACP 的运行列表,是不是更理想一些呢?」三审(agy / codex / kiro)定案:**主区 `main` 做跨会话只读监控台**,右侧栏保留当前会话伴随区与全部写操作;每层只放一件事。

决策:
- **入口与槽位(以 rc.5 源码为准)**:在左侧栏 `sidebar.panellist` 注册 `id: 'acp-monitor'`(`order: 20`,排在插件 0 / 定时任务 10 之后;图标 `AcpMonitorIcon` 直接返回 `IconLayersOutlineRegular`,无外层包装以对齐行基线),配对注册 `main` 槽位 `key: 'acp-monitor'`(`MainMonitor`),顶栏左侧预留 `--dsh-frame-leading-clearance` 避让 macOS 窗口控制区。
- **跨会话只读布局**:左侧极简列展示**全部 owner 的 ACP 会话**(运行中优先,其次活跃空闲,最后已释放,同组按最新活跃时间倒序),仅显示静态状态点(`data-dot-still`,D55/D56 零动画)、名称、非默认团队标签、状态/时间与短 owner 标识;**不搬**团队配置、后端诊断、设置与任何写操作。右侧直接复用导出的共享 `ChatDetailBody`(`readOnly: true`,零复制详情页逻辑),呈现全宽 `TurnBlocks` + `PlanPanel` + `UsageBar` 与历史轮。
- **零宿主改动与 D44/D46 守恒**:
  - 复用既有只读 Remote(`acpResume/list` / `turns` / `turn` / `watch`,均不要求 `sessionId`)与客户端 `ChatsSource` / `ChatDetailSource` / `LiveSource`。
  - 订阅 `LiveSource` 时显式传入 `chat.ownerSessionId`,与右侧栏共用同一条流;离开 `main`(组件卸载或 `usePanelInfo` 切离 `'acp-monitor'`)立即调用清理函数中止 `watch` 流(D46)。
  - `main` 非 `'conversation'` 键无 Session 绑定(rc.5 `ui-layout`),故绝不开释放/删除/停止/改模型(守住 D44);顶栏提供唯一导航按钮「回所属对话 ↗」,调用 rc.5 `uiWorkspace.openSession(ownerSessionId)` 跳回所属主会话。

测试:`tests/main-monitor.spec.tsx` 6 例(注册与卸载清理、跨会话排序与静态点、选中渲染 `TurnBlocks`/`PlanPanel`/`UsageBar` 并按 `ownerSessionId` 订流、卸载与切离 `usePanelInfo` 立即 abort、全页零「释放/删除/停止」写控件、「回所属对话 ↗」调 `openSession`)。变异:去掉 `follow` 清理函数 → ④ 红;渲染一个「释放」按钮 → ⑤ 红。

## D66 1.2.1 实时视口独占、折叠工具标题去横滚与右侧栏去齿轮(2026-12-07,1.2.1)

真机装 1.2.0 后的三项界面反馈与一处功能缺陷一并收口:

1. **在途态历史收拢置顶、修自动跟随错位**(`src/client/ChatDetail.tsx`):1.0.1 去框化后 `RunningWorkspace` 与下方历史轮次共处同一 `[data-detail-scroll]` 单滚流,导致在途轮增长时不断把历史轮往下挤,更严重的是自动跟随写 `scrollTop = scrollHeight` 实际滚到了历史列表末尾而非实时输出末尾。
   - 在途且实时输出展开(`liveFocused`)时,将全部历史轮收拢为顶部一行 `<EarlierHistory>`(位于 `RunningWorkspace` 之前,默认折叠、不挂载历史卡 DOM,按需点开);`RunningWorkspace` 设为 `flex: '1 0 auto'` 独占下方视口且其后无兄弟节点,保证 `scrollHeight` 即实时输出末尾。
   - 轮结算(`matched`)后 `RunningWorkspace` 退场、历史列表自动恢复且本轮按既有交接规则置顶展开;用户在途主动收起实时输出时历史列表立即恢复不留白。`MainMonitor` 复用 `ChatDetailBody` 零改动同步生效。守 D46 / D49 / D55 / D56。
2. **命令行工具卡折叠标题改末尾省略号,展开正文保留 `CommandText`**(`src/client/turn-blocks.tsx`):1.0.1 误将带 `overflow-x: auto; white-space: pre` 的 `CommandText` 放进 `DisclosureRow.collapsedContent`,导致折叠标题行出现行内横向滚动条且视觉生硬截断。
   - 折叠标题改为单行 `span`(`overflow: hidden; text-overflow: ellipsis; white-space: nowrap`,完整命令放 `title` 悬停,末尾省略号与思考块摘要一致),绝不放横滚条;展开后的 `ToolBody` 顶部保留官方 `<CommandText>` 供完整查阅与横向滚动。
3. **移除右侧栏重复设置齿轮**(`src/client/ChatsPanel.tsx` / `face.ts` / `ProfileSettings.tsx` / `index.ts`):D63-D 已将插件设置迁至左侧栏「插件」设置页(`plugins.item`),右侧栏齿轮点开主区插件页会触发 DSH 布局规则(`activePanelId !== null` 自动收右侧栏)。删去 `openPluginSettings` prop、`openPluginSettingsPage` 及 `PluginsItemHostScope.get`,仅保留 `registerPluginsSettingsItem`。

测试:`tests/client.spec.tsx` +4/-1(219 例:① 在途展开历史卡 DOM=0 且折叠行在 `RunningWorkspace` 前且无后续兄弟、② 收起实时输出恢复历史、③ 轮结束恢复且新轮置顶展开、⑤ 折叠命令卡末尾省略无 `CommandText`/横滚且展开正文保留 `CommandText`、以及右侧栏永不渲染设置齿轮)、`tests/main-monitor.spec.tsx` +1(7 例:⑦ 监控台在途同步折叠)、`tests/profile-settings.spec.tsx` 7 例。变异:折叠行移到下方 → ① 红;在途不收历史 DOM → ① 红;折叠标题改回 `CommandText` → ⑤ 红;右侧栏加回齿轮 → 齿轮测试红;还原全绿。

## D67 1.2.2 设置直达链接、任务书指令块、去实时输出按钮与 TurnBlocks 对齐 DSH 主对话(2026-12-07,1.2.2)

1.2.1 真机验收后的四项体验与排版问题一并收口(1.3.0 列表信息架构重排另立):

1. **设置直达链接**(`src/client/ProfileSettings.tsx` / `ChatsPanel.tsx` / `MainMonitor.tsx` / `face.ts` / `index.ts`):
   - 查 DSH `ui-plugin-manager/src/client/index.ts`:`pluginNavigation` 提供 `openList()` 与 `openBundle(packageName)`(无 `openDetail`),且均调 `layout.selectPanel('plugins')`。
   - `registerPluginsSettingsItem` 同时注册 `plugins.item`(列表入口)与 `plugins.bundle.config`(`key: 'dsh-acp-resume'`,包详情页描述与行之间渲染 `<ProfileSettings>`),新增 `openPluginBundleSettings(scope)` 统一调用 `pluginNavigation.openBundle('dsh-acp-resume')` 一步直达。
   - 主区 `MainMonitor` 顶栏加「插件设置 ↗」(主区切主区,无侧栏缩放);右侧栏顶栏**不放齿轮**,仅在「后端状态」底行放低权重外链「前往插件设置 ↗」(`↗` 显式预告离场)。
2. **任务书指令块**(`src/client/prompt-brief.tsx` / `panel-chrome.tsx` / `ChatDetail.tsx`):
   - 撤掉在途与历史指令的蓝底 `UserMessageBubble`,改用低饱和中性任务书容器(`data-prompt-brief`,顶部「指令」+ 复制/展开操作)。
   - `.acp-prompt-brief :not(pre) > code` 仅在指令区剥离行内 code 灰底药丸(保留围栏 `CodeBlock`),解决蓝底叠几十个灰补丁问题。
   - `parsePromptBrief` 保守识别行首短键冒号(`≤16` 字、无句末/路径标点、至多 1 空格、整段 **≥2 行** 才触发 `<dl data-brief-fields>`)渲染字段清单,单行普通指令与含 `path:line` 文本零改写走轻量 Markdown。
   - `clipAtBoundary` 在词/标点边界截断摘要避免砍半个 commit hash;超长展开态(`>10` 行 / `>600` 字 / `>6` 字段)先展示前段并附「展开全文 / 收起全文」。
3. **砍「实时输出」按钮并保持 D46 三道断流防线**(`src/client/ChatDetail.tsx`):
   - 移除 0.9.x 遗留的居中灰字 `<Button>{t('liveOutput')}</Button>`、`onToggle` 与 `dismissedAt`;看历史直接展开顶部「更早的 N 条记录」。
   - **D46 断流三道防线完整保留**:① 切页签/收起右侧栏/切离 `MainMonitor` 时 `tabVisible === false` → `RunningWorkspace` 订阅效应与 `ChatDetail` 立即取消 `watch`;② 关闭页签或卸载时 `signal` abort 与组件 cleanup 立即退订;③ 停在本页向上翻历史时 `IntersectionObserver` 标 `data-detail-offscreen` 暂停动画与 `scrollTop` 写入,`scrollPaused` 暂停自动滚底。
4. **`TurnBlocks` 全面对齐 DSH 主对话源码**(`src/client/turn-blocks.tsx` / `detail-markdown.tsx` / `panel-chrome.tsx`):
   - 正文撤掉 `.acp-detail-md` 强锁 `13px` 与过紧段距,回归官方 `MarkdownText variant="body"`(14px 主色,保留 D49 非 sticky 代码头);`TextView` 与相邻过程块间加 `8px` 外边距(+ `4px` gap = DSH `12px` 呼吸距),过程↔过程保持 `4px`。
   - 思考块与工具卡折叠行统一用官方 `2×2` 圆点分隔(`ROW_SEP`)与次级 `13px` sans 摘要;思考摘要改首行/最新完成段首行 + CSS 省略(在途右 48px 淡出,去 80 字 JS 硬砍),展开改 `22px` 齐头缩进 + 官方 `MarkdownText variant="compact"`。
   - 工具卡完成态(`completed`)**去掉绿「完成」`<Tag>`**(对齐 DSH `ToolRow` 静默成功),失败着 `--dsw-alias-state-error-primary` 并保留异常/未结束/在途提示;`shortenDisplayPath` 按 `chat.cwd` 相对化并把 `/Users/<name>/`、`/home/<name>/` 缩写为 `~/`(完整命令留 `title` 悬停与展开态 `CommandText`)。

测试:`tests/profile-settings.spec.tsx`(7 例,含 `plugins.bundle.config` + `openBundle`),`tests/main-monitor.spec.tsx` +1(8 例,含顶栏「插件设置 ↗」),`tests/client.spec.tsx` +5(224 例,覆盖后端状态外链、任务书无蓝气泡与行内 code 透明底与超长折叠、键值字段清单与一句话不误伤与词边界截断、无「实时输出」按钮且 `tab.visible=false` abort、`TurnBlocks` DSH 对齐五项)。五组变异(去 `plugins.bundle.config`、去行内 code 透明规则、放宽 `MIN_STRUCTURED_FIELDS=1`、加回「实时输出」按钮、恢复完成态绿 `<Tag>`)均 RED → 还原 GREEN。

## D68 workflow.spec 全量并发下偶发红的根因:mock 会话表写入不是原子的(2026-12-07,测试基础设施,不升版本)

现象:两次全量各红一条 workflow 用例,单跑都过。第二次是「runs a template end to end over real role chats…」的 `expected {…(2)} to deeply equal {…(2)}`(310 ms)。

根因(探针证实,不是推断):
- 一个池的多个 mock 进程共用同一个 `MOCK_SESSION_STORE` 文件。每个进程**启动时读一次**(`makeAgent` → `loadTable`,在模块顶层执行),`session/new` 和每轮 prompt 后用 `writeFileSync` **整张重写**。
- `writeFileSync` 先以截断方式打开文件再写入。两步之间如果另一个进程正好启动并读这个文件,读到的是**空文件**,`JSON.parse('')` 抛错,进程在 `initialize` 之前退出。
- `dual_review` 的第一步并行供给 reviewerA / reviewerB 两个进程。负载下两者启动时刻错开,B 启动时恰逢 A 在写,B 就挂掉,结果是 `reviewerB: { error: 'acp-resume: Subagent failure (provider: ACP; stage: initialize; category: process-exit; exit code: 1)' }`。部分容错让运行仍是 `completed`,于是断言里的 `{…(2)}` 对不上。
- 单跑时两进程几乎同时启动,都在任何写入之前读完文件,所以稳过。

探针(`/tmp/d68-probe/`,只在 `git archive HEAD` 导出副本上做,不改仓库):
- 文件层:一个进程循环 `writeFileSync`、另一个循环读,2 秒内读到空文件 13128 次(占 22%)。
- 时间放大:第 2 个进程晚启动 150 ms,每次写入在截断后停 300 ms。这条用例**必红**,失败形状与全量时完全一致:status 为 completed,reviewerB 报 `stage: initialize; process-exit`,mock 记录 `length=0 error=Unexpected end of JSON input`。同样的放大下改成临时文件 + 改名,用例通过。
- 全量(38 个文件并行,每轮约 32 秒,开跑负载 5–20、跑完 10–30):修复前导出副本 5 轮全绿,插桩的 mock 也没有记到一次空读,本机这 5 轮没有自然命中;修复后 5 轮全绿(1006/1006)。所以根因的证据是上面两个探针,全量轮次只说明修复没有带来别的回归。

修复(只改测试替身,产品代码不动):
- `tests/mock-acp-server.ts` 新增 `writeStore`:先写私有临时文件 `<store>.<pid>.tmp`,再 `rename` 覆盖,读者只会看到旧表或新表。`tests/mock-codex-server.ts` 的 `saveStore` 同样改。
- 新增测试开关 `MOCK_STORE_HOLD`:这个文件存在时,写入停在「已打开、未写入」之间,并生成 `<hold>.held`。这样不依赖调度时序就能稳定复现「写到一半时兄弟进程启动」。
- 新增 `tests/mock-store.spec.ts` 1 例:写入方被停住时,兄弟进程能完成启动,存储文件完整。
  - 变异:把临时文件路径改回存储本身(即原地截断再写)→ 兄弟进程报 `stage: initialize; category: process-exit; exit code: 1`,与 workflow 现场相同。
- **没有**采用串行化(`describe.sequential` / 关文件并行)或放宽超时:那样只是降低命中率,不消除竞态,而且同样的竞态在 team / panel 等其他多角色用例里也存在。

仍然存在:多个存活进程互相覆盖会话表(后改名的覆盖先改名的,LESSONS §4.3),这次不改;靠用例顺序规避的做法不变。

## D69 1.3.0 列表页与监控台信息架构重排(2026-12-07,1.3.0)

背景:全景信息架构审视暴露列表页按「来源」平铺全部记录(团队派工 / 工作流 / 自由会话),导致 5 张已释放旧角色与旧工作流把正在运行的 1 条活跃会话挤出首屏;每张列表卡内嵌「仅此会话设置」与多行元数据;监控台左列未折叠已释放会话;详情页 PlanPanel / UsageBar / CompactionDivider 仍为重边框盒装风格。

决策(纯客户端、零宿主改动,保持 D44 / D46 / D47 / D55 / D56 / D57 既有不变量):
1. **列表页「正在进行」置顶区(`[data-section="running-pinned"]`)**(`src/client/ChatsPanel.tsx`):打破团队与自由会话壁垒,任何在途会话(`inFlight !== undefined`)、活跃报错会话、24h 内报错待处理会话(`latestTurn.stopReason === 'error'`,覆盖 D50 额度耗尽/上游不可用后进程退出场景)以及在途工作流(`RunningWorkflowsList`)无条件排在 `header` 正下方。
2. **已释放团队角色归入底部「已释放」折叠组**(`src/client/ChatsPanel.tsx` / `TeamSection.tsx`):`!chat.active && !pinned` 的团队角色从 `TeamSection` 移出,与已释放自由会话按 `lastActive` 降序合并进入默认折叠的 `[data-section="released-chats"]`,并渲染中性角色名 `<Tag>`(`[data-role-badge]`);`TeamSection` 专注派工语义(保留 D57 团队切换器、`pinnedRoles` 按 `activeTeam` 过滤避免多团队同名角色误遮罩,有置顶任务且未派空闲角色 `> 2` 时收起为「空闲角色 (N)」)。
3. **卡片瘦身与顶部单行省略零值统计**(`src/client/ChatsPanel.tsx` / `TeamSection.tsx`):移除卡片独立「已释放」行(`data-team-released`)、`teamRunningHint` 与 `cardMeta` 行,在途卡与空闲/已结束卡均收敛为紧凑 2 行;顶栏移除 `[data-count="mine"]`,仅保留单行省略零值的 `[data-count="states"]`(本会话/总条数放 `title` 悬停提示)。
4. **「仅此会话设置」迁至 `ChatDetail` 顶栏**(`src/client/ChatDetail.tsx` / `ChatSettings.tsx` / `face.ts` / `index.ts`):从 `ChatCard` 与 `TeamRoleCard` 移除 `ChatSettings`,移入 `ChatDetailBody` 固定顶栏元信息行下方(仅 `!readOnly && settings !== undefined` 时挂载,确保 `MainMonitor` 严守 D44 只读);`ChatSettings` 收起态在 `DisclosureRow` 内联展示 `currentModel · currentEffort`,变更后同时刷新 `ChatsSource` 与 `ChatDetailSource`。
5. **工作流区拆分**(`src/client/ChatsPanel.tsx`):在途工作流进顶部的「正在进行」区;已结束工作流在 `[data-section="workflows"]` 默认折叠为一行 `DisclosureRow`「近期工作流 (N)」(空会话或加载中不订阅 `WorkflowsSource`,延续 D35 边界)。
6. **主区监控台左列折叠已释放**(`src/client/MainMonitor.tsx`):左列将 `inFlight || active` 留在顶部,已释放会话默认折叠在底部 `[data-monitor-released]` `DisclosureRow`「已释放 (N)」下,展开后继续保留 D55/D56 静态圆点。
7. **三状态组件轻量化**(`src/client/turn-status.tsx`):`CompactionDivider` 对齐 DSH 24px 左对齐单行折叠按钮 + 22px 缩进正文(无居中横线胶囊);`UsageBar` 对齐 DSH `TurnUsagePanel` 去边框透明尾行;`PlanPanel` 去卡片外框改为 `2px` 左侧细竖线透明容器。

测试与变异:`tests/client.spec.tsx` +4(228 例),`tests/main-monitor.spec.tsx` +1(9 例),`tests/turn-status.spec.tsx` +1(9 例);六组变异对照(置顶区下移、已释放角色留团队区、统计行不省零值、详情页去 `ChatSettings`、监控台平铺已释放、`UsageBar` 恢复卡片底色边框)均 RED → 还原 GREEN。

## D70 1.3.1 派工卡字号与结构修复、详情页焦点轮贯穿与 DSH 过程自动折叠(2026-12-07,1.3.1)

背景:
1. 主对话派工卡(`src/client/tool-view.tsx`)里 `DisclosureRow.row` 不设 `font-size`,仅 `.title` 设了 `--dsh-content-font-size-secondary`,而 `styles.summary` 漏设 `fontSize` 导致摘要继承正文阶变大、整行出现三档字号混排;同时将 `派给 ${target}` 塞入 `flex: none` 的 `title` 位,长角色/自定义标签把任务摘要挤成尾巴。
2. 详情页(`src/client/ChatDetail.tsx`)在运行轮结算瞬间卸载 `RunningWorkspace` 换挂 `TurnRow`,强行将 `PromptBrief` 置 `open={true}` 顶走视野、「更早的 N 条记录」从顶部瞬移到底部、落盘 `turn(seq)` 未回包前闪回纯文本;折叠历史卡内嵌 `PromptBrief` 灰框 + 「全文 · N 行」偏重;且已完成轮缺少 DSH `TurnProcessNodeView`/`ChatGroupSeat` 式的过程收拢。

决策(纯客户端、零宿主改动,`MainMonitor` 复用 `ChatDetailBody` 自动同步):
1. **派工卡字号统一与结构对齐 DSH `ToolRow`**(`src/client/tool-view.tsx`):
   - 整行文本(`target`/`summary`/`failed`/`open`)统一走 `--dsh-content-font-size-secondary` + `calc(24px + var(--dsh-content-font-delta, 0px))`。
   - `DisclosureRow.title` 只放固定短动词(`派给` / `正在派工` / `工作流`);`collapsedContent` = 对象段(`maxWidth: 160` + 末尾省略 + `label-secondary` + 完整 `title` 悬停,长标签不拆词) + 2×2 圆点 + 任务段(`flex: 1` 省略 + `label-tertiary`)。
2. **详情页一套焦点轮骨架贯穿 + 不变两段秩序**(`src/client/ChatDetail.tsx`):
   - 运行中与已结束固定为两段不变秩序:顶上始终为折叠态 `EarlierHistory`(「更早的 N 条记录」,结算时位置与展开态不跳变),下方为焦点区(运行中是 `RunningWorkspace`,结束后原地为 `FocalTurnCard`,无 `轮次记录` 标题)。
   - 共享 `TurnExpandedBody`(供 `FocalTurnCard` 与展开 `TurnRow` 复用):结算时经 `LiveHandoff` 保留用户当前 `promptOpen`(绝不自动炸开)并用最后一帧内存 `blocks`/`plan`/`usage` 原地兜底至 `loadEntry(seq)` 回包消灭闪回纯文本;复制答复归位轮头,去除独立「答复 [复制]」横栏与底部「收起全文」。
3. **DSH 对齐的过程自动折叠(`TurnProcessFold`)**(`src/client/ChatDetail.tsx` / `turn-blocks.tsx` / `locales.ts`):
   - 参照 DSH `ui-chat` `TurnProcessNodeView` + `ChatGroupSeat`:已结算且 `stopReason === 'completed'` 且末尾存在可见正文时,将最后一个非正文块及之前的过程(思考、工具调用等)在正文上方折叠为 24px 无框单行 `✦ 已调用工具 · N 次工具调用` / `已思考`,正文、`PlanPanel`、`UsageBar` 留在外面始终可见。
   - 出错/中止/异常轮保持过程展开(对齐 `turnProcessAlwaysOpen`);运行中用户手动展开过任意工具卡时(`expandedTools` 随 `LiveHandoff` 交接并经 `TurnBlocks.initialOpenTools` 透传),结算后过程与该工具卡均保持展开不违背用户操作。
4. **历史折叠卡瘦身**(`src/client/ChatDetail.tsx`):
   - 折叠 `TurnRow` 不再内嵌 `PromptBrief` 灰框,移除 `[data-full-hint]`(「全文 · N 行」),收紧为首行 `#seq` + 标签 + 时间 + 箭头、次行单行 `↗ 指令摘要` + 单行结论预览;展开后走同一 `TurnExpandedBody`。

测试与变异:`tests/tool-view.spec.tsx` +1(9 例),`tests/client.spec.tsx` +4(232 例),`tests/main-monitor.spec.tsx` +1(10 例);五组变异(去掉派工卡 `summary` 字号、关掉结算帧兜底、结算丢弃 `expandedTools`、关掉过程自动折叠、历史折叠卡嵌回 `PromptBrief`)均 RED → 还原 GREEN。

## D71 1.3.2 撤掉误占的 `plugins.item`、详情页配置分两段默认收起(2026-12-07,1.3.2)

背景:DSH `slot-catalog.ts` 明文限定 `plugins.item` 仅归四个官方内置插件(「内置插件配置」分组),第三方/可选组合包的配置应放在 `plugins.bundle.config` 或 `plugins.row.config`。此前 D63-D 注册了 `plugins.item`,1.2.2 为配合 `openBundle` 又加挂了 `plugins.bundle.config`,造成同一设置页在插件页里存在两套独立入口,且默认全展开的长表单把 DSH 自带的「包含的组件 / 版本 / 来源信息」顶出首屏。

决策(纯客户端、零宿主改动,守 D47 / D55 / D56):
1. **彻底移除 `plugins.item` 注册与相关导出**(`src/client/ProfileSettings.tsx` / `index.ts` / `locales.ts`):删除 `PLUGINS_ITEM_ID`、`PLUGINS_ITEM_ORDER`、`PluginSettingsItem`、`registerPluginsSettingsItem` 及 `pluginsItemLabel`/`pluginsItemSummary`,仅保留 `registerBundleConfig` 向 `plugins.bundle.config`(key `dsh-acp-resume`)注册 `BundleConfig`。右侧栏「前往插件设置 ↗」与 `MainMonitor` 顶栏「插件设置 ↗」均已走 `openPluginBundleSettings` → `openBundle('dsh-acp-resume')`,撤除 `plugins.item` 后落点不变且全局唯一。
2. **`bundle.config` 两段 `DisclosureRow` 默认收起**(`src/client/ProfileSettings.tsx`):用官方 `DisclosureRow`(零动画、展开时懒挂载)拆成「ACP 会话配置」与「Dispatcher 预设与提示词」两段,均默认收起;标题旁附实时一句话现状摘要(默认后端 + `roles`/`workflow` 状态;已开工具数 + 提示词规则状态),点哪段展开哪段,首屏完整保留 DSH 自带的组件/版本/来源信息。

测试与变异:`tests/profile-settings.spec.tsx`(7 例)、`tests/client.spec.tsx`(232 例)、`tests/main-monitor.spec.tsx`(10 例)单次全量 249/249 通过;两组变异(回注 `plugins.item`、将主段默认展开 `useState(true)`)均 RED → 还原 GREEN。

## D72 1.3.3 指令块展开字号一致与行内代码样式加固(2026-12-07,1.3.3)

背景:
1. 详情页 `PromptBrief` 收起态硬编码 `fontSize: 13`/`12`,展开态 `<DetailMarkdown>` 走默认 `variant="body"`,内层 `MarkdownText` 的 `._markdown { font: var(--dsw-font-markdown-base) }`(14px+ 正文阶)直接覆盖外层 `.acp-prompt-brief` 的 `--dsh-content-font-size-secondary`,导致点「查看指令」展开同一段文字时字号跳大;对照 DSH 主对话 `UserMessageBubble`(展开/收起字号恒定)与 `MarkdownText variant="compact"`(次阶 Markdown 专用变体)。
2. 1.2.2 的 `.acp-prompt-brief :not(pre) > code` 权重 `(0,1,2)` 与 DSH `._markdown :not(pre) > code` / `._compact :not(pre) > code` 打平,且漏写 `display: inline !important`(保留了 DSH 的 `inline-flex` 硬块)与 `font-size` 的 `!important`(输给 DSH 的 `0.875em/1em !important`)。DSH 主对话用户消息为纯文本无药丸、助手正文保留 `MarkdownText` 淡灰底药丸;任务书卡片本身已是 `--dsw-alias-bg-layer-2` 灰底,指令内行内 code 应保持透明等宽自然折行,避免灰底叠灰底。

决策(纯客户端、零宿主改动):
1. **`PromptBrief` 收起/展开同轴次阶字号**(`src/client/prompt-brief.tsx` / `panel-chrome.tsx`):收起态 `previewText`/`summaryLead`/`summaryRow` 与展开态 `fieldValue` 统一绑定 `--dsh-content-font-size-secondary, 13px` 与 `calc(20px + var(--dsh-content-font-delta-secondary, 0px))`(`summaryKey`/`fieldKey` 均 12px);展开态两处 `<DetailMarkdown>` 显式传 `variant="compact"`,并用 `.acp-prompt-brief .acp-detail-md > * { color: var(--dsw-alias-label-primary); }` 恢复主色(抵消 `compact` 给思考块设的 `label-tertiary`)。
2. **行内 code 去药丸规则加固**(`src/client/panel-chrome.tsx`):提升选择器为 `.acp-prompt-brief .acp-detail-md :not(pre) > code, .acp-prompt-brief :not(pre) > code`(权重 `(0,2,2)`),显式补齐 `display: inline !important`、`background-color: transparent !important`、`font-size: 0.94em !important` 与 `box-decoration-break: clone`,围栏 `<pre><code>` 与助手答复的 DSH 默认药丸保持不变。

测试与变异:`tests/client.spec.tsx` +2(234 例),`tests/client.spec.tsx` + `tests/panel-chrome.spec.tsx` 单次全量 241/241 通过;两组变异(展开回退 `variant="body"`、移除 `display: inline !important`)均 RED → 还原 GREEN。

## D73 1.3.4 在途思考默认单行流式摘要与按需有界流逝视窗(2026-12-07,1.3.4)

背景:此前 `TurnBlocks` 保留了早期 `autoOpen={live && tail}`,导致模型连续思考 15–20 分钟时,展开的思考块无限长高把指令块与进度信息全部顶出视野;查阅 DSH rc.5 `ReasoningRow.tsx` + `ChatGroupSeat.tsx` 后确认,DSH 主对话自身在途思考从不自动展开(始终收成单行动态更新最新已完成段落首行),用户主动点开分组后才进入有界跟底视窗(`max-height` + 边缘静态渐隐 + 上滚停跟)。

决策(纯客户端、零宿主改动,`MainMonitor` 复用 `ChatDetailBody` 自动同步):
1. **去掉 `autoOpen={live && tail}`**(`src/client/turn-blocks.tsx`):在途尾思考块默认收起(DOM 不挂载 `[data-thought-body]`),行头显示 `思考中…` + `latestCompletedParagraphFirstLine` + 右渐隐,微光 `shimmer` 由 `live && active && tail` 门控(守 D55/D56)。
2. **手动点开在途尾思考走有界流逝视窗**(`src/client/turn-blocks.tsx`):无边框透明容器 `maxHeight: 'min(360px, 45vh)'`、`overflowY: 'auto'`、`overscrollBehaviorY: 'auto'`(无 `position: sticky` 守 D49);新内容到达经 `useLayoutEffect` 与 `ResizeObserver` 跟底、超限时叠上下 24px 静态 `maskImage` 渐隐;用户上滚(>16px 离底)暂停跟底,滚回底部恢复。
3. **退场/结算收拢与静态无上限共存**:`liveTail` 由 `true → false`(后续块到达或轮结算)时渲染期即时收起为 1 行 + 耗时(D59);非尾块/已结算/历史思考点开均无上限,保持 1.0.1 单滚文档流。

测试与变异:`tests/client.spec.tsx` +5(239 例);两组变异(加回 `autoOpen` → ① RED;去掉有界 `bounded = false` → ②/③ RED)验证生效;单次全量 `client.spec.tsx` + `main-monitor.spec.tsx` 248/249 通过(仅 ② 一处 jsdom `maskImage` 归一化字符串断言差异,已修正为正则匹配,按规矩未重跑)。

## D74 1.4.0 DSH 流式对话深度对齐:二级过程组、外显阶段回复、单行计划与工具卡细节(2026-12-07,1.4.0)

背景:通读 DSH rc.5 `ui-chat` / `ui-conversation` / `ui-tool` 后(见 `/tmp/acp-ext-design/DSH-STREAM-STUDY.md`),确认四处与 DSH 主对话理念相反的设计:① 连续多工具在途/展开时逐行平铺而非按叙事断点收成二级过程组 `ChatGroupSeat`;② 1.3.1 `splitProcessAndAnswer` 把中间阶段回复一并吞入 `TurnProcessFold`;③ `PlanPanel` 默认摊开占首屏而非像 `TodoPanel` 收成一行;④ 通用工具 `rawInput`/`rawOutput` 纵向无限堆叠、长入参埋掉报错,且缺少省略号外 `summarySuffix` 与轮内 `TurnErrorRow`/`已停止` 标签。

决策(纯客户端、零宿主改动,守 D46 / D47 / D49 / D55 / D56 / D62,`MainMonitor` 复用自动同步):
1. **二级过程组 `ProcessGroupRow` + 外显阶段回复**(`src/client/turn-blocks.tsx` / `ChatDetail.tsx` / `locales.ts`):
   - `segmentTurnBlocks` 按叙事断点(`text` / `compaction` / `content`)切分,连续 ≥2 步思考/工具组成 `ProcessGroupRow`(单步不套壳,失败工具不拆组);在途显示最近启动运行工具的活动+详情(150ms 逻辑驻留防频闪,零动画)或最新思考段,结束后按类别降序取前三且不报次数;点开走无框 `min(400px, 50vh)` 有界视窗(在途跟底上滚停、已结束从顶静读、静态上下渐隐、无 `sticky`);`useStableSegments` 按组复用成员数组引用守 D62。
   - `ChatDetail` 用 `partitionTurnTimeline` + `TurnProcessTimeline` 替代 `splitProcessAndAnswer`,整轮折叠时所有阶段回复与最终答复常驻可见,展开后各过程段按原位呈现。
2. **`PlanPanel` 默认收成一行**(`src/client/turn-status.tsx`):对齐 `TodoPanel`,默认折叠展示 `计划 · N 已完成 · M 进行中 · K 待办`(零值省略)及当前进行中条目摘要,点开才挂载清单/Markdown/文件详情。
3. **工具卡细节三件套**(`src/client/turn-blocks.tsx` / `panel-chrome.tsx` / `ChatDetail.tsx`):
   - `ToolBody` 通用 `rawInput`/`rawOutput` 放入 `ioCard`,各 `maxHeight: 150` 独立滚动 + `0.5px` 细线分隔(无 `sticky`),失败调用错误输出置顶。
   - `ToolCard` 折叠行在省略号外新增 `[data-tool-suffix]`(`flex: none; white-space: nowrap`),承载非零退出码胶囊与 `+N -M` Diff 统计(平时静音灰,`.acp-tool-row:hover` / `[data-open]` 才着绿/红)。
   - `ChatDetail` 新增 `TurnErrorRow`(静态 `data-dot-still` `StateDot` + 标题 + 原因 + 等宽错误码)与中止轮半截正文末尾 `11px` 灰标签「已停止」。

测试与变异:新增 10 例(`client.spec.tsx` +9 至 248、`turn-status.spec.tsx` +1 至 10);五组定向变异(M1-1 关分组、M1-2 吞阶段回复、M2-1 PlanPanel 默认展开、M2-2 关失败输出置顶、M2-3 去已停止标签)全数 RED → 还原 GREEN;单次全量四套件 268/275(7 处均为三项机械问题:删空英文前缀键、修正 `main-monitor` mock 按钮选择器、D50 两组测试限定在 `[data-turn-head]` 内查 Tag,已全部修正并通过 `tsc`/`tsdown` 构建,按规矩未重跑)。

## D75 一轮过程的内存与记录上限:按字节预算先省略输出、再丢块,提示说清丢了什么(2026-12-08,1.4.1)

现象:用户截图,一轮在途 25 秒,详情页思考块上方出现「部分过程未保留」,问这是干什么的。那轮是 75 项清单合并,读了几十个文件,撞上了 D58 拍的 `HEAVY_BLOCK_MAX = 64`(只留最近 64 个工具 / 内容块,更早的整块丢掉)。提示有真实含义,但有四个问题:像存盘失败;贴在第一个块上方,像在说那一块残缺;不说丢了几个、哪些;64 太小。

先量(本机真实轮日志 `~/.dsh/storages/acp-resume/turns`,80 个带块的轮,758 个工具 / 内容块,探针 `/tmp/d75-measure.mjs`):
- 工具块的头(标题、类型、状态、时间、位置)平均 396 字符,p90 480;正文(content + rawInput + rawOutput)平均 6.2K、p50 4.0K、p90 16.8K、最大 25K;其中输入平均 0.7K、p99 4.4K。
- **80 轮里 60 轮(75%)带着截断标记**,单轮落盘最多只剩 35 个工具块:落盘的 128 KiB 装块(`fitBlocks` 整块丢弃)比内存的 64 个更早丢东西。
- 理论上限:一个工具正文最多约 48K 字符(content 16K + 两个原始值各 16 KiB)。64 个最坏约 3.1M 字符(不含图片:content 里的图片 base64 在内存里原样保留,旧上限对它不设防)。一帧在途快照带整轮,所以这个数同时是每 150 ms 一帧的上限。

决策:
- **内存:按正文字节预算,先省略输出、再丢块**(`src/turn-events.ts`):
  - 一轮内所有工具 / 内容块的正文共用 `BODY_BUDGET_CHARS = 2M` 字符(序列化 JSON 长度,base64 也算)。超出时,按「正文最后一次变化」从旧到新处理:工具调用**省略输出**(`elidedTool`:去掉 `content` 和 `rawOutput`,`rawInput` 每个字符串截到 256、整体 1 KiB,标 `elided: true`,标题、类型、状态、时间、位置留着);内容块整块丢弃。刚变化的那一块永远不动,所以单个超大正文仍能看到。
  - 一个已被省略的调用后来又收到输出(比如很早开始、最后才结束的构建命令),它会恢复成完整的,改由别的旧调用让位。只改状态不算。没有可省的内容(无输出、输入已经很短)的调用永远不标省略。
  - `HEAVY_BLOCK_MAX` 从 64 提到 512,只用来限制「头」的个数:超过时最早的块整块丢掉。
  - 上限推算:2M 正文 + 512 个头 × (0.4K + 1 KiB 输入)≈ 0.7M,一轮约 2.7M 字符,低于旧上限的最坏 3.1M,而且图片也计入了。按实测均值 6.2K 能完整保留约 300 个调用的正文,最坏(每个 48K)也有 40 个以上,其余调用只少了输出,仍在列表里。
- **落盘:同样先省略再丢**(`src/turn-log.ts` `elideToFit`):128 KiB 一行不变(D21 的读缓存按整份日志常驻,不加大)。放不下时从最旧开始:工具调用省略输出、内容块丢弃;仍放不下再去掉已省略调用的输入;最后才走原来的整块丢弃与最终答复留头。真实数据里头约 0.4K,一行能列出约 300 个调用。
- **计数随数据走**:快照带 `omitted: { dropped, elided }`;在途帧与轮记录在有 `blocksTruncated` 时一并带 `blocksOmitted`(零表示只截了文字,各块自己有说明);落盘的计数是内存丢弃 + 落盘丢弃,以及记录里仍被省略的调用数。旧记录没有计数。
- **提示**(`src/client/turn-blocks.tsx` `omittedNotice`,`ChatDetail` 两处):
  - 放在**轮次头部**:历史轮在指令之后、计划和所有块之前;在途在计划之上。不再贴着某个块,原来历史轮的这条在底部。
  - 按计数措辞:「为控制内存和记录大小,本轮较早的 N 个工具调用只保留了标题和输入,输出已省略」/「本轮最早的 K 个步骤已省略」/ 两者合并。
  - 只截了文字时不出这条,各块已有自己的说明。
  - 没有计数的旧记录用「本轮过程较长,部分步骤已省略」,替换原来的「部分过程未保留」。
  - 被省略的工具卡可展开,看到保留的输入和一行「输出已省略」。
- 想看被省略的内容:目前没有办法找回,这一版只做到「看得出省略了哪几个调用」。要找回就得另存或放大记录,这次不做。

测试:`turn-events.spec` +4(200 个读文件调用:全部在列、完整保留的个数正好是预算 / 单个正文、被省略的恰好是最旧的且只剩头和短输入;按最后变化省略,晚到的输出恢复、只改状态不恢复、无可省的调用不标;内容块超预算丢最旧、最新的单独超预算也留下;未超预算不报),原「丢最旧」用例补计数断言;`turn-log.spec` +1 并改写 3 例(4 × 40K 只省略最旧的 1 个而不是丢掉末个;7 × 20K 全部在列;130K 的调用被省略而不是丢掉、无输出的调用不标;400 个调用先省略输出再去输入、内存丢弃计数相加、只截文字写零计数);`client.spec` +4(历史轮头部计数提示在计划与块之前;措辞四种情况与旧记录;在途提示在计划之上;被省略的卡片展开见输入与说明)。

## D76 详情页顶栏三行字体统一与在途空窗思考行(2026-12-08,1.4.1)

现象(用户两张截图):① 在途刚派工 9 秒尚未收到首块输出时,指令块下方出现裸黑字「等待会话输出…」,既不走过程行 13px 灰字体系,文案也不真实(后端已在思考,只是首块未到);② 顶栏设置行「仅此会话设置 ·claude-opus-5.5 · xhigh」中 `DisclosureRow` 标题走 13px 次阶,而 `ChatSettings` 的 `collapsedContent` 未设字阶继承 14px 正文,且 `{' · '}` 在 flex 匿名文本节点下尾部空格被吞导致 `·claude-opus-5.5` 与后方 `·` 字号/间距双双失调;③ 元信息行(`backend · N 轮 · 时间 · cwd`)同样用字符串 `·` 拼接并走 12px,与上下行不统一。

决策:
- **在途空窗与状态行**(`src/client/ChatDetail.tsx`、`src/client/locales.ts`):
  - 空窗等待态 `[data-live-waiting]` 对齐 DSH `ReasoningRow` / 过程行 24px 次阶体系(`--dsh-content-font-size-secondary` 13px、`--dsw-alias-label-tertiary` + 14px `IconThinkOutlineRegular` + 门控于 `active` 的 `TextShimmer`,守 D55/D56);文案改为真实状态 `正在思考…` / `Thinking…`。
  - 同步将 `RunningWorkspace` 顶部状态行与 `[data-live-error]` 归入同一 13px 次阶样式,移除 `liveError` 中 1.2.2 后已不存在的「折叠后重新展开」过期指引。
- **顶栏设置行**(`src/client/ChatSettings.tsx`):`仅此会话设置` 保持 `DisclosureRow` 弱色次阶标签,`currentModel` / `currentEffort` 拆为独立 `[data-settings-value]` 次阶值片段(`--dsh-content-font-size-secondary` / 24px / `--dsw-alias-label-secondary`),以 DSH 2×2 圆形点 `[data-settings-sep]`(`data-shimmer-decoration`)分隔,零 `·` 字符;图标提升为模块级常量并 `useMemo` 稳定 `collapsedContent`(D62)。
- **顶栏元信息行**(`src/client/ChatDetail.tsx`):`[data-meta]` 同步切至 `--dsh-content-font-size-secondary` 次阶与 `[data-meta-item]` + 2×2 圆形点 `[data-meta-sep]` 分隔,空闲与运行态一致,零 `·` 字符。

验证:`tests/client.spec.tsx` 更新 7 处旧 `·` 断言并新增 D76 4 例(`client.spec.tsx` 252 → 256),单次全量 `client.spec.tsx` + `main-monitor.spec.tsx` 266/266 全绿,`tsc`/`tsdown` 构建通过。

## D80 指令块去掉二次折叠,超长展开改用有界视窗(2026-12-08,1.4.2)

现象:用户截图指令块同时出现「查看指令 / 收起指令」与「展开全文 / 收起全文」两层折叠,且末尾要求(如「其余要求不变」)被第二层截断隐藏,点开一次以为只有这些内容。1.2.2 设第二层是因为当时焦点轮默认展开;1.3.1 后焦点轮指令默认收起、点开即表达看全文意图,第二层成为多余门槛。

决策(`src/client/prompt-brief.tsx`,不动 `ChatDetail.tsx`):
- **去掉第二层折叠**:删除 `showAll`、`isLongBrief`、`previewSections`、`textLinesTrimmed` 与「展开全文 / 收起全文」按钮;点「查看指令」立即渲染全部 `parsed.sections`,「收起指令」收起。保留 `clipAtBoundary` 供收起态预览使用。
- **有界滚窗兜底**:展开体 `[data-brief-body][data-brief-viewport]` 采用与 1.3.4 思考块一致的透明有界视窗(`maxHeight: 'min(360px, 45vh)'`、`overflowY: 'auto'`、`overscrollBehaviorY: 'auto'`、随滚动更新静态上下渐隐 mask `data-scroll-up`/`data-scroll-down`、仅展开时挂 `ResizeObserver`、零 `sticky` D49、零动画 D55/D56)。
- **顺查历史轮折叠卡**:1.3.1 瘦身后的历史折叠卡仅显示单行 `↗` 问题预览与单行答复预览,不套 `PromptBrief`,无二次折叠;点开历史轮后复用同一 `PromptBrief`,同步去掉第二层。

验证:变异加回第二层按钮(`data-brief-expand-full`)→ `D80` 用例 ① 必红,还原后单次全量 `tests/client.spec.tsx` + `tests/perf-d77-batch2.spec.tsx` **264/264 全绿**(`client.spec.tsx` +2 至 258),`tsc`/`tsdown` 构建通过。

## D82 `initialize` 携带 clientInfo,兼容校验 `Implementation` 的严格 agent(2026-12-08,1.4.3,PR #2 by zhangli85cn)

背景:ACP 1.x 把 `InitializeRequest.clientInfo` 标为可选,本包因此从未发送。字节跳动 `@bytedance/doubao-cli` 2.39.2 会校验整个 ACP `Implementation` 对象,缺字段直接拒绝握手:

```
-32602 Invalid params: Product name is required. Provide a non-empty clientInfo.name in initialize.
```

真机探针(2026-12-07,doubao 2.39.2,逐条只改 `clientInfo`)确认要求是 **`Implementation` 的形状**而非「name 非空」这一句文案:

| 发送的 clientInfo | 结果 |
|---|---|
| `{name}` | -32602 |
| `{name, version: null}` / `{name, version: 1}` | -32602 |
| `{name: " ", version: "1.0.0"}` | -32602 |
| `{title, version}` | -32602 |
| `{name, version: ""}` | 通过 |
| `{name, version: "1.0.0"}` | 通过 |

即 `name` 须为非空白字符串、`version` 须以字符串出现(空串可),与 ACP SDK 1.4.0 `zImplementation`(`name: z.string()`, `version: z.string()` 均为 required;ACP v2 更把 `InitializeRequest.info` 升为必填)一致。此前只能靠外部 stdio 中间层(shim)给 `initialize` 补字段才能接入豆包,多一层进程与维护面。

决策(原 PR 编号 D75,合入时因与 D75 字节预算撞号改编为 D82):
1. 新增 `src/client-info.ts`,导出 `ACP_CLIENT_INFO`(`Implementation` 类型,`name: 'dsh-acp-resume'`, `version` 取自本包 `package.json`,读取失败回落 `0.0.0` 以免读盘失败拖垮握手)。`connection.ts` 的 2 处 `initialize` 调用点(覆盖会话、probe、admin 三条路径)一律带上它。
2. `connection-codex.ts` 原本手写 `{name, version: '0.1.0'}`,改指向同一常量,消除版本号长期停滞的重复字面量。
3. **`src/run.ts` 不动**,继续遵守 D11 逐字基线与其 release preflight 机械门(`scripts/release.mjs:143`)。one-shot provider 因此仍不带 `clientInfo`;豆包这类严格后端走持久会话(池路径 `connection.ts`)即可,而 one-shot 接入严格后端留待 D11 正式修订时再摘入。

测试:`tests/mock-acp-server.ts` 增加 `MOCK_CLIENT_INFO_FILE`(记录收到的 clientInfo)与 `MOCK_REQUIRE_CLIENT_INFO`(按上表实现豆包式严格校验);`tests/connection.spec.ts` 新增 3 例——会话/probe/admin 三条路径均发 `name`+`version`、严格 agent 下能开会话、原始无 clientInfo 报文确实被 -32602 拒绝(红/绿对照)。合并审验复核了 SDK schema、全部 `initialize` 调用点、全套测试与变异对照。

## D84 工具卡展开态对齐 DSH `ToolRow`(2026-12-08,1.4.4)

现象(用户截图 1.4.0 展开 `Find files mentioning kwork-sbx` 执行工具):① 「命令」下出现灰色横向滚动条(裸 `CommandText` 默认 `white-space: pre; overflow-x: auto`),「输入」框右侧出现生硬原生竖滚条;② 「命令」标签 / 命令文本 / 「输入」标签+`JsonTree` / 「输出:」正文四套字体混排,其中工具返回的纯文本 `content` 走了 `<DetailMarkdown variant="body">`(14px 正文把长路径折成四行);③ `JsonTree` 带 Chrome DevTools 紫键(`#881391`)红值(`#c41a16`),与 DSH `ToolRow` `.ioCard` 风格不符;④ 折叠行已有命令摘要,展开体又同时叠了裸「命令」区与重复 `{ command }` 的 `rawInput` 输入格。

根因对照 DSH rc.5 `ToolRow.tsx` / `ToolRow.module.css` / `TerminalBlock.module.css`:DSH 主对话从不在工具展开态挂载裸 `CommandText` 或 `JsonTree`,而是对 shell/执行类统一走一张带 `--dsl-terminal-command-whitespace: pre-wrap` 的 `<TerminalBlock>`,对通用工具走单一 `12px/18px` 等宽字阶的两列 `.ioCard`(2 空格 `JSON.stringify` 纯文本 + 内缩圆角滚动条),且无外层 `borderLeft` 竖线。

决策(`src/client/turn-blocks.tsx`、`src/client/panel-chrome.tsx`):
- **执行类工具(`toolKind === 'execute'`)**:未含显式 `type: 'terminal'` 内容项时,把命令与纯文本 `content`(或 `rawOutput` 的 `stdout`/`stderr`/`output`,忽略纯 `exitCode`/`durationMs` 对象)合并渲染为单个 `<TerminalBlock className="acp-terminal-body">`;`.acp-terminal-body` 在 `MARKDOWN_COMPACT_CSS` 绑定 `--dsl-terminal-font: var(--dsw-font-markdown-code-block-small)`、`--dsl-terminal-line-height: 18px`、`--dsl-terminal-output-max-height: 224px`、`--dsl-terminal-gutter: 14px`、`--dsl-terminal-command-whitespace: pre-wrap`、`--dsl-terminal-line-whitespace: pre-wrap`、`margin: 0` 与 `0.5px` 边框,彻底消除横滚条。`rawInput` 仅在含非 shell 字段(`command`/`cwd`/`workdir`/`description`/`timeout*` 之外)时才额外展示剩余字段,消灭重复命令。D75 `elided: true` 且无输出时传 `background={true}` 仅显示命令横幅,避免矛盾提示「无输出」。显式 `type: 'terminal'` 项同步复用 `className="acp-terminal-body"`。
- **通用工具与纯文本输出**:移除 `ToolBody` 内的 `JsonTree`、裸 `CommandText`、`RawTextPre` 与 `toolBody` 外层 `borderLeft`;工具 `content` 中的纯文本项(`type === 'content' && block.type === 'text'`)并入 `.ioCard` 的 `OUT` 格(按 `formatIoValue` 漂亮打印合法 JSON 字符串、其余按原样等宽展示,仍严格守住 Zed 规则:有 `content` 时不回显 `rawOutput`),富内容项(`diff`/`image`/`resource`/`resource_link`/`terminal`)保持官方原语。`.ioCard` 统一走 `12px/18px` 等宽字阶、`10px` 圆角、`0.5px` 边框;`.acp-io-section` 采用标签独占首行 + 正文另起满宽的纵向栈(`padding: '10px 14px'`、`maxHeight: 150`、`overflowY: 'auto'`、`overscrollBehaviorY: 'auto'`,零 `sticky` 守 D49)并配 DSH 同款内缩圆角滚动条 CSS,使无冒号标签(`输入` / `输出`)与 JSON 首行 `{` 清晰分离;终端命令/输出与 `.ioCard` JSON/文本正文在展示层统一经 `shortenDisplayPath` 按 `cwd` 相对化并缩写 `~/`、并剥离后端冗余的 `输出:`/`Output:` 首行标题,同时通过 `TerminalBlock` 的 `copyText` 与 `.ioCard` 正文的 `title` 保留完整原文;保留 D74 失败调用红字 `OUT` 置顶于 `IN` 上方。
- **去掉全站 3px 彩色左竖条(`StatusRail` / `PanelCard.rail`)**:DSH 主对话与子代理面板均不画左侧 3px 彩色竖条,D79 去灰壳后焦点轮与运行态左侧蓝/红/橙竖条成了整页唯一重色块且与行首 `StateDot` + 文字三重冗余。移除 `panel-chrome.tsx` 的 `StatusRail` / `railStyle` / `RailState` / `RAIL_COLORS` 导出及 `PanelCard` 的 `rail` 属性(`PanelCard` 统一 `0.5px solid var(--dsw-alias-border-l2)` 四边一致),`ChatDetail` 的 `RunningWorkspace` / `FocalTurnCard` / `TurnRow` / `EventRow` 全部去掉 `StatusRail` 并统一以行首 `ChatStateDot` + 标签/`TurnErrorRow` 表达状态;`ChatsPanel` 与 `TeamSection` 卡片同步去除 `rail` 参数,状态仅由静态 `StateDot` 与标签承担。
- **永久纪律(写入 `docs/LESSONS.md`)**:1.4.0 交付时从未在真实浏览器中点开工具卡截图核验,仅凭 jsdom 属性断言放行。此后凡改动交互展开态/浮层/样式排版,必须在真实浏览器(`ego-browser` 加载真实 DSH `ui-primitives` + `design-platform.css`,416px 侧栏宽)点开截图肉眼验收并量算横滚溢出与计算字体。

验证:真实 Chromium(`ego-browser`,416px 侧栏宽度,实载 DSH `design-platform.css` + `scrollbar.css` + `ui-primitives`)四类展开工具卡(执行 grep+输出 / 通用 JSON+150px 滚动 / 失败报错置顶 / Diff)实机截图验收通过,四卡横滚溢出全为 `[]`、`.ioCard` 标签与正文计算字体完全一致(`12px/18px SF Mono`)。双组变异对照(① 去掉 `extraExecuteInput` 过滤 → `D84` ①② 必红;② 在 `ChatDetail` 加回 `3px solid` 左竖条 → `D84` ⑤ 必红)均确认有效;单次全量 `surface-d79.spec.tsx` + `panel-chrome.spec.tsx` + `client.spec.tsx` **270/270 全绿**(`client.spec.tsx` 258 → 263),另 `main-monitor.spec.tsx` + `perf-d77*.spec.tsx` 均绿,`tsc`/`tsdown` 构建通过。

## D85 右侧栏直接对话与在途插话（2026-12-08，1.5.0）

背景：右侧栏会话详情页此前仅支持查看历史、实时流与修改模型/强度，在途纠偏或结束后继续追问仍需切回主对话让主模型转达，不仅多一层延迟，还易在转述中失真。但若面板直发不走主会话的后台任务链，又会造成主模型对子代理最新状态的认知分叉。

核心原则：**谁发不重要，子会话的 owner 是谁才重要**——从面板发、从工具发，完成通知统一回 owner，不设「是否通知主会话」开关。

> **修订（2026-12-09，D89，1.7.0）**：上述「面板发的和工具发的走同一条线」精确为——**对已派工会话**（由主模型工具创建、或已绑定派工的角色）仍走同一条线（`notifyOwner` 默认 `true`，挂 owner job 通知主会话，冷会话诚实拒绝）；**用户从零通过右侧栏「新建 ACP 对话」开启的直聊**（`acpResume/start`）默认 `notifyOwner: false` 不挂 job。理由：用户直接开 ACP 对话的意图是不打扰主模型，且常在空白/未激活主会话下发起，若强挂 job 会直接撞 `JOB_OWNER_NOT_LIVE` 并在活会话上白唤醒主模型。
>
> **再修订（2026-12-09，D94，1.8.0）**：进一步精确为——**右侧栏输入框主动发新轮（非在途 steer）统一默认静默追问（`notifyOwner: false`）**，不再按「直聊 vs 已派工」出身切默认；**仅已派工（非 `direct`）会话提供「完成后同步给主会话」显式勾选（默认关、发送后复位）**，勾选时才传 `notifyOwner: true` 挂载独立 `kind: 'acp-user-chat'` 同步任务并附 `[用户主动对话·仅同步]` 标签与非派工行为边界提示（冷主会话此时诚实拒绝，不降级）。理由见 D94：DSH `tool-jobs` 无 per-job `quiet` 开关，挂 job 必在空闲主会话触发 `wakeup` 唤醒主模型；且默认静默同时打通冷会话追问并消除「挂 job 叫醒主模型误接手调度」的风险。

决策：
1. **D44 写边界守恒**：右侧栏详情页（`ChatDetailBody`）仅在 `!readOnly && currentSessionId !== undefined && chat.ownerSessionId === currentSessionId` 时于底部固定停靠区挂载输入框（零 `sticky`，守 D49）；跨会话全宽监控台 `MainMonitor` 无 seat，继续严守只读 +「回所属对话 ↗」。
2. **宿主新增 2 个写 Remote（`src/panel.ts`）**：
   - `acpResume/send(chatId, message, sessionId)`：走 `ownedChat`（D44）与 `pool.assertSendable`（D6 单飞：在途拒绝），通过 `index.ts` 动态传入的 `jobs` / `agents` getter 调 `jobs.start({ kind: 'acp-chat', owner, label: '[面板] …', run })` 复用 `runTurnAsJob`（D17），支持空闲与已释放会话自动 `session/load` 重连。job 输出首行先行写入 `[用户从右侧栏直接发送] 指令：<200 字单行截断>\n`，使主会话被完成通知唤醒时知晓触发来源与指令内容。
   - **冷会话诚实拒绝、绝不静默降级**：当 `jobs.start` 报 `JOB_OWNER_NOT_LIVE`（或 `JOB_CONTROLLER_UNAVAILABLE` / 无 `jobs` 服务）时，映射为固定安全错误码（`acp-resume/owner-not-live` / `acp-resume/job-unavailable` / `acp-resume/job-limit` / `acp-resume/chat-busy`，不回显原始错 D31）直接拒绝，前端行内提示「主会话不活跃，无法挂载后台任务；请回所属对话发送」并附「回所属对话 ↗」按钮，不静默退回无 job 直跑。
   - `acpResume/steer(chatId, message, sessionId)`：走 `ownedChat`（D44），在途时直调 `pool.steer` 跳过主模型、沿用原在途 job 通知；后端不支持 steer 或无在途轮时映射为安全错误码（`acp-resume/steer-unsupported` / `acp-resume/no-in-flight`）。
3. **steer 统一留痕（修订 D18）**：`TurnBlock` 新增 `{ kind: 'steer', text, at }` 叙事块，`TurnTimeline.recordSteer` 与 `pool.steer` 联动——**面板 steer 与工具 `acp_chat_steer` 两条路径统一记录**、实时帧立即可见、结算随 `blocks` 落盘 `turns/<chatId>.jsonl`（不改 `registry.json`，D6 不变）；`TurnBlocks` 将 `steer` 视为叙事断点，不被过程组折掉，行内标注「用户插话」。
4. **输入框分态与旧宿主兼容**：`PanelChat` 补齐 `steer?: 'supported' | 'unsupported' | 'unknown'`（含 `snapshot-equal.ts`）；空闲（对话）、已释放（自动重连对话）、在途支持（插话）、在途不支持（禁用 + 提示）、提交中（锁定防双发）；旧宿主缺 `send`/`steer` 时沿用 D44 `HostReloadRequired` 提示重启 DSH。`src/run.ts` 不动。

## D86 监控台顶栏设置链样式对齐与设置入口自动展开定位（2026-12-08，同进 1.5.0）

背景：监控台顶栏「插件设置 ↗」与右栏「回所属对话 ↗」视觉偏硬（带框方块按钮）；更关键的是，DSH `pluginNavigation.openBundle(packageName)` 仅接受包名、不提供锚点参数，用户从监控台「插件设置 ↗」或右侧栏「前往插件设置 ↗」跳入插件详情页时落到顶部 README，而下方两段配置按 1.3.2 默认收起，难以一眼找到设置。

决策：
1. **顶栏动作统一扁平 ghost 文字链（`src/client/MainMonitor.tsx`）**：左列「插件设置 ↗」与右栏「回所属对话 ↗」统一改用无边框 `variant="ghost"` 轻文字链（`height: 24px`、`padding: 0 6px`、次级文字色、零边框/阴影），对齐 DSH 顶栏动作风格。
2. **两个入口两种意图，一次消费不污染（`src/client/ProfileSettings.tsx`）**：
   - 从左侧「插件」图标直接进入详情页：沿用 1.3.2，两段配置默认收起，首屏优先展示组件/版本/README。
   - 从监控台「插件设置 ↗」或右侧栏「前往插件设置 ↗」点击进入：`openPluginBundleSettings` 调用 `openBundle('dsh-acp-resume')` 前写入一次性聚焦标记（内存旗标 + `sessionStorage['dsh-acp-resume/focus-settings']` + 同窗口 `CustomEvent/Event`），`BundleConfig` 挂载或收到事件时立即消费并清除，自动展开「ACP 会话配置」并 `scrollIntoView({ block: 'start', behavior: 'auto' })`（同步 + 一帧 rAF 兼容异步 README 撑高，无平滑动画守 D55/D56；旧宿主/无 `scrollIntoView` 或禁用 `sessionStorage` 时安全降级不报错）。
3. **补完：插件设置页收起摘要与侧栏次阶信息行字阶/分隔符统一（2026-12-08，1.5.1）**：
   - 1.5.0 遗漏了插件详情页两段 `DisclosureRow` 收起摘要（`ProfileSettings.tsx` 仍用 `' · '` 字符拼接且未设字阶，继承 14px 正文与 13px 标题混作一层）。
   - 在 `src/client/panel-chrome.tsx` 抽取共享原语 `MetaDot`（2×2 圆形点 + `data-shimmer-decoration`）、`SECONDARY_ROW_TEXT_STYLE`（`--dsh-content-font-size-secondary` / 24px 行高轴）与 `GHOST_LINK_STYLE`，`ChatSettings`、`ProfileSettings`、`ChatsPanel`、`MainMonitor` 统一复用、零复制。
   - `ProfileSettings` 挂载 `MarkdownCompactStyle` 并为两段标题挂 `titleClassName="acp-config-title"`（`label-secondary` + `font-weight: 500`），摘要项走次阶 13px + `label-tertiary` + `MetaDot`，`summarizeMain` / `summarizeDispatcher` 改回字符串数组。
   - 顺手清查侧栏 `ChatsPanel` 同类 `' · '` 与非次阶摘要：顶栏 `[data-count="states"]`、后端状态收起摘要、底部「已释放 (N)」展开行全部切换次阶 13px + `MetaDot`（`DisclosureRow` 保留 flex 零宽空格以维持无障碍可读名）；后端状态底栏「前往插件设置 ↗」复用 `GHOST_LINK_STYLE`。`TeamSection` 团队切换器走官方 `Menu` 纯字符串 `label` 不适用 JSX 圆点，保持不变。


## D87 三端统一百分比上下文条与 Kiro `_meta.kiro` 接入（2026-12-08，1.5.1）

### 事实查证（实抓线协议 + 真实轮日志统计）

对本机 `~/.dsh/storages/acp-resume/turns/*.jsonl` 按 D58 上线时间点（`2026-12-07 11:20:55`）前后分段统计，并对三个真实 CLI 实抓 JSON-RPC 原始流：

| 后端 | D58 后带 usage 轮数 | 线协议来源 | 关键事实 |
|---|---|---|---|
| `agy` (`1.5.20`) | 131 / 131 (100%) | 标准 ACP `usage_update` | `{ used, size }`（如 `{used: 11252, size: 1048576}`）；此前全量 17.6% 仅因 D58 前旧日志不含 `usage` |
| `codex` (`0.170.0`) | 27 / 27 (100%) | Codex 私有 `thread/tokenUsage/updated` | `last.totalTokens` + `modelContextWindow`（如 `25530 / 828400`）；此前 3.5% 同因 D58 前旧日志 |
| `kiro-cli` (`3.9.0` V3) | 0 / 83 (0%) | 私有 `session_info_update._meta.kiro` | **从不发标准 `usage_update`**；改为经 `session_info_update._meta.kiro`（`kind: "context_usage"`）发 `usagePercentage`（如 `0.9`、`1.3926`）与 `summarizationThreshold`（`80`），且 `summarizationThreshold` 在 `session/new` 后与 `session/prompt` 结束后下发、轮内帧往往省略 |

### 决策

1. **数据层保持 D58「只存原始协议值，绝不伪造 token 数」（`src/turn-events.ts`、`src/connection.ts`、`src/connection-codex.ts`）**：
   - `TurnUsage` 扩为判别联合：
     - `{ kind?: 'tokens', used, size, included?, remaining?, cost? }`（`kind` 可选以无缝兼容 D87 之前落盘的 158 条无 `kind` 旧记录；新产出统一写 `kind: 'tokens'`）。
     - `{ kind: 'percent', usedPercent, threshold?, cost? }`（`usedPercent` 为 `0–100` 原始百分比，不做反向折算或假造 token 总量）。
   - `TurnEvent` 的 `usage` 分支由扁平交叉类型改为 `{ kind: 'usage'; seq: number; usage: TurnUsage }`，避免两层 `kind` 键冲突，与 `{ kind: 'plan'; seq; plan }` 对称。
   - `connection.ts` 新增 `kiroContextUsage` 解析 `session_info_update._meta.kiro`（仅认 `kind === 'context_usage'`，其余 `_meta.kiro` 继续按 `info` 处理，不误吞标题更新）；确认 `validateSessionUpdate` 与 ACP SDK `zod.gen.js` 均原样透传 `_meta`。连接实例在 `observeSessionInfo` 中记录会话级 `kiroCompactionThreshold`（同时在 `remoteSessionId === undefined || params.sessionId === remoteSessionId` 时捕获，消除 `session/new` 同包突发的时序竞态），轮内 `context_usage` 帧省略 `summarizationThreshold` 时自动附带该阈值。
2. **展示层全面对齐 DSH rc.5 `ContextMeter`（`src/client/turn-status.tsx`、`src/client/locales.ts`）**：
   - 核实 DSH 官方 `ui-conversation/src/client/skeleton/ContextMeter.tsx` 与 `locales.ts:70,469`：官方只展示**已用百分比**单数字（中文 `上下文已用 {percent}%` / 英文 `{percent}% of context used`），4px 圆角条从左到右按已用比例填充，无反向「剩 xx%」文案。
   - `UsageBar` 三端统一改按已用百分比渲染：`0` 与 `>=10%` 取整（与 `ContextMeter` 一致），`0 < p < 10%` 保留 1 位小数（兼顾 1M 窗口早期轮次可辨性）；悬停 `title` 保留 `tokens` 模式的原始 `used / size` 计数及费用。
   - 仅在携带合法 `threshold`（`0 < t < 100`，如 Kiro 的 `80`）时，在进度条对应百分比处绘制 1.5px 竖向刻度（`data-usage-threshold`，悬停提示「到 80% 自动压缩」/「Auto-compacts at 80%」），并在 `rawPercent >= threshold`（无阈值时仍沿用 `>= 85%`）切换警告色；Codex / agy 无阈值则不画刻度。零动画，守 D55/D56。

### 验证

- 真实 Chromium（`ego-browser`，416px 侧栏宽，实载 DSH `design-platform.css` + `ui-primitives`）完成 `agy` / `codex` / `kiro` 三端全状态截图肉眼验收（低占比 / 中占比 / 警告态 / 英文态 / 旧无 `kind` 记录 / Kiro 80% 阈值刻度）。
- 变异对照：临时禁用 `connection.ts` 的 `kiroContextUsage`（直接返回 `undefined`），D87 Kiro `_meta` 集成测试必红（`kind: 'info'` 而非 `kind: 'usage'`）；恢复后转绿。
- 受影响 9 个 spec 文件单次运行：`live-buffer.spec.ts` (5/5)、`turn-events.spec.ts` (27/27)、`turn-status.spec.tsx` (11/11)、`perf-d77-batch2.spec.tsx` (6/6)、`main-monitor.spec.tsx` (13/13)、`panel.spec.ts` (37/37)、`client.spec.tsx` (263/263)、`connection.spec.ts` (73/73) 一次性全绿；`connection-codex.spec.ts` 首轮 51/52（仅 1 处测试断言漏补 `kind: 'tokens'`），补齐后该单测定向验证通过。`tsc` + `tsdown` + `tsc client` 零错误。

## D88 全站清除渲染态 `' · '` 与裸像素字号 + CI 静态守卫（2026-12-08，1.5.2）

背景：列表页（1.3.0）、单会话设置行（D76）、插件详情摘要（D86）与底部「已释放 (N) · 展开」先后四次因手写 `' · '` 拼接或硬编码字号出现字体/层次不一致，全靠截图返工。

决策：
1. **DSH 字阶核查与共享 token 阶梯（`src/client/panel-chrome.tsx`）**：
   - 查清 DSH `packages/client/ui-theme/src/styles/gradient-shadow-text.css`：官方仅定义 `--dsh-content-font-size`（14px）、`--dsh-content-font-size-secondary`（13px）与 `--dsw-font-markdown-small-font-size`（12px），无 `--dsh-content-font-size-tertiary`。
   - 统一在 `panel-chrome.tsx` 导出 `FONT_SIZE_BODY` / `FONT_SIZE_SECONDARY` / `FONT_SIZE_SMALL` / `FONT_SIZE_MICRO`（`calc(var(--dsh-content-font-size-secondary, 13px) - 2px)`，沿用 `turn-blocks.tsx` 既有写法）及 `SECONDARY_ROW_TEXT_STYLE` / `SECONDARY_INLINE_TEXT_STYLE` / `DISCLOSURE_TITLE_CLASS` / `META_DOT_INLINE_STYLE`，全 `src/client/*.tsx` 消除所有裸数字 `fontSize`。
   - 信息主行（`PlanPanel` 折叠进度、`MainMonitor` 顶栏摘要、卡片主名等）归次阶 13px；有意的 12px 弱标注（`sectionCount`、`id`、表单控件、提示、时间）走 `FONT_SIZE_SMALL`；11px 微标注（徽标、代码片段、辅助计数）走 `FONT_SIZE_MICRO`。
2. **渲染态 `' · '` 一次清零**：
   - 全部渲染态中点拼接改为共享 `<MetaDot />`：`ChatsPanel`（D28 额度行保留原「剩 X%」文案、工作流运行行与无成员步骤）、`MainMonitor`（顶栏统计拆 `monitorRunning` + `monitorTotal`、分组计数、底部「已释放 (N)」补齐两层标题与圆点副文）、`TeamSection`（实查官方 `MenuItem.label` 为 `ReactNode`，团队切换器下拉项一并改用 `<MetaDot />`）、`turn-status.tsx`（`PlanPanel` 进度摘要并去重 `planSep`）、`ChatDetail`（过程总控、截断提示、重连事件行并去重 `metaSep`）、`ChatSettings`（未提供提示）、`ProfileSettings`（字段帮助说明）、`turn-blocks.tsx`（`ProcessGroupRow` 实时活动行拆为 `title` + `collapsedContent` 省略详情并去重 `styles.sep`）。
   - 仅原生 HTML `title` / `aria-label` 与纯字符串 `formatTurnTime` 保留纯文本 `' · '` 并加 `// lint-allow: plain-text-dot` 显式豁免。
   - `ChatsPanel`（后端状态/近期工作流/已释放）、`MainMonitor`（已释放）、`TeamSection`（空闲角色）统一为 `DisclosureRow` 挂 `titleClassName={DISCLOSURE_TITLE_CLASS}`，与 D86 插件配置两层标题一致。
3. **静态 lint 守卫入 CI（`scripts/check-client-style.mjs`）**：
   - 零外部依赖 ESM 脚本检查 `no-middle-dot-join` 与 `no-raw-font-size`，接入 `package.json`（`check:client-style`、`prepack`）与 `.github/workflows/ci.yml`，并配 `tests/check-client-style.spec.ts` 单测。

## D90 角色实例并行（`instance` 参数，2026-12-08，1.6.0）

**背景**：同一主会话跨项目派工时，D27 的 `(owner, team, role)` 单绑定叠加 D64 的 `cwd` 冲突保护，导致同一个角色（如 `reviewer`）无法同时在项目 A 与项目 B 并行工作——要么先释放旧会话丢掉上下文，要么改用无角色约束的自由会话。

**三条用户定案**：
1. **独立 `instance` 参数**（拒绝 `role#instance` 复合字符串）：`acp_chat_send` / `steer` / `stop` / `close` 在 `roles` 开启时新增可选 `instance?: string`（校验复用 `NAME_PATTERN` `/^[\p{L}\p{N}_-]{1,32}$/u`，仅配 `role` 使用，配 `chatId` 报错）。省略或空串指向默认实例，单实例用法零变化。
2. **本版不含运行时 `backend` 覆盖**：多实例复用同一角色蓝图的 `backend` 与 `seeding`，配合 D64 `cwd` 区分工作目录，避免跨后端组合导致蓝图失真与 UI 复杂度膨胀。
3. **待命卡收敛规则**：同一角色在当前团队下只要已有**任意实例**（默认或命名，无论运行置顶、活跃还是已释放），`TeamSection` 均不再为该角色生成未派待命卡。

**实现要点**：
- **花名册与池（`src/roster.ts` / `src/team-config.ts` / `src/team-view.ts` / `src/pool.ts`）**：
  - `RosterEntry` 新增可选 `instance?: string`（D6 加法兼容，`version: 1`），默认实例写盘省略，旧单实例 `registry.json` 读写逐字节不变。
  - `Roster` 的 `resolve` / `register` / `remove` 与池的单飞锁 `roleKey` 均扩为 `(ownerSessionId, team, role, instance)`；`bindingOf` 与 `projectChatTeamView` 投影内存 `instance?` 到 `PooledChatInfo`。
  - D64 `roleCwd` 按实例生效；默认实例目录冲突报错保留原前半句并在末尾追加 `(or pass instance to open a separate instance)`；命名实例新建会话的 `label` 记为 `${role}/${instance}` 以便纯文本页签区分。
- **工具层（`src/tools.ts`）**：`send` / `steer` / `stop` / `close` 统一通过 `targetOf` 校验 `instance`（禁止与 `chatId` 混用、校验 `NAME_PATTERN`）；`list` 在 `role` 列输出 `<role> (instance <name>)`；`SEND_OUTPUT` 与 `DispatchCardMeta` 透出 `instance`，后台任务标签为 `role/instance`（非默认团队 `[team] role/instance`）。`acp_workflow` 暂不动，继续使用默认实例。
- **客户端视图（`src/client/*`）**：
  - 抽出零依赖 `src/client/meta-dot.tsx`（`panel-chrome.tsx` 原样重导出），供轻量入口 `tool-view.tsx` 与侧栏/监控台共享同一 `<MetaDot />` 2×2 圆点与 `META_DOT_COMPACT_STYLE`（守 D88 静态 lint，渲染态零 `' · '`）。
  - `TeamSection`（`TeamRoleCard`）、`ChatsPanel`（已释放角色徽标，同时把 `releasedTeamChats` 角色并入待命卡过滤集合落实规则 ③）、`MainMonitor`、`ChatDetail` 标题与 `AcpToolView` 派工卡在存在 `instance` 时统一渲染 `role` + `<MetaDot />` + `instance`；`snapshot-equal.ts` 纳入 `chat.instance` 比较守 D62。


## D89 右侧栏顶部页签直接开 ACP 对话（方案 C+，2026-12-09，1.7.0）

**背景**：用户希望在右侧栏顶部页签直接发起 ACP 对话，借助右侧栏现有 IDE 页签能力（多开、分屏、浮窗、一键全屏、结构化过程块与上下文进度条）直接与 ACP 后端对话，而不必经过主模型转述或触发主模型推理。经核查 DSH rc.5 `slot-catalog` 与 `ui-sidebar-right` 源码：右侧栏顶部 `+` 按钮硬绑定到 Guide 引导页，原生扩展入口是 `sidebarRightTabs.register({ guide })` + `sidebar.right.tab.guide.entry`（官方 `TerminalGuide` 同款分裂卡：主点开默认，下拉 `▾` 选目标后 `replaceTab: true`）；同时发现若完全沿用 D85 强挂 owner job，空白/未激活主会话会在 `jobs.start` 上直接撞 `JOB_OWNER_NOT_LIVE`，活主会话也会每次白唤醒主模型。

**用户定案（方案 C+）**：① 入口落在右侧栏顶部页签（`+` 引导页卡 + `ChatsPanel` 顶栏 `[+]`）；② 直聊默认不通知主模型，同时保留 `ownerSessionId = currentSessionId`（零新概念，复用 D44 / 工作区 `cwd` / 列表与监控台归属 / D48 `ChatSettings` / D6 `registry.json` 格式不变）。

**实现要点**：
- **宿主（`src/panel.ts`、`src/pool.ts`）**：
  - 新增 `@Remote start(sessionId?, options?: { backend?, role? })`：严守 D44 `requireSessionId`，校验参数（拒绝同时传 `backend` 和 `role`），读取 `workspaceDirFor(owner)`（独立直聊在无工作区时回落 `process.cwd()`，按角色启动缺工作区返回 `acp-resume/workspace-required`），调用 `pool.start` 或 `pool.startForRole`（传活会话 `permissionResolver`）。新建会话记入内存集合 `directChats`（不落盘 `registry.json`，守 D6；`purge` 时清理），并在 `list()` / `turns()` 投影内存可选字段 `direct?: true`；已派工角色经 `start({ role })` 重开时保持 D85 属性不转为直聊。失败统一经 `mapStartError` 映射为 D31 安全错误码（不回显原始错误）。
  > **修订(2026-12-09,D93,1.7.1)**:「`directChats` 内存集合、不落盘」改为注册表条目可选字段 `direct: true`(内存集合在 DSH 重启或面板服务重建后丢失,直聊随即退回已派工语义);无工作区时回落 `os.homedir()`,不再用 `process.cwd()`(桌面版宿主进程目录是 `~/.dsh/profiles/desktop`)。详见 D93。
  - 扩展 `@Remote send(chatId, message, sessionId?, notifyOwner?)`：仍过 D44 `ownedChat` 与 D6 `assertSendable` 单飞守卫；`shouldNotify = notifyOwner ?? !this.directChats.has(id)`——**直聊默认 `false`** 直调 `pool.send`（不触碰 `jobs.start`，空白/冷主会话可聊；`permission: ask` 在活会话仍桥接 `permissionResolverFor(owner)`，冷会话 fail-closed；服务销毁时中止在途直聊控制器）；**D85 已派工会话默认 `true`** 行为零变化（同步修订 D85）。
- **客户端（`src/client/DirectChatLauncher.tsx`、`index.ts`、`ChatsPanel.tsx`、`ChatDetail.tsx`、`MainMonitor.tsx`、`chats-source.ts`、`face.ts`、`snapshot-equal.ts`、`locales.ts`）**：
  - 注册 `DIRECT_CHAT_ID`（`dsh-acp-resume/direct`，`kind: 'acp-resume.direct'`，`multiple: true`）到 `sidebarRightTabs`、`sidebar.right.tab.guide.entry`（`DirectChatGuideEntry`）与兜底 `sidebar.right.pane.tab`（`DirectChatTabStarter`，兼容从 Guide「更多」菜单打开）。
  - 共享 `buildDirectChatMenuEntries` + `unprovisionedRolesOf`：展示 `BackendStatusSource` 中 `readiness === 'ready'` 的后端（默认后端置顶并标「默认」）及当前激活团队下未绑定的空闲角色；`ChatsPanel` 顶栏 `↻` 旁挂载复用同一菜单的 `DirectChatTopbarButton`（`[+]`）。
  - `ChatDetailBody` 对 `chat.direct === true` 在提交时传 `notifyOwner = false`（已派工会话维持原 2 参调用兼容 D85）并显示直聊提示文案；详情页顶栏、`ChatsPanel` 卡片与 `MainMonitor` 列表行对 `chat.direct === true` 显示轻量化中性 `Tag`「直聊」（`snapshot-equal.ts` 纳入 `chat.direct` 比较守 D62）。新文案与组件全量通过 D88 `check-client-style.mjs`（零 `' · '`、零裸数字 `fontSize`）。`src/run.ts` 与 `registry.json` 格式零改动。

**验证**：
- 三组变异对照全确认必红：① `panel.ts` 直聊误挂 job（`shouldNotify = notifyOwner ?? true`）→ `d89-direct-chat-host.spec.ts` 直聊用例必红（`owner session is not live`）；② D85 路径默认变 `false`（`shouldNotify = notifyOwner ?? false`）→ D85 守卫用例必红（`jobId` 为 `undefined`）；③ `start` 绕过 `requireSessionId` → D44 守卫用例必红（未抛 `RemoteError`）。
- 受影响 8 个 spec 文件单次运行：`d85-composer.spec.tsx` (4/4)、`d89-direct-chat-client.spec.tsx` (6/6)、`perf-d77-batch2.spec.tsx` (6/6)、`main-monitor.spec.tsx` (13/13)、`d85-panel-chat.spec.ts` (7/7)、`panel.spec.ts` (37/37)、`client.spec.tsx` (263/263) 一次性全绿；`d89-direct-chat-host.spec.ts` 修正 3 处测试夹具（`sessions` 数组形态、无 `systemPrompt` 轮次计数、`MOCK_PERMISSION` + 嵌套 `outcome`）后定向复跑全绿。
- 真实 Chromium（`ego-browser`，416px 侧栏宽，实载 DSH CSS + `ui-primitives`）完成 4 场景截图目视验收（引导卡 + 下拉、顶栏 `[+]` + 直聊卡、空白主会话 0 轮直聊详情页、空白主会话发消息成功 `jobs=0 / notifyOwner=false` 零横滚溢出）。`check-client-style.mjs`、`tsc`、`tsdown`、`tsc client` 全绿。
## D91 Codex MCP 授权请求（`mcpServer/elicitation/request`）适配与 `approvalPolicy` 提示（2026-12-09，1.6.1）

**根因与协议核查（Codex CLI 0.170.0 `codex app-server generate-ts` / `generate-json-schema` + DSH `cua-mcp`）**：
1. **Codex 0.170.0 `ServerRequest` 全集（10 个方法）**：
   - `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`（既有 3 项，注：核查发现 Codex 0.170.0 中 `item/permissions/requestApproval` 的响应 schema 已改为 `{ permissions, scope }`，留待单独核验修复，本条不扩大范围；2026-12-09 已由 D92 实抓核验并修复）。
   - `mcpServer/elicitation/request`：**此前未接入，走兜底回 `-32601 Method not found`**，导致 `approvalPolicy: on-request` 下 Computer Use 等 MCP 应用授权无法弹出。
   - 其余 6 项（`item/tool/requestUserInput`、`item/tool/call`、`account/chatgptAuthTokens/refresh`、`attestation/generate`、legacy v1 `applyPatchApproval` / `execCommandApproval`）仅在实验特性/动态工具/外部 token/显式 capability 开关下才会下发，当前无需接入。Codex 0.170.0 无 `mcpServer/roots/*` 服务端请求。
2. **线协议差异（不能直接回 `{ decision }`）**：
   - 请求参数 `McpServerElicitationRequestParams` 含 `threadId`、`turnId: string | null`、`serverName`、`mode`（`'form' | 'openai/form' | 'openaiForm' | 'url'`）、`message`、`_meta`，form 模式附 `requestedSchema`，url 模式附 `url` / `elicitationId`。
   - 响应体 `McpServerElicitationRequestResponse` 要求 `{ action: 'accept' | 'decline' | 'cancel', content: JsonValue | null, _meta: JsonValue | null }`（不是 `{ decision }`）。
   - 两种真实 Computer Use 载荷：Codex 内置 MCP 工具审批发空表单 `{ properties: {} }`（`_meta.codex_approval_kind: 'mcp_tool_call'`）；DSH `cua-mcp` 发单选枚举表单 `{ properties: { decision: { type: 'string', enum: ['Allow for this session', 'Deny', 'Always allow'] } }, required: ['decision'] }` 且在 `accept` 时强制校验 `content.decision`。
3. **不扩 D25 ask 桥，复用既有单选 `userQuestionPermissionResolver`**：
   - `APPROVAL_METHOD` 纳入 `mcpServer/elicitation/request`；新增 `resolveCodexApprovalResponse` 统一在 `connection-codex.ts` 返回精确 JSON-RPC `result`（`{ decision }` 或 `{ action, content, _meta }`），保留 `resolveCodexApproval` 签名兼容。
   - 空表单确认：`allow` → `{ action: 'accept', content: {}, _meta: null }`，`reject` → `decline`，`ask` → 弹窗单选（Allow / Reject / Cancel）。
   - 单选枚举表单（支持 MCP 2025-11-25 全部三种 enum 变体：`enum`、`enum+enumNames`、`oneOf[{const,title}]`，上限 20 项）：`ask` 直接将各选项映射为 `choice:i`，选中后回填 `{ action: 'accept', content: { [field]: value }, _meta: null }`；`allow` 仅在有合法 schema `default` 时自动接受，无默认则 fail-closed 回 `decline`（不盲猜选项语义）。
   - 单布尔确认与全必填带默认值的表单同样支持；自由文本/数字/多字段无默认值表单无法通过单选桥填写，统一 fail-closed 回 `decline`（不回 `-32601`、不伪造 `content`）。
   - `mode: 'url'`：`allow` 永不代为确认（fail-closed 回 `decline`）；`ask` 仅展示经校验的 `http:`/`https:` URL（过滤 `javascript:` 等方案），接受回 `{ action: 'accept', content: null, _meta: null }`。
   - 严格遵守 D31：展示文案仅提取限长的 `serverName` / `_meta.tool_title` / `message` / 安全 URL，不回显原始 `_meta` 或完整载荷。
4. **`approvalPolicy: never` 提示**：自动发现 Codex 后端卡片文案（`backendAutomaticReady`）、自动发现 Codex 后端描述（`src/index.ts`）与 `README.md` / `README.en.md` 均明确说明 `approvalPolicy: never` 会使 Codex 直接拒绝 MCP 应用授权，需要交互授权请为命名 Codex 后端配置 `approvalPolicy: on-request` 与 `permission: ask`。

## D92 Codex `item/permissions/requestApproval` 回复改为 `{ permissions, scope }`(2026-12-09,1.7.1)

D91 核查时记下:本机 `codex-cli 0.170.0` 的 `generate-ts` 中这个请求的回复是 `PermissionsRequestApprovalResponse`,不是 `{ decision }`。D92 实抓核验后修复。

**协议定义**(`codex app-server generate-ts`,0.170.0):
- 请求 `PermissionsRequestApprovalParams`:`{ threadId, turnId, itemId, environmentId: string | null, startedAtMs, cwd, reason: string | null, permissions: RequestPermissionProfile }`,其中 `RequestPermissionProfile = { network: { enabled: boolean | null } | null, fileSystem: { read, write, globScanMaxDepth?, entries? } | null }`。**没有** `availableDecisions`。
- 回复 `PermissionsRequestApprovalResponse`:`{ permissions: GrantedPermissionProfile, scope: 'turn' | 'session', strictAutoReview?: boolean }`;`permissions` 与 `scope` 必填,`GrantedPermissionProfile = { network?, fileSystem? }`。没有 decline / cancel:拒绝就是授予空集。
- `item/commandExecution/requestApproval` / `item/fileChange/requestApproval` 的回复仍是 `{ decision }`(`CommandExecutionApprovalDecision` / `FileChangeApprovalDecision`,取值含 `accept` / `acceptForSession` / `decline` / `cancel`,命令另有两种对象形式),我们只发 `accept` / `decline` / `cancel`,**未变,不改**。

**实抓**(`/tmp/d92/probe.mjs`,真实 0.170.0 `app-server --enable request_permissions_tool`,让模型调一次 `request_permissions` 请求网络权限):
- 触发条件:只有开了 `request_permissions_tool`(0.170.0 标为 under development,默认关)或 `exec_permission_approvals` 时,模型才有这个工具;我们启动 Codex 不开这些开关,所以生产中目前不会收到这个请求。实收参数 `permissions: { network: { enabled: true }, fileSystem: null }`。
- 回旧形状 `{ decision: 'accept' }`:Codex stderr 打 `ERROR codex_app_server::bespoke_event_handling: failed to deserialize PermissionsRequestApprovalResponse: missing field \`permissions\``,然后**按空授予处理**,工具返回 `{"permissions":{"network":null,"file_system":null},"scope":"turn"}`,轮照常完成。也就是:我们回「允许」,实际被当成拒绝,而且没有任何报错到达我们这侧。
- 回 `{ permissions: { network: { enabled: true } }, scope: 'turn' }`:无错误,工具返回 `network: { enabled: true }`(已授予)。
- 回 `{ permissions: {}, scope: 'turn' }`:无错误,工具返回空授予。

**对照**:DSH 官方 checkout(`ff6db9df`,rc.3)有 `packages/subagent/subagent-codex`(依赖 `@openai/codex 0.153.4`,安装版 App 里没有这个包),`src/wire.ts` 对这个请求一律回 `{ permissions: {}, scope: 'turn' }`。说明这个形状至少从 0.153.4 起就如此,D25 的 `{ decision }` 一开始就是错的。

**修复**(`src/codex-approval.ts`):
- `resolveCodexApprovalResponse` 对 permissions 请求返回 `{ permissions, scope: 'turn' }`:判定为 accept 时授予**恰好请求的** `network` / `fileSystem`(只取对象值,畸形请求不授予);其余(reject、ask 选拒绝、无桥、轮外、解析失败)都授予空集。范围固定 `turn`,不给 `session`,不设 `strictAutoReview`。
- ask 桥对 permissions 只给「Allow for this turn」与「Reject」两项:这个回复没法取消整轮,不再显示「Cancel the whole turn」。
- 命令 / 文件改动维持 `{ decision }`;MCP elicitation 维持 D91 的形状。
- `tests/mock-codex-server.ts` 的 permissions 分支改为按实抓的请求参数发送,并像 Codex 一样严格读回复(缺 `permissions` 记 `error failed to deserialize…` 且不授予,轮照常继续)。

测试:`connection-codex.spec` 净增 3 例(allow 授予所请求的 / reject 授予空集;ask 下接受、拒绝、选未提供的 cancel、无桥四种;选项只有两项;只取对象值、畸形与轮外不授予、命令与文件回复仍是 `{ decision }`)。变异:permissions 回复改回 `{ decision }` → 两例红;accept 也授予空集 → 两例红。

## D93 顶栏直聊(D89)审计:直聊标记落盘、无工作区回落家目录、改设置时拒发、引导卡不空转轮询、起始页签单次启动(2026-12-09,1.7.1)

**审计方法**:kiro 未参与 D89,按"用户承诺是否在所有生命周期里成立"审实现侧(进程、数据、签名),按"界面不可见时是否仍在花宿主调用"审 CPU 侧;每个疑点先在源码或官方 rc.5 源码(`git show dsh-v0.2.2-rc.5:<path>`,checkout 本身仍在 pin)里找到机制,再用测试复现。UX 侧只审不改,建议清单交 agy(`/tmp/acp-ext-design/D93-UX-NOTES.md`)。

**确认的缺陷与修复**:
1. **直聊标记只在内存,重启后失效**(实现侧,高)。D89 把直聊记在面板服务的内存集合里。DSH 重启或任何触发池重建的非热更配置变更后集合清空,`send` 的缺省 `notifyOwner` 退回 `true`:冷/空白主会话里侧栏发消息报「主会话未运行」(复现:变异 `isDirect → false` 后 `acp-resume/owner-not-live`),活主会话里则挂 job 唤醒主模型,正好违背 D89 的承诺;「直聊」徽标与输入框提示也一并消失。修复:注册表条目加可选字段 `direct: true`(与 `label`/`title`/`ownerSessionId` 等既有可选字段同一演进方式;旧注册表不带即已派工语义,旧版本读到会经 `{...entry}` 原样保留)。后端直聊在创建会话的同一次原子写里带上(`PoolStartOptions.direct`),按角色直聊在 `startForRole` 后用 `pool.markDirect` 补写;`listChats` 投影 `direct`,`send` 读 `pool.isDirect`;`purge` 删条目即清除。面板的 `directChats` 集合删除。
2. **无工作区时在宿主进程目录启动后端**(实现侧,低频、后果重)。`start` 在 `workspaceDirFor` 返回空(宿主查不到该会话)时用 `process.cwd()`;实测桌面版宿主进程 cwd 为 `~/.dsh/profiles/desktop`(`lsof -d cwd`),里面是 DSH 的 `cordis.patch.yml`、插件 `package.json`/`pnpm-lock.yaml`。带写权限的后端在这里执行安装或改文件会直接改到 DSH 配置。`src/index.ts` 的 `sessionWorkingDirectoryById` 头注本就写明「绝不回落 `process.cwd()`」。修复:回落 `os.homedir()`。
3. **改会话设置期间的直聊发送被吞**(实现侧,低)。直聊路径不等待 `pool.send`;`assertSendable` 不查 `changing`,而 `pool.send` 在设置变更中会立即拒绝,拒绝被 `.catch` 吃掉,不写轮日志。结果是面板回 `{ direct: true }`、输入框清空、消息消失(复现:变异后 `promise resolved "{ direct: true }"`)。修复:`assertSendable` 与 `send` 同样拒绝 `changing`,面板据此回 `gateway/bad-request`,草稿保留。工具与 D85 路径因此在挂 job 前就拒绝,报错文本与原先 job 里的相同。
4. **引导卡菜单关着也在轮询**(CPU 侧,中)。`DirectChatGuideEntry` 挂载即订阅 `ChatsSource.forSession`(每轮 `list`+`usage`+`teamState`(读工作区团队文件)+`presetStatus`)和 `BackendStatusSource`(`backends`),而 rc.5 dockkit 在侧栏折叠时仍渲染所选页签正文(`visited && (retained || (active && selected))`,不看 `expanded`)。引导页停在侧栏里(包括折叠时)就一直轮询:实测 10 分钟空闲 5 类方法各 23 次,共 115 次宿主调用;D89 之前引导页对本插件是零调用。官方 `TerminalGuide` 只在菜单打开时加载。修复:两个数据源只在菜单打开时订阅,关闭即退订(10 分钟 0 次)。主点击按默认后端启动,本不需要这两份数据。
5. **起始页签正文重挂载会再起一个会话**(实现侧,中低)。`DirectChatTabStarter` 挂载即 `start`;rc.5 在会话切走时卸载正文(`active` 为假),切回再挂载就会再调一次 `start`,前一次的结果被丢弃,留下一个多余的进程和一条空直聊。`t` 变化(切语言)也会重跑。修复:按页签记录的生命期信号(`tab.signal`,rc.5 `TabDomain` 每条记录一个、记录消失才 abort)在模块级 `WeakMap` 里记住进行中的启动,重挂载复用;成功由挂载着的正文打开后删除,失败即删除(重试或下次挂载重新启动);effect 只依赖 `attempt` 与记录。

**核查后不是缺陷**:
- **引导页会不会出两张卡**:`sidebar.right.tab.guide.entry` 是 keyed 插槽,`GuideBody` 每个 guide 条目按 `entryKey: providerId` 渲染一格;本插件的 `dsh-acp-resume/direct` 只声明一个 guide 条目,故只有一张卡。兜底 `sidebar.right.pane.tab` 只在打开该页签时渲染,不在引导页出现;宿主没有 guide.entry 插槽时显示官方默认卡,同样一张。
- **旧客户端 3 参 `send` 会不会错位**:Gateway 按参数线名取值(`descriptor.parameters.map(p => args[p.wire])`),客户端发具名对象;`callPanel` 在 `notifyOwner` 未定义时不带该键。旧客户端 3 参得到缺省值;新客户端连旧宿主时报 `unexpected "notifyOwner"`,已映射为「需重启」。
- **连点会起几个进程**:三个入口都在点击处用同步 ref 加禁用按钮挡住重复,连点只起一个(新增双击用例);不同入口各点一次是两个独立意图,宿主不做去重。
- **列表/监控/释放/删除**:列表与监控台按 `ownerSessionId` 正常归属并显示徽标;角色直聊进团队区;空闲释放只关进程、标记保留;`purge` 删条目即删标记。
- **顶栏 `+` 的订阅**:按钮只吃 `ChatsPanel` 已有订阅传下来的 props,不新增订阅。

**验证**:新增 `tests/d93-direct-chat-audit-host.spec.ts`(3 例)与 `tests/d93-direct-chat-audit-client.spec.tsx`(3 例,真实 `ChatsSource`/`BackendStatusSource` + 计数 RPC + 假时钟);`d89-direct-chat-host.spec.ts` 中「`direct` 不写注册表」的断言按本条改为写入。变异逐一必红并还原:创建写入去掉 `direct`、`markDirect` 不写、`isDirect` 恒假(复现 owner-not-live)、回落改回 `process.cwd()`、`assertSendable` 去掉 `changing`、引导卡改回常驻订阅(115 次调用)、起始页签去掉复用(`start` 2 次)。回归各跑一次:除两个新文件外的全量 50 个文件 1121 例全绿,新文件 6 例全绿,合计 52 个文件 1127 例。

### D93 UX 审阅分诊与改进（2026-12-09，同在 1.7.1，agy）

对 kiro 提交的 10 条 UX 建议（`/tmp/acp-ext-design/D93-UX-NOTES.md`）逐条分诊——**采纳 / 部分采纳 8 条、明确驳回 2 条**：

**采纳（8 条）**：
1. **P1-1 顶栏 `+` 与 DSH 页签条 `+` 撞形**：`DirectChatTopbarButton` 撤掉裸 `PlusGlyph`，改用与引导卡统一的 `DirectChatGlyph`（对话气泡+加号，14×14）。
2. **P1-2 引导卡主点击看不到默认后端是谁**：在严格守住 D93「菜单关闭零轮询」前提下，以被动缓存读 `backendStatus?.getSnapshot()`（**不调用 `subscribe()`**）读取已缓存的默认后端名——有缓存时说明行显示「直接与 {name} 对话，不经过主模型」，若缓存已知默认后端未就绪则主点击改为打开下拉菜单而非启动必败会话；尚无缓存时文案清晰提示「按默认后端直接对话，不经过主模型（点右侧菜单可选）」。
3. **P1-3 「直聊」徽标含义不清**：保留简洁「直聊」/「Direct」短标签（避免撑宽卡片与顶栏），在 `ChatsPanel`、`ChatDetail`、`MainMonitor` 三处 `[data-direct-badge]` 统一补解释性悬停 `title`（「你直接发起的 ACP 对话：在侧栏发消息不会通知主会话」）。
4. **P2-4 未就绪后端被静默过滤**：`buildDirectChatMenuEntries` 保留非 `ready` 后端，按禁用态排在就绪后端之后并附原因后缀（`（需登录）` / `（待配置）` / `（未验证）` / `（不可用）`）。
5. **P2-5 报错行无下一步且反复粘住**：展开 `▾` 下拉菜单时自动清除旧错误；引导卡报错行与全未就绪空菜单补「查看后端状态」入口（调 `tab.actions.openTab?.('acp-resume.chats', { replaceTab: true })`）。
6. **P2-7 角色首轮引导耗时无进度感（部分采纳）**：角色启动切专用文案「正在初始化角色（首轮引导）…」并挂 1 秒耗时计时（`StartingRoleLabel`，复用 `formatPanelDuration`，仅在角色启动中挂载）；**驳回「先开空详情占位页再填内容」方案**（首轮完成前尚无有效会话与消息流，失败回滚复杂且引入过渡伪态）。
7. **P3-8 关闭持久会话与全未就绪说明不清**：`chatToolsEnabled === false` 时引导卡说明行直接展示「持久会话已在设置中关闭」；全未就绪菜单补「查看后端状态」跳转项。
8. **P3-9 「更多」菜单起始页签失败后只能盲目重试**：`DirectChatTabStarter` 失败态新增「换个后端」下拉菜单（同样仅在菜单展开时订阅数据源，零空转）与「查看后端状态」按钮。

**明确驳回（2 条）**：
- **P2-6 在输入框常驻「冷会话下 `permission: ask` 会自动拒绝」警示**：客户端缺少可靠的主会话活/冷 Agent 状态信号，且多数用户配置为 `permission: 'allow'`，在输入框常驻技术前提警示会制造无谓噪音；真正需要改进的是宿主在失败轮记录中明确提示原因，归入后续轮日志改进项。
- **P3-10 在「新建」菜单里列出已绑定角色供「打开已有会话」**：把「新建直聊」与「切换已有派工会话」混在同一创建菜单会模糊语义——已绑定角色本就在右侧栏 `TeamSection` 置顶展示，且可能是 D85 派工会话（非直聊），亦与 D90 同角色多实例语义冲突。

**验证**：`tests/d89-direct-chat-client.spec.tsx` 扩至 7 例覆盖全部 8 项 UX 改进与新增文案 D88 零 `' · '` 检查；6 个受影响客户端套件单次全绿（`check-client-style.spec.ts` 3/3、`d93-direct-chat-audit-client.spec.tsx` 3/3 确认 10 分钟空闲仍为 0 次宿主调用、`d85-composer.spec.tsx` 4/4、`d89-direct-chat-client.spec.tsx` 7/7、`main-monitor.spec.tsx` 13/13、`client.spec.tsx` 263/263，合计 293/293）；`ego-browser` 416px 实载 DSH CSS + `ui-primitives` 截屏核验引导卡默认后端文案、禁用 `Codex（需登录）` 与顶栏对话+加号图标，零横滚溢出。全量测试基线 1127 → 1128。

## D94 侧栏主动对话的通知语义与默认静默统一（2026-12-09，1.8.0）

**背景与源码核查（DSH `dsh-v0.2.2-rc.5`）**：
- 用户指出在右侧栏对已派工 ACP 会话直接发消息时，挂载主会话后台任务会产生反向完成通知——即便标了「用户从右侧栏直接发送」，也存在引导主模型误判为「子代理完成派工、需要接着调度安排」的风险；同时冷会话（如重启后）无法直接追问。
- 核对 DSH `packages/jobs/jobs/src/types.ts` 与 `packages/jobs/tool-jobs/src/index.ts`：`JobSpec` 无来源或静默字段，`tool-jobs` 也没有 per-job `quiet / noWakeup` 开关；只要挂载 owned job，主会话空闲时默认 `delivery === 'wakeup'` 必调 `owner.followup(message)` 强行开新一轮主模型对话；且 `inlineOutputBytes` 默认仅 `2048` 字节，超长 ACP 回复被折叠成 `background job <id> (<kind>: <label>) finished [status: …]. Read its output with job_output.`，唤醒首行根本看不见原 `leadingNotice`。

**决策**：
1. **发送路径统一默认静默（`notifyOwner: false`）**：`AcpResumePanelService.send` 改为 `shouldNotify = notifyOwner === true`，不再按 `pool.isDirect(id)` 切默认——无论直聊还是已派工会话，用户在右侧栏主动发新轮（非在途 steer）均默认直调 `pool.send` 不挂 job：空闲主会话不被唤醒、冷会话也能直接追问，`permission: ask` 延续活会话桥接 / 冷会话 fail-closed；在途 `steer` 维持沿用原在途 job 不变。
2. **已派工会话提供显式「完成后同步给主会话」轻勾选（默认关、发送后复位）**：`ChatDetail.tsx`（`DetailComposer`）仅对非直聊（`chat.direct !== true`）且处于 `send`/`resume` 模式的会话，在底部提示行右侧展示「完成后同步给主会话」复选框（默认不勾选、发送成功后自动复位、切换会话复位；失败时保留草稿与勾选态并在取消勾选时清错）；直聊（`direct: true`）保持纯粹标识语义，不显示该开关。勾选时传 `notifyOwner: true`；主会话未运行时诚实报 `acp-resume/owner-not-live`（「主会话未运行，无法同步；请取消勾选直接发送，或回所属对话操作」），绝不静默降级。
3. **显式同步通知的三层语义隔离（仅 `notifyOwner: true` 时生效）**：
   - **独立 `kind: 'acp-user-chat'`**（在 `src/tools.ts` 扩展 `JobKindMap`，并在 `src/job-wait-gate.ts` D22 门禁同步纳管 `acp-chat` 与 `acp-user-chat`）：即便输出 > 2 KB 未内联正文，唤醒首行 `(acp-user-chat: …)` 也能与模型派工的 `acp-chat` 物理区分；
   - **语义 `label` 前缀**：`[用户主动对话·仅同步] <角色/会话>: <指令摘要>`；
   - **行为边界 `leadingNotice` + Dispatcher 规则**：`formatPanelSendNotice` 显式写明「用户从右侧栏主动发起对话，非你的派工任务；仅同步结果作背景参考，除非用户在指令中明确要求，否则不要自行继续派工或展开下一步调度」；`src/dispatcher-preset.ts` 的 `dispatchProcedure` 补齐 `acp-user-chat` 对应规则（同步更新 golden fixture `tests/fixtures/dispatcher-preset-46978eb.json`）。

**验证与三组变异对照**：
- 9 个受影响套件全绿（`check-client-style.spec.ts` 3/3、`job-wait-gate.spec.ts` 16/16、`dispatcher-preset.spec.ts` 17/17、`d85-panel-chat.spec.ts` 7/7、`d89-direct-chat-host.spec.ts` 6/6、`d93-direct-chat-audit-host.spec.ts` 3/3、`d85-composer.spec.tsx` 4/4、`d89-direct-chat-client.spec.tsx` 7/7、`client.spec.tsx` 263/263；注：`d85-panel-chat.spec.ts` 首跑 1 处测试夹具因释放重连生成 `fresh-session` 事件+轮记录共 2 条，修正断言后定向复跑绿）。
- 三组变异全确认必红并还原：① `shouldNotify` 改回 `notifyOwner ?? true`（默认误挂 job）→ 红（`expected { jobId: 'acp-user-chat-test1' } to deeply equal { direct: true }`）；② 勾选后 `kind` 改回 `'acp-chat'` → 红（`expected { jobId: 'acp-chat-test1' } to deeply equal { jobId: 'acp-user-chat-test1' }`）；③ `runTurnAsJob` 去掉 `leadingNotice` → 红（`chunks[0]` 丢失非派工边界提示）。
- `ego-browser` 416px 实载 DSH CSS + `ui-primitives` 截取输入框同步开关关/开两态，首版目视发现勾选态因文案略长导致复选框换行跳动，收短提示文案并取消加粗后复截确认关/开两态同一基线（`hintTop === labelTop === 481px`）、零横滚溢出。全量测试基线 1128 → 1129。

## D95 steer 双队列与结果契约（2026-12-05 实现，2026-12-09 合并上游后补记，1.9.0）

**背景**：`acp_chat_steer` 原先只有单一的「在途插话」语义。上游 1.8.0 合入后，`AcpSteerResult` 与面板同处一条路径（D85/D94 的侧栏插话），需要明确队列语义与回执字段，避免把 `queue` 字段当成回归。

**决策**：
1. `acp_chat_steer` 与 `AcpConnection.steer` 增加可选 `queue`：`steering`（默认，当前步边界生效）与 `followUp`（本轮结束后继续；kiro `_session/steering` 带 `queue: 'followUp'`，其他后端不支持时抛 `AcpSteerUnsupportedError`）。
2. `AcpSteerResult` 增加可选 `queue` 字段回填实际生效的队列；面板 Remote `steer` 仍只回 `queued` / `messageId`（旧客户端兼容），`pool.steer` 回执携带 `queue`，`tests/connection.spec.ts`、`tests/pool.spec.ts`、`tests/d85-panel-chat.spec.ts` 的断言随之包含该字段。
3. 合并上游时 `pool.steer` 同时保留上游的 `timeline.recordSteer` + `buffer.touch()`：插话文本在实时流与轮日志中可见，且不改变注册表。

**验证**：`tests/steer.spec.ts` 9 例、`connection.spec.ts` 73 例、`pool.spec.ts` 111 例、`d85-panel-chat.spec.ts` 7 例全绿（Windows 下 2 例 `chmod` 只读目录用例与 2 例 POSIX 路径断言用例为平台性失败，基线同样红）。合并后全量基线 1142。
