# 开发经验(dsh-acp-resume)

> 给后续开发(人和 agent)。按主题索引;每条链到证据;只写「违反会怎样」。决策的来龙去脉见 [DECISIONS.md](../DECISIONS.md),本文只记**别踩的坑、违反的后果、以及现在靠什么防**。

---

## 一、宿主(DSH rc.5 / Cordis / typert)的约束

> **术语速览**:**DSH**（DeepSeek Harness）是桌面/CLI 宿主框架；**ACP**（Agent Client Protocol）是宿主与外部 CLI 代理通信的 JSON-RPC 协议；**Cordis** 是其依赖注入与插件生命周期容器，每个插件挂在一个 **fiber**（插件作用域实例）上，按 `ctx.inject(['svc'], cb)` 声明依赖服务；**schemastery** 是 Cordis 的配置 schema 库，`.volatile()` 标记的字段支持原位热更新而不重载插件；**profile**（`cordis.patch.yml`）是用户的插件配置文件；**typert / SRC**（Service Remote Call）是宿主与浏览器侧栏之间的 RPC 反射层，`@Remote` 把宿主服务方法暴露给前端。

1. **schemastery 字典内部字段不能标 `volatile`,只有固定顶层路径上的字段或字典整体可以**。
   - **违反会怎样**:把 `backends.*.model` 或 `backends.*.effort` 标成 `.volatile()`,插件加载或校验即抛 `ValidationError: $.backends.*.model volatile fields require a fixed object path without an enclosing volatile field`,整个配置 schema 无法初始化。
   - **根因**:schemastery 要求 `volatile` 绑定在固定的对象路径上,不支持通配字典子项,也不允许嵌套在另一个 `volatile` 字段内部。
   - **现在靠什么防**:需要按后端热更新的配置拆成顶层字典 `backendDefaults: z.dict(...).default({}).volatile()`(此时 `isVolatilePath` 对 `['backendDefaults', '<id>', 'model' | 'effort']` 返回 `true`),静态 `backends.*` 保持普通字段;由 `tests/live-settings.spec.ts` 端到端回归锁住。
   - **证据**:D42、D48、`src/index.ts`、`tests/live-settings.spec.ts:141-219`、本机探针日志 `/tmp/acp-defaults.v7tWlG/dict-model.log` 与 `dict-effort.log`。

2. **schemastery 3.18.5 与 3.19.0 均没有 `.optional()`**。
   - **违反会怎样**:按 Zod 习惯写 `z.string().optional()`,运行期直接 `TypeError: ...optional is not a function` 导致插件无法加载。
   - **根因**:schemastery 的可选语义是不调用 `.required()` / `.default()` 即默认可选(缺省时结果对象里不含该键)。
   - **现在靠什么防**:`AGENTS.md` 编码约定 + `src/index.ts` 与 `src/dispatcher-preset.ts` 全量 schema 均按此写法,由 `tests/live-settings.spec.ts` 与 `tests/dispatcher-preset.spec.ts` 覆盖加载。
   - **证据**:D42（27 项两版对比探针）、`AGENTS.md`「Conventions」。

3. **`dsh-settings` 的 `mutate()` 只认 `volatile` 字段;绕过它调 `configEditor.edit()` 写普通字段必重载主插件、杀光在途会话**。
   - **违反会怎样**:对非 `volatile` 路径调 `ctx.settings.mutate` 立即抛 `Config field "..." is not volatile`;若改调底层 `@deepseek-ai/dsh-config-editor` 的 `edit()` 写普通字段,落盘后会同步触发 `reconcileProfilePatches`,主插件被卸载重装、持久会话池被 `disposeAll()` 销毁、所有在途轮被中止(`{"samePool":false,"disposals":1,"inFlightAfterSave":false,"turn":"aborted"}`)。此外,`ConfigEditor` 写回 `cordis.patch.yml` 会重建整行 `config` 并重新序列化,清掉行内注释与原键序。
   - **根因**:DSH 宿主把非 `volatile` 字段视为影响插件依赖图的静态配置,写盘后强制整行重建;YAML 写回走的是对象序列化而非 AST 局部补丁。
   - **现在靠什么防**:所有侧栏热改字段必须是 `volatile`,需要重注册的消费者拆到独立子作用域(不与 ACP 会话池共享 fiber);首次写回前弹窗确认注释/排版会变化(D45);`tests/live-settings.spec.ts` 挂真在途轮断言 `samePool === true` 且 `disposeAll` 零调用。
   - **证据**:D45（附真实 diff）、D48、`tests/live-settings.spec.ts:61-219`、探针日志 `/tmp/acp-defaults.v7tWlG/ordinary-named-model.log`。

4. **宿主 `@Remote` 装饰器裸写永远被识别成 unary(单次请求/响应),`async *` 生成器也不例外**。
   - **违反会怎样**:在 `async *watch(...)` 上只写 `@Remote`,浏览器经 Gateway 订阅实时输出时被当成普通单次 RPC 调用,流载体不工作,无法持续推送帧或响应取消。
   - **根因**:rc.5 的 SRC 反射不从 JS 函数是否为 `AsyncGeneratorFunction` 推断流模式,必须由元数据显式声明 `{ mode: 'stream' }`。
   - **现在靠什么防**:`src/panel.ts` 显式写 `@Remote({ mode: 'stream' })`;`tests/panel.spec.ts` 反射断言 `remoteMethods(panel)` 中 `watch.mode === 'stream'`;`tests/live-gateway.spec.ts` 起真实 rc.5 Gateway + WebSocket 端到端验证双帧消费与取消清理。
   - **证据**:D46、`src/panel.ts:267`、`tests/panel.spec.ts:291`、`tests/live-gateway.spec.ts:19-94`。

5. **Cordis 的 `remote.<namespace>` 是独立服务,只能在显式 `inject(['remote.<namespace>'])` 的作用域上读取,绝不能从 `remote` 服务对象上提前拎出**。
   - **违反会怎样**:在 `inject(['remote'])` 里 `$mount` 后把整个 `remote` 对象拎出来、再在外部访问 `remote.acpResume.watch`,DSH 客户端运行期直接抛 `cannot get property "remote.acpResume" without inject`,详情页实时输出区始终显示「实时输出不可用」(0.7.2–0.7.7 连续六版实发事故;0.7.5 误诊为 `scope.get('remote')` 问题,改错了行并留了无效的源码字符串断言)。
   - **根因**:`ClientRemoteService` 继承 Cordis `Service`(带 `tracker.associate = 'remote'`),`$mount` 会在 Cordis 里把命名空间注册成独立服务 `'remote.acpResume'`(`RemoteNamespaceService`)。读 `remote.acpResume` 时 traceable proxy 会把它重定向为对该 `remote` 绑定作用域的 `Reflect.get(ctx, 'remote.acpResume')`;只有顶层/祖先注入了 `'remote'` **且**访问作用域本身注入了 `'remote.acpResume'` 才能通过守卫。
   - **现在靠什么防**:`src/client/index.ts` 顶层 `inject` 含 `'remote'`(让子作用域沿父链解析 `.remote`),`scope.remote.$mount(...)` 直接挂载并保存 `unmount` disposer,`remote.acpResume` 只在 `scope.inject(['remote.acpResume'], faceScope => ...)` 捕获的 `faceScope` 上现场读取;卸载时先释放消费方再 `unmount`;`await mounted` 感知 `AbortSignal`;由 `tests/live-gateway-consumer.spec.ts` 在真实 `Gateway` + `ClientGateway` 上直接加载 `src/client/index.ts` 端到端守住。
   - **证据**:`src/client/index.ts:67-75,143-206`、`tests/live-gateway-consumer.spec.ts`、`node_modules/@deepseek-ai/cordis/src/utils.ts:183-185`、`node_modules/@deepseek-ai/dsh-api-gateway/lib/client.node.js:1777,1890-1892`。

6. **插件入口只用命名导出,禁止 `export default`**。
   - **违反会怎样**:Cordis loader 读取不到插件的 `name`、`Config`、`inject` 等静态元数据,导致插件无法按预期配置或激活。
   - **根因**:官方 loader 约定从模块命名空间读取导出字段,默认导出会覆盖/丢失元数据结构。
   - **现在靠什么防**:`AGENTS.md` 明确禁用默认导出,`src/index.ts`、`src/dispatcher-preset.ts`、`src/client/index.ts` 全部命名导出,并由 loader 夹具测试覆盖。
   - **证据**:`AGENTS.md`「Conventions」、`src/index.ts` 头注。

7. **后端错误文本不回显、分类要在宿主侧做**。
   - **违反会怎样**:把外部 CLI 或上游接口返回的原始 `error.message` / `data` 原样塞进 `diagnostic`、轮日志、面板文案或工具报错,可能直接泄露用户配置、路径、账号/租户信息;而若推迟到前端再凭字符串猜错误类型,既破坏隐私边界又导致模型工具与面板口径分裂。
   - **根因**:外部后端错误文本不受本插件控制,且 D31 已明确原始错误文本不得原样进入面板与模型工具。
   - **现在靠什么防**:宿主侧 `src/failure-class.ts` 统一检查 `codexErrorInfo` / `message` / `data` / `details` 并只输出固定枚举 `failureKind?: 'quota'`;轮日志、面板和工具只消费该固定标签与固定指引(`backend quota exhausted; wait for the reset or switch backend`),原文只留在宿主内部 `onError` 诊断链路;由 `tests/failure-class.spec.ts`、`tests/connection-codex.spec.ts`、`tests/pool.spec.ts`、`tests/tools.spec.ts` 共同断言原文不泄露。
   - **证据**:D31、D50、`src/failure-class.ts`、`tests/tools.spec.ts`、`tests/pool.spec.ts`。

8. **同一能力在不同后端的实现可以完全不同——探针要先查官方文档/changelog,不要只探自己熟悉的方法名**。
   - **违反会怎样**:用 kiro 的私有扩展方法 `_session/steer` 试探 `agy`,收到 `-32601 Method not found` 便得出「agy 不支持中途插话」的错误结论,把原本 1.5.0 就已支持的能力挡在池的单飞门之外。
   - **根因**:ACP v1 规范未定义标准 steer 方法,各家 CLI 各自实现——kiro 用私有 `_session/steer`,Codex 用 `turn/steer`,而 `agy acp` 1.5.0+ 采用在途并发 `session/prompt` 接力(`prompt-handoff`)。只探一家方法名得到的 `-32601` 只能说明「没有那个方法」,不能证明「没有该能力」。
   - **现在靠什么防**:调研后端能力前先查上游官方 changelog/文档,再围绕文档机制设计对照探针(如四组 `agy 1.5.18` 实测);运行时按后端与启动检测版本分派 `steerMode` 并在列表显式暴露三态 `steer` 能力(D51)。
   - **证据**:D19(2026-11-27 修订)、D51、`src/connection.ts`、`src/backend-compatibility.ts`、`tests/connection.spec.ts`。

9. **不要拿 `category: transport` 反推 SDK/传输故障——先跑真连接、读后端真实日志与 SDK 源码**。
   - **违反会怎样**:`lingee-cli` 在 `acp_chat_send` 报 `stage: prompt; category: transport`,若仅凭裸协议直连成功就断定「SDK `zSessionNotification.parse` 没 try/catch 炸断了连接」,会完全错失真实根因(上游 TCP reset / HTTP 503 经 `-32603` 返回)并误改方向;且经核实 SDK 1.4.0 `jsonrpc.js:778-791` 实际会 catch 通知 `ZodError` 并向 `console.error` 泄露 `message.raw`,并不会断链。
   - **根因**:`src/connection.ts` 的 `prompt()` 在子进程存活时把所有错误一律硬编码为 `category: transport`,掩盖了远端 JSON-RPC `RequestError`(-32603 等)。
   - **现在靠什么防**:`src/connection.ts` 细分 `prompt()` 的 `RequestError` → `category: protocol; code: <n>` 与 `ZodError` → `category: schema; issues: <安全路径>`,并在 `normalizeAcpInbound` 入口通过 `validateSessionUpdate` 过滤不兼容通知(防 SDK `console.error` 泄露原始载荷),由 `tests/connection.spec.ts` 红/绿变异对照守住(D52)。
   - **证据**:D52、`src/connection.ts`、`node_modules/@agentclientprotocol/sdk/dist/jsonrpc.js:778-791`、`tests/connection.spec.ts`。

10. **上游错误码不带结构化信息时,客户端只能按措辞识别——措辞是别人定的,所以只认有样本的**。
    - **违反会怎样**:为了「尽量多识别上游 503」,若顺手把所有 `-32603` 都当可重试或写泛化 `/503|service unavailable/` 自由文本正则,会把后端真内部崩溃、工具执行报错或日志里顺口带到 `503` 的故障全部误标成「上游暂不可用 / safe to send again」,诱导模型对不可重试的故障反复重发。
    - **根因**:上游 CLI 尚未输出结构化 JSON-RPC `data` 时,客户端只能依据对方实发报错的错误码 + 措辞前缀识别;没见过样本的后端措辞不可猜,宁可漏认回落到普通红「出错」,绝不误认。
    - **现在靠什么防**:`src/failure-class.ts` 的 `upstream-unavailable` 只认实发验证过的 `code === -32603 && message.startsWith('start turn:')`,并单独预留结构化 `data.httpStatus === 503 || data.retryable === true`;同时不做自动重试,改给模型固定指引(D50 2026-11-30 修订),由 `tests/failure-class.spec.ts` 的「不误认」用例与红/绿变异对照守住。
    - **证据**:D50(2026-11-30 修订)、`src/failure-class.ts`、`tests/failure-class.spec.ts`。

---

## 二、官方组件:以类型声明为准

> 本插件右侧栏复用宿主组件库 `@deepseek-ai/dsh-client-ui-primitives`。**不要凭名字或主流 UI 库直觉猜 props**,动手前直接读 `node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/types/*.d.ts` 与对应 `src/` 实现。

1. **`useClipboardCopy(text)` 返回 `{ copied, onCopy }`,不是 `{ copied, copy }`**。
   - **违反会怎样**:按直觉解构 `copy` 绑定 `onClick={promptCopy.copy}`,运行期事件处理器为 `undefined`,点击复制静默失效;更糟的是测试里若顺手 mock 成 `copy: () => {}`,单测反而会全绿掩盖缺陷。
   - **根因**:官方接口 `ClipboardCopyState` 的回调名固定为 `onCopy`。
   - **现在靠什么防**:`src/client/ChatDetail.tsx` 走 `promptCopy.onCopy` / `replyCopy.onCopy`;合并修复 `501fcda` 已清理 `tests/client.spec.tsx` 中形状错误的旧 mock(`tests/profile-settings.spec.tsx` 曾留有一个未消费到的旧占位,已随本文档一并对齐)。
   - **证据**:`node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/types/use-clipboard-copy.d.ts:2-7`、提交 `501fcda`、`src/client/ChatDetail.tsx:142-169`。

2. **`StateDot` 与 `TextShimmer` 没有自定义的繁杂状态开关——`StateDot` 只认五态 `state` + `appearance`,`TextShimmer` 只有 `active?: boolean`**。
   - **违反会怎样**:给 `TextShimmer` 传 `running`/`disabled` 或给 `StateDot` 传未定义状态名,TypeScript 报错或静默忽略,导致离屏停动画、释放态圆点样式失效。
   - **根因**:`StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'`,释放态靠 `appearance="step"` 区分;`TextShimmer` 仅凭 `active` 控制 `data-shimmer` 与遮罩层挂载。
   - **现在靠什么防**:`src/client/ChatsPanel.tsx` 用 `STATE_DOT` 映射表收口 6 态到官方 5 态 + `appearance`,并由 `tests/client.spec.tsx` 映射单测守住;`ChatDetail.tsx` 离屏时显式传 `<TextShimmer active={liveVisible}>`。
   - **证据**:`node_modules/@deepseek-ai/dsh-client-ui-primitives/src/StateDot.tsx:9,44`、`TextShimmer.tsx:9-46`、`src/client/ChatsPanel.tsx:172-198`、提交 `45b0faf`。

3. **`@deepseek-ai/dsh-client-ui-primitives` 不导出 `Select` 组件**。
   - **违反会怎样**:在表单里盲目 `import { Select } from '@deepseek-ai/dsh-client-ui-primitives'`,构建或运行期立即报导出不存在。
   - **根因**:官方原语库只提供 `Menu`、`Switch`、`Input`、`SegmentedControl` 等,没有封装表单 `<select>`。
   - **现在靠什么防**:下拉选择统一用带 `--dsw-*` token 样式的原生 `<select>`(`ProfileSettings.tsx` / `ChatSettings.tsx`)或官方 `Menu`(操作菜单),所有导入通过 `src/client/panel-chrome.tsx` 集中再导出。
   - **证据**:D47 Step 2(`0ee28e5`)、D48(`6f8f0ce`)、`src/client/panel-chrome.tsx:20-49`。

4. **`DisclosureRow` 在 `expandOnRowClick` 为 `true` 时整行就是按钮,没有独立的带 `aria-label` 的 `<button>`**。
   - **违反会怎样**:测试按 `getByRole('button', { name: '更早的 4 条记录' })` 精确查询,在真实组件上找不到元素(因为整行 `<div role="button">` 的可访问名由内部标题 + `collapsedContent` 拼出,包含时间跨度与异常数)。
   - **根因**:`DisclosureRow.tsx:90-113` 在 `rowExpands = expandable && expandOnRowClick` 时把外层 `<div data-disclosure-row>` 设为 `role="button"`,而内层领航图标退化为无 `aria-label` 的 `<span>`。
   - **现在靠什么防**:测试一律用正则匹配可访问名(如 `/^更早的 4 条记录/`),且 `tests/client.spec.tsx` 的 `DisclosureRow` mock 同步还原 `expandOnRowClick` 分支。
   - **证据**:提交 `501fcda`、`node_modules/@deepseek-ai/dsh-client-ui-primitives/src/DisclosureRow.tsx:64-118`、`tests/client.spec.tsx:59-80`。

5. **`UserMessageBubble` 自带 `white-space: pre-wrap`,不能包裹 `MarkdownText`**。
   - **违反会怎样**:把 `MarkdownText` 塞进 `UserMessageBubble` 后,Markdown 渲染出的段落、列表、代码块之间的换行与缩进被 `pre-wrap` 原样撑开,出现大片空白与排版错乱。
   - **根因**:`UserMessageBubble.module.css:9` 声明了 `white-space: pre-wrap`,面向的是纯文本用户输入气泡而非富文本 HTML 树。
   - **现在靠什么防**:详情页指令块改用带 `background: var(--dsw-specific-bubble)` 的普通容器包裹 `DetailMarkdown`。
   - **证据**:`node_modules/@deepseek-ai/dsh-client-ui-primitives/src/UserMessageBubble.module.css:9`、D47 Step 6/7(`c1e7dae`、`13af7c9`)、`src/client/ChatDetail.tsx`。

6. **`MarkdownText` 的 `variant="compact"` 会把正文颜色压成次级灰(`--dsw-alias-label-secondary`),不适合做主阅读区**。
   - **违反会怎样**:在详情页轮次回复里直接用 `variant="compact"`,正文对比度明显偏暗,看起来像辅助说明而非主回复内容。
   - **根因**:`MarkdownText.module.css:124,489` 把 compact 变体设计为弱化注记样式,将文字与列表色调降到 `--dsw-alias-label-secondary`。
   - **现在靠什么防**:`src/client/detail-markdown.tsx` 固定传 `variant="body"` + `omitHtml={true}`,紧凑字号与段距通过外层 `.acp-detail-md`(`MarkdownCompactStyle`)覆盖。
   - **证据**:D47 Step 6(`c1e7dae`)、`src/client/detail-markdown.tsx:11-16`、`src/client/panel-chrome.tsx:220-235`、`MarkdownText.module.css:124,489`。

---

## 三、我们自己的硬约束,以及为什么是硬的

> 这里不抄写 `AGENTS.md` 的规则清单,只写**一旦破坏会引发什么故障**,让后来者知道为什么不能「顺手优化」。

1. **独立包与 `acp-resume` provider 命名隔离——不能碰官方 `acp` provider**。
   - **违反会怎样**:改名成官方包或覆盖 `provider: acp`,会直接劫持用户现有的官方 kiro 委派链路,并把每次宿主升级变成高风险的源码 rebase。
   - **根因**:DSH 按 provider 名称路由子代理激活,同名即覆盖。
   - **现在靠什么防**:包身份与 `providerName` 固定为 `acp-resume`,与官方 `acp` 共存。
   - **证据**:D1、D13、`AGENTS.md`「基线与隔离」。

2. **`src/run.ts` 保持官方逐字基线,禁止为消重而与 `src/connection.ts` 合并重构**。
   - **违反会怎样**:实施第 2 步尝试把 `startAcpRun` 重构为 `openAcpConnection` 的薄包装,当场造成 **5 例官方回归测试变红**——哪怕语义看似等价,官方用例对启动失败前缀(`subagent-acp: Subagent failure ...`)和错误分类做逐字断言。
   - **根因**:one-shot(一次性委派)与持久池对取消、进程归属和错误包装的边界不同,强行 DRY 会把池层的变动传导到官方契约面。
   - **现在靠什么防**:允许两文件保留约 200 行受控重复;`src/run.ts` 仅允许 D11 明载的两处窄例外(`permission: ask` 与 `ENOENT` 指引);`scripts/release.mjs` 的 `preflight` 机械检查 `src/run.ts` 相对基线未改动。
   - **证据**:D11、`scripts/release.mjs`、42 例官方协议面测试(`tests/subagent-acp.spec.ts`)。

3. **DSH peer 依赖必须与已装 App 版本对齐,且 D8 的 24 例真实子进程测试不得当作坏测试删掉**。
   - **违反会怎样**:peer 错版有真实先例——误装 `0.1.0-rc.6` 导致整个 provider 行静默无法激活;而忽略在 CI 里因缺官方 checkout 自动跳过的 24 例真实子进程测试,会让子进程 EOF/SIGTERM/SIGKILL 销毁梯子与环境清洗的退化漏到生产。
   - **根因**:npm 分发包不含官方的 `packages/subprocess/subprocess-local/src/spawn.ts`,CI 无法运行这 24 例,只能靠本地官方 checkout 兜底。
   - **现在靠什么防**:App 升级时同步重装全套 `@deepseek-ai/dsh-*` peer 并跑回归;发版门槛 `pnpm release:skipped` 强制在本机补跑这 24 例。
   - **证据**:D2、D8、`scripts/release.mjs`。

4. **池语义红线(单飞 / 窄降级 / 原子写盘 / 取消与出错作废连接 / 展示态不落盘)**。
   - **违反会怎样**:
     - 不在首个 `await` 前占位单飞:重连窗口内两个并发 `send` 会起两条子进程并覆盖丢弃其中一条(D14 P0 实发)。
     - 对所有 `session/load` 拒绝无条件降级新会话:一次临时的鉴权失败、限流或 `-32603` 内部错误就会把用户几十分钟的远端上下文永久作废(D6 2026-11-18 收窄)。
     - 释放刚开始就移出活跃表:旧进程尚在 EOF 收尾窗口时新 `send` 会立刻拉起第二个进程同时 load 同一远端会话(D6 P2-1 修订)。
     - 取消或 `error` 轮不作废连接:ACP 更新帧不带轮次编号,取消轮迟到的流式块会直接污染下一轮回答(D14)。
     - 往 `registry.json` 塞 UI 展示字段(如在途状态、重连覆盖、最新摘要):会破坏跨版本兼容并把临时诊断态固化为持久化负担(D6 / D47 / D48)。
   - **根因**:ACP 外部子进程是有状态、单通道、弱事务边界的长生命进程。
   - **现在靠什么防**:任何池语义改动前先修订 D6;注册表写采用「串行写 + 临时文件原子改名 + 先落盘再改内存」;发版审计用 `git diff <prev-tag> -- src/pool.ts | grep -E 'RegistryEntry|writeRegistry'` 核查注册表结构零漂移;`tests/pool.spec.ts` 97 例全量覆盖。
   - **证据**:D6、D14、D16、D48、`tests/pool.spec.ts`。

5. **按轮日志(`turns/<chatId>.jsonl`)是诊断镜像,绝不能当成强一致状态源**。
   - **违反会怎样**:若写日志失败向上抛错,一个明明已由外部 agent 完成的业务轮会被判失败;若写日志前不复查会话仍在注册表里,已被 `purge` 的会话在结算瞬间会写出孤儿日志文件;若前端把「在途轮结束刷新后必然读到日志」当成不变量(D47 设计稿 §5.1 原假设),在写盘失败或被删除时详情页就会死等或错误展开上一轮历史。
   - **根因**:日志落盘刻意与业务轮结果解耦,且 `purge` 与在途结算存在并发竞态。
   - **现在靠什么防**:写失败只经 `onWarn` 告警、不改轮结局;写前复查注册表存在性;详情页以本轮 `startedAt` 精确匹配交接,3 秒未匹配保留末帧并提示缺记录,绝不借用最近一条顶替。
   - **证据**:D18、D47 Step 9、`src/pool.ts`、`src/turn-log.ts`、`src/client/ChatDetail.tsx`。

6. **面板接口按读写分校验档次:读按存在性,写按 owner（当前展示的 DSH 主会话 seat 身份）**。
   - **违反会怎样**:D46 初版把 D44 的写操作 `ownedChat(chatId, sessionId)` 防串改校验套在了只读流 `watch` 上,导致同一详情页可以正常浏览其他主会话创建的 chat 历史(`turns`/`turn`),点开「实时输出」却被拒(0.7.4 实发)。
   - **根因**:把只读观察与破坏性/状态修改操作混用同一条归属门控。
   - **现在靠什么防**:只读接口(`turns`、`turn`、`watch`)统一走 `knownChat(chatId)`;写接口及配套选项查询(`close`、`purge`、`chatOptions`、`setChatModel`、`setChatEffort`)走 `ownedChat(chatId, sessionId)`。由 `tests/panel.spec.ts` 跨会话订阅用例守住。
   - **证据**:0.7.4、提交 `7a1ce33`、D44 2026-11-27 修订、`src/panel.ts:267-269`、`tests/panel.spec.ts:262-285`。

---

## 四、测试:哪些 bug 在测试里复现不出来,怎么守

> **术语速览**:**jsdom** 是 Node 里的纯 JS DOM 模拟环境,Vitest 用它跑 React 组件单测,没有真实浏览器的布局引擎、GPU 合成器与 DSH 客户端外壳。

1. **宿主边界回归测试禁止手抄生产逻辑,必须直接挂载真实生产入口并做红/绿变异对照;真复现不出来的才退回结构性断言并说实话**。
   - **违反会怎样**:写一条「看着测到了」的测试却从没见过它因生产代码改坏而变红,等于在替身环境里自说自话——0.7.2–0.7.7 的 `remote.acpResume` `without inject` 事故连犯三次同类错误:① `tests/client.spec.tsx` 用不带 `Service`/`tracker` 的手写普通对象替身,天然绕过守卫;② 0.7.5 误以为「裸 Cordis 复现不了守卫」,写了只盯源码变量名的结构性断言,根本没守住 bug;③ 0.7.8 初版 `tests/live-gateway-consumer.spec.ts` 虽起了真实 Gateway,却把修法手抄成内联伪代码、根本没导入 `src/client/index.ts`,把生产代码改回 0.7.5 测试依然全绿。
   - **根因**:**真实 `@deepseek-ai/dsh-api-gateway/client` 在 Vitest 中完全可以 100% 复现 `without inject` 守卫**——之前复现不出来不是框架限制,而是用了普通对象替身或根上下文裸调 `client.get('remote')`。真正无法在单测中复现的仅限于物理环境缺失(如 jsdom 无 Chromium/Electron 的 Metal/Skia GPU 光栅化管线,复现不了 D49 瓦片闪白;mock `dsh-client-ui-primitives` 复现不了真实组件的 DOM 角色或 CSS 冲突)。
   - **现在靠什么防**:凡涉及宿主守卫/协议边界的回归测试,必须直接 `import` 并加载真实生产插件入口(如 `tests/live-gateway-consumer.spec.ts` 在真实 `Gateway` + `ClientGateway` 上加载 `src/client/index.ts`),并在提交前做变异对照实验(临时改坏生产代码必须变红、逐字还原必须变绿);确实无法复现的物理渲染边界(如 D49 分层)才用结构性断言并在用例名里诚实标明边界。
   - **证据**:`tests/live-gateway-consumer.spec.ts`、`src/client/index.ts`、D49、提交 `45b0faf`。

2. **mock 的 `getSnapshot()` 每次返回新对象,会把 `useSyncExternalStore` 打进无限重渲染循环**。
   - **违反会怎样**:测试挂载组件后直接卡死或抛 `Maximum update depth exceeded`。
   - **根因**:React 的 `useSyncExternalStore` 用 `Object.is` 对比连续两次 `getSnapshot()` 返回值;每次调用都现场拼 `{ status: 'ready', ... }` 会让 React 认为外部 store 每帧都在变。
   - **现在靠什么防**:测试辅助工厂(如 `tests/client.spec.tsx` 的 `source`、`tests/profile-settings.spec.tsx` 的 `form`)必须把快照存成稳定引用变量,只在状态真正改变时替换引用。
   - **证据**:0.7.5/0.7.6 测试改造、`tests/client.spec.tsx:167-172`、`tests/profile-settings.spec.tsx:62-79`。

3. **`mock-acp-server` 只在进程启动时读一次 `MOCK_SESSION_STORE`,并发存活进程会互相覆盖会话表**。
   - **违反会怎样**:先启动进程 A(持有旧内存 `sessions` 表)并让它保持存活或在途,期间启动并关闭进程 B(写入新会话号),之后进程 A 触发保存时把自己的旧 `sessions` 整张覆写回磁盘,进程 B 的会话凭空消失,后续 `session/load` 误报 `session not found`。
   - **根因**:`tests/mock-acp-server.ts:229` 只在 `makeAgent()` 启动时 `const sessions = loadTable()` 一次,`saveTable()` 直接全量 `writeFileSync` 覆盖整个 JSON 文件。
   - **现在靠什么防**:需要跨进程重连的用例按顺序先完成需落盘重连的会话创建与释放(如 `tests/live-settings.spec.ts:165-167` 先 `start` + `close` `releasedChat`,再 `start` `activeChat`),避免多个活 mock 子进程交叉写同一 `MOCK_SESSION_STORE`。
   - **证据**:提交 `6f8f0ce`、`tests/mock-acp-server.ts:221-229`、`tests/live-settings.spec.ts:165-167`。
   - **补记(2026-12-07,D68)**:同一处还有一个更隐蔽的坑。`writeFileSync` 先截断再写,兄弟进程恰好在这时启动、读会话表,读到空文件,`JSON.parse` 抛错,进程在 `initialize` 之前退出。这只在全量并发、启动时刻被拉开时才发生(workflow 的 `dual_review` 并行供给两个角色),单跑永远过,失败表现是某个角色 `stage: initialize; process-exit`,而整次运行仍是 completed。现在两个 mock 都改为临时文件 + 原子改名;`MOCK_STORE_HOLD` 能把写入停在半途,`tests/mock-store.spec.ts` 用它稳定复现这个时刻。互相覆盖(本条主题)仍在。教训:全量才红的真子进程用例,先怀疑多进程共享的落盘文件,不要先加超时或串行化。

4. **面板测试里裸调 `screen.getByRole('status')` 会撞上常驻读屏元素;且 `data-*` 容器与 `role="status"` 不一定在同一层级**。
   - **违反会怎样**:面板加上新的常驻状态提示(如空状态、条件告警条、表单反馈条)后,原本只断言局部文案的 `getByRole('status')` 直接抛 `Found multiple elements with the role "status"`;或者对着带 `data-*` 的外层容器断言 `getAttribute('role') === 'status'` 失败,因为 `role="status"` 挂在内部子 `<span>` 上。
   - **根因**:右侧栏是多区块拼装页,多个子组件都合法地拥有 `role="status"` 读屏节点,DOM 包裹结构也会随视觉重构调整。
   - **现在靠什么防**:定位反馈条先用 `within(目标区域)` 缩小范围,或直接按具体文本 / `aria-label` 查询;写 `data-*` 断言前核对组件真实 JSX 层级。
   - **证据**:0.7.5/0.7.6 测试提交(`6f8f0ce`、`45b0faf`)、`src/client/ChatDetail.tsx:254-258`、`tests/profile-settings.spec.tsx:192`。

5. **测试交接的两半规矩:实施者修完夹具后**不重跑、只报告**;接手人合并前**必须自己重跑**。**
   - **违反会怎样**:规矩的任何一半被省掉都会出事。实施者若修完就地反复重跑,机器负载飙升、还容易为了变绿而改断言;接手人若信了「已修复」不复跑,就会把没修好的测试带进发版——0.7.5 那次 `client.spec.tsx` 的 D48 用例,实施者报告「mock 已修」,接手人复跑发现 `Maximum update depth` 没了但换成了 `Found multiple elements with the role "status"`,`section` 变量取错了层级,仍要再修一次。
   - **根因**:两半规矩针对的是两种不同的失败模式——前半防「反复重跑掩盖问题」,后半防「报告不等于事实」。
   - **现在靠什么防**:实施者改完 `src/` 或 `tests/` 后(哪怕只改一行 mock)**不重跑同一文件**,把改动、根因判断、未复验的事实写进汇报;接手人在合并或发版前**逐个复跑**涉及的测试文件(一次一个,看负载),以自己的结果为准。两边的实际命令与通过条数都写进记录。
   - **证据**:0.7.5(`6f8f0ce`)与 0.7.6(`45b0faf`)的协作复盘;本机用户级 skill `release-dsh-plugin` §2「子代理说留给 CI 复验的,复验它」。

---
11. **mock 的「不回显原文」断言,必须让 marker 真能穿到宿主那一层,否则是永真的摆设**。
   - **违反会怎样**:`MOCK_DELETE_FAIL` 最初用 `throw new Error('… SECRET_MARKER …')`,SDK 把普通 `Error` 包成裸 `Internal error` 再抛给宿主——marker 根本到不了 `pool.remove` 的调用方。此时「`not.toContain('SECRET_MARKER')`」恒为真:去掉 D31 的错误包装它照样绿,变异对照直接揭穿。
   - **根因**:测试守的是「宿主不把 agent 原文透给调用方」,那 marker 就必须以 agent 原文的身份抵达宿主边界。SDK 只对 `RequestError(code, message)` 原样透传 `message`;普通 `Error` 会被改写。
   - **现在靠什么防**:mock 里凡是要验证「不回显」的注入,一律 `throw new RequestError(-32603, '… MARKER …')`(先例:`MOCK_PROMPT_ERROR`);提交前做「去掉包装 → 该用例必红」的变异对照,贴两份输出。证据:D54 的三次变异对照(`tests/pool.spec.ts` `keeps every local record when the remote delete fails`)。

12. **SDK 的 `agent()` 工厂不会按 `implementation` 自动路由标准方法——mock 里每个方法都要显式注册,连 `session/list` 这种标准方法也一样**。
   - **违反会怎样**:把 `listSessions` / `deleteSession` 加进 `makeAgent()` 返回的 `implementation` 对象就以为完事,真机 kiro 跑得通(真后端当然实现标准方法)、mock 却回 `Method not found: session/list`,七条池层用例六条红,还会误以为是宿主代码写错。
   - **根因**:`acp.js` 里按 `implementation.listSessions` 自动挂路由的是 `legacyAgentApp`;`createAcpAgentApp`(即 `agent()`)只有 `initialize` / `authenticate` / `session/new|load|prompt` / `cancel` 这几条固定链,其余方法在 mock 末尾那条 `.onRequest(…).onRequest(…).connect(…)` 链上**手动**注册。先例:`_session/steer` / `session/set_model` 都是这么挂的。
   - **现在靠什么防**:mock 加方法 = ① `implementation` 对象加实现;② 链式 `.onRequest(methods.agent.session.xxx, ({ params }) => implementation.xxx(params as T))` 显式接线;两步缺一不可。改完先跑**一条**真子进程用例确认路由通,再补其余。证据:D54 mock 三次改法(`onRequest` 传方法名当 schema → 挪进 implementation → 链式接线)。


13. **测试里直接调 `definition.execute` 也会先过参数 schema 校验;带 `exec.agent` 的后台 send 还要求宿主装了 agent 注册表**。
   - **违反会怎样**:D59 `stop.spec` 首跑红 2 例。① roles 关闭时传 `role`,以为会走到 `targetOf` 的 `role is not available`,实际先被 schema 拒成 `ToolArgsError`(role-less schema 不含 `role` 且 `chatId` 必填);② 后台模式用带 `agent` 的调用上下文,`jobs.start` 抛 `background job ownership requires the agent registry`。
   - **根因**:`@deepseek-ai/dsh-tools` 的 `defineTool` 把 `execute` 包了一层 `validateJsonSchemaValue`,违规直接抛 `ToolArgsError`,工具自己的参数解析根本不会执行;`dsh-jobs-local` 对带 `owner` 的 job 要解析属主,只装 `LocalJobRegistry` 不装 `AgentRegistry` 时必抛。
   - **现在靠什么防**:要断言工具自己的参数报错,参数须先满足 schema;只装 jobs 注册表的夹具一律无头调用(不传 `agent`,同 `tests/jobs.spec.ts` 的 `exec()`),要测属主就按 `jobsHost({ agents: true })` 装注册表。证据:`tests/stop.spec.ts`、`node_modules/@deepseek-ai/dsh-tools/lib/index.js` 的 `defineTool`、D59。

14. **客户端模块顶层不要读取官方组件的导出(比如 `const ICON = <IconX />`):别的测试文件对 primitives 的替身没有这个导出,整个套件会在加载时失败**。
   - **违反会怎样**:D63 初版 `tool-view.tsx` 在模块顶层建了两个图标元素。它被 `src/client/index.ts` 引入,于是所有加载客户端入口的套件(`client.spec.tsx`、`live-gateway-consumer.spec.ts`)都在导入阶段报 `No "IconSendOutlineRegular" export is defined on the "@deepseek-ai/dsh-client-ui-primitives" mock`,一例都没跑(`Tests  no tests`);新文件自己的测试有完整替身,照样全绿。
   - **根因**:vitest 的 `vi.mock` 工厂返回的对象只含列出的导出,访问没列出的导出会直接抛错。模块顶层的 JSX 在 import 时就访问了。
   - **现在靠什么防**:需要引用稳定的官方节点(给 `memo` 组件当 props)时,首次渲染再建、之后缓存(`tool-view.tsx` 的 `cardIcons()`);新增客户端模块被入口引入时,先跑一次加载入口的套件。
   - **证据**:D63、`src/client/tool-view.tsx`、本次 `client` / `live-gateway-consumer` 首跑输出。

15. **凡改动交互展开态、排版字阶、滚动条或官方原语组合的 UI，绝不能只凭 jsdom 单测放行——必须在真实浏览器按侧栏真实宽度点开截图并量算计算样式与横滚溢出**。
    - **违反会怎样**:1.4.0 重做工具卡 `IN / OUT` 展开态时，只跑了 jsdom 属性断言（测 `maxHeight: 150px` 与顺序），从未在真实浏览器里点开过工具卡。结果真机点开 `Find files mentioning kwork-sbx` 暴露四个一眼可见的渲染缺陷：① 裸 `CommandText` 默认 `white-space: pre` 拖出灰色横滚条；② 标签、命令、`JsonTree`、纯文本 `DetailMarkdown` 四套字体混排；③ `JsonTree` 渲染出 Chrome DevTools 紫键红值（`--dsw-alias-json-tree-property: #881391` / `-string: #c41a16`），与 DSH `ToolRow` 完全违和；④ 折叠行、裸命令区与 `rawInput` 重复展示同一条命令。jsdom 里官方原语全是空壳 mock，这四个问题在单测里一个都看不出来。
    - **根因**:jsdom 没有真实布局引擎，测试里还 mock 掉了 `@deepseek-ai/dsh-client-ui-primitives` 与 DSH `design-platform.css` / `scrollbar.css`，原语的默认 CSS（如 `CommandText` 的 `pre`、`JsonTree` 的配色、`MarkdownText` 的 14px 正文字阶）与滚动条外观全部被屏蔽。
    - **现在靠什么防**:凡修改点击展开态、浮层、卡片排版或引入/组合官方原语的 UI 改动，合并前必须用真实 `ui-primitives` + DSH `design-platform.css` / `scrollbar.css` 在真实浏览器（`ego-browser`，416px 侧栏宽）中渲染目标交互态，采集 `scrollWidth > clientWidth` 横滚溢出与各元素计算字号/行高/字体，并用读图工具肉眼检查截图后方可提交（D84 起作为永久验收规矩）。
    - **证据**:D84、`src/client/turn-blocks.tsx`、`src/client/panel-chrome.tsx`、DSH `ToolRow.tsx` / `ToolRow.module.css` / `design-platform.css:243-249`。

16. **官方 primitive 的 CSS module 样式 jsdom 读不到，且 jsdom（`cssstyle`）会把内联 `border: 'none'` 错序列化为 `border: medium` / `borderWidth: medium`——jsdom 断言只验 `variant`/`data-*` 属性与确定保留的内联意图，视觉呈现靠真机截图**。
    - **违反会怎样**:D86 在 `tests/d86-settings-nav.spec.tsx` 里对 `<Button variant="ghost" style={{ border: 'none', boxShadow: 'none' }}>` 断言 `style.border` 或 `style.borderWidth` 为 `none`/`0px`，jsdom 一律读出 `'medium'`，造成连续猜测（误判为 CSS module 缺失导致退回 UA 默认值或误以为其中一个按钮是自绘的）并堆出重复断言。
    - **根因**:两层独立原因：① `@deepseek-ai/dsh-client-ui-primitives` 的真实 `Button`（`lib/index.js:1399-1410`）通过 CSS module 类名（`clsx(css.button, css[variant], css[size], className)`）挂无框与变体样式并透传 `...rest`，jsdom 既不加载 CSS module 且单测通常会 mock 原语；② 即使内联 `style={{ border: 'none' }}` 确实生效，jsdom 底层 `cssstyle` 也会按 CSS 初始值把 `border: none` 展开成 `{ borderWidth: 'medium', borderStyle: 'none' }`，并在序列化 `style.border` / `getAttribute('style')` 时丢弃 `none` 只吐出 `'medium'`（仅 `style.borderStyle === 'none'` 保留），而真实 Chromium 在 `border-style: none` 下会把计算 `borderTopWidth` 折算为 `0px`。
    - **现在靠什么防**:jsdom 单测对官方原语只断言语义属性（如 mock 透出的 `data-variant="ghost"`）与 jsdom 确定保留的内联意图（`style.borderStyle === 'none'`、`style.boxShadow === 'none'`），绝不对 `style.border` / `style.borderWidth` 或 CSS module 计算样式下断言；最终视觉效果统一由真机浏览器截图（第 15 条，如 D86 `04-monitor-ghost-header.png` 实测 `borderTopWidth: 0px`）把关。
    - **证据**:D86、`node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/index.js:1399-1410`、`tests/d86-settings-nav.spec.tsx`、jsdom 最小复现 `b.style.border = 'none'` → `{ attr: 'border: medium;', border: 'medium', borderWidth: 'medium', borderStyle: 'none' }`。

17. **入口与引导类 UI 必须连同宿主周边壳层与失败/慢路径一起设计，绝不只画「全部就绪的快乐路径」**。
    - **违反会怎样**:D89 交付顶栏直聊后经独立 UX 审阅（D93）暴露四类本该在设计期就想到的体验盲区：① `ChatsPanel` 顶栏放裸 `+` 图标，正上方紧邻 DSH 自己的页签条 `+` 按钮，两个 `+` 上下撞形；② 引导卡「直接发起 ACP 会话」主点击前不展示默认后端是谁，缓存已知默认后端未就绪时仍硬启动必败会话；③ 下拉菜单静默过滤掉未登录/待配置后端，用户以为插件没发现已装的 CLI，且报错或全未就绪时没有跳转「后端状态」的下一步；④ 「直聊」两字徽标缺少悬停解释，角色首次引导（跑一整轮模型初始化）却与普通进程启动共用「正在创建对话…」，长时间无反馈；「更多」菜单进入的起始页签失败后只能重试同一默认后端，不能换后端。
    - **根因**:设计 D89 时把注意力全放在「能否零主会话发消息」的主链路上，复刻 `TerminalGuide` 时直接借用了最简 `+` 图标与「只列 ready」过滤，没有把组件放进 DSH 真实侧栏壳层审视相邻图标，也没有逐条走查「未登录 / 默认不可用 / 角色首轮很慢 / 首次见到新术语」四类非快乐路径。
    - **现在靠什么防**:① 新增任何顶栏按钮前，先对照宿主真实页签条/工具栏相邻图标，避免裸 `+` / 裸 `×` 撞形（D93 改为与引导卡一致的对话+加号图形 `DirectChatGlyph`）；② 下拉菜单对不可用后端改为**禁用态保留并附 3 字原因**（需登录/待配置/未验证/不可用），报错与全未就绪态必须带「查看后端状态」跳转；③ 一键直开卡在遵守零空转轮询的前提下经被动缓存读（`getSnapshot()`，不订阅）标出默认后端名，默认未就绪时改弹菜单；④ 首次引入的新概念短徽标必配解释性 `title`，需要跑模型轮次的慢启动独立文案并附计时。
    - **证据**:D89、D93（`/tmp/acp-ext-design/D93-UX-NOTES.md`）、`src/client/DirectChatLauncher.tsx`、`src/client/locales.ts`。

## 五、并行开发与合并

> 这两天共做了四次多路并行开发与合并(例如 D47 Step 3–5 与 Step 6–9 并行、D46 与 D47/D48 并行),以下七条全部来自实操返工:

1. **用独立 git worktree（共享同一 `.git` 对象的独立工作目录）+ 软链主仓 `node_modules`,不要在 worktree 里跑 `pnpm build`**。
   - **违反会怎样**:共用工作区会互相踩脏文件;在 worktree 里独立装依赖耗时占盘;多路同时 `pnpm build` 容易把旧 `lib/` 产物带入不匹配的源码校验。
   - **根因**:依赖树只读可共享,编译产物 `lib/` 是与当前分支源码强绑定的派生文件。
   - **现在靠什么防**:各路按独立 worktree 隔离,软链主仓 `node_modules`,合并回 `main` 后再统一构建与回归。
   - **证据**:D47 两路并行分支(`agy-step3-5` 与 `codex-step6-9`)。

2. **`src/client/locales.ts` 事先按功能前缀分键位**。
   - **违反会怎样**:两路都在中英文字典末尾追加无前缀短键,合并必出冲突且极易漏掉 `zh`/`en` 其中一侧。
   - **根因**:中英文字典是两个集中大对象,末尾追加天然撞行。
   - **现在靠什么防**:各路按功能前缀分区(如 `profileBackend*`、`team*`、`detail*`),并由 `tests/client.spec.tsx` 的 `keeps zh and en locale dictionaries complete with identical keys and non-empty strings` 兜底检查双语键集一致。
   - **证据**:`src/client/locales.ts`、`tests/client.spec.tsx:2899`。

3. **合并后必须跑 `tsc`(类型检查),不能只看 Vitest 绿了就放行**。
   - **违反会怎样**:合并后对象字面量出现重复键(如 `vi.mock` 里出现两个 `DisclosureRow`、两个 `IconChevronDownOutlineRegular`)或文件顶部出现重复 `import`(如两处导入 `panel-time.ts`),Vitest 的转译器可能静默采用后者并让测试蒙混过关,直到打包或发版才爆。
   - **根因**:esbuild/tsx 转译单文件不做全量重复键与符号冲突检查,只有 `tsc` 的严格模式能抓出来。
   - **现在靠什么防**:每次合并完成后必跑 `tsc --noEmit`(或 `pnpm build`),消灭所有重复键与重复 import。
   - **证据**:提交 `501fcda`（修复 `tests/client.spec.tsx` 重复 `panel-time` 导入与重复 mock 键）。

4. **两路各自写了一版组件 mock 时,去重以官方类型声明为准,绝不让 mock 迁就错误测试**。
   - **违反会怎样**:保留了形状错误的 mock(如把 `useClipboardCopy` mock 成 `copy`,或把 `DisclosureRow` mock 成独立 `aria-label` 按钮),测试虽然绿了,代码在真实宿主里却是坏的。
   - **根因**:并行两路各自补最小 mock 时容易凭印象写假签名。
   - **现在靠什么防**:合并去重时对照 `node_modules/@deepseek-ai/dsh-client-ui-primitives` 真实类型与实现,删掉假签名并修正依赖假签名的旧断言。
   - **证据**:提交 `501fcda`。

5. **大测试文件冲突合并后,人工或脚本核对一次括号平衡**。
   - **违反会怎样**:3000 行的 `tests/client.spec.tsx` 在合并块删减时少删或多删一个 `}` / `})`,导致半个文件里的 `describe` 嵌套错位甚至静默吞掉用例数。
   - **根因**:git 冲突块在重复 `it(...)` 边界上经常发生错行匹配。
   - **现在靠什么防**:合并测试文件后核对括号平衡与预期测试总数(同时对照 `AGENTS.md` 基线)。
   - **证据**:提交 `501fcda`、`d333b73`。

6. **解冲突时基线不能取任何一边(`ours`/`theirs`),必须以 `main` 为底只叠加对方的真正增量,最后按实测改**。
   - **违反会怎样**:直接取某一边会把另一路刚合入 `main` 的改动(如 `AGENTS.md` 基线、公共组件调整、D46 钩子)悄悄冲掉。
   - **根因**:并行分支的共同祖先落后于当前 `main`。
   - **现在靠什么防**:以当前 `main` 为底、逐块抽出对方增量叠加,合完按实测结果更新基线数字(如 `d333b73` 按合并后实测更新为 742)。
   - **证据**:提交 `501fcda`、`d333b73`。

7. **变基过的分支不要依赖 `fixup`/`autosquash`,合并后的修复用独立提交**。
   - **违反会怎样**:在已经变基或交错合入的分支历史里做 `fixup!` / `autosquash`,容易把提交错塞进错误的基准或引发二次大冲突(例如 `a6a7bb5` 留下孤立 `fixup!` 提交)。
   - **根因**:变基改写了 commit 哈希与上下文锚点。
   - **现在靠什么防**:合并后的修补一律用清晰描述根因的独立常规提交(如 `501fcda`、`a9232eb`),不强行重写已合入历史。
   - **证据**:提交 `a6a7bb5`、`501fcda`、`a9232eb`。

---

## 六、发布

**npm publish --provenance 报 `TLOG_CREATE_ENTRY_ERROR`（409）**（2026-12-08，v1.5.2 run attempt 1）：Sigstore 透明日志首次写入偶发 409，npm 上没有半成品、tag 不能挪。**违反会怎样**：当成真失败去改版本号或挪 tag，会制造一个永不发布的 tag。**手法**：`rerun-failed-jobs` 同一个 run——同 commit 同 shasum，attempt 2 过了。`release.mjs npm` 步已自动识别该错误并 rerun 一次。

> 确定性发版步骤全部固化在 `scripts/release.mjs` 的八道门槛(`token` → `preflight` → `ci` → `skipped` → `tag` → `npm` → `verify` → `index`),红了就停、绝不重跑或挪 tag。**完整事故记录与发版前人工判断清单见用户级 skill `release-dsh-plugin`（`~/.agents/skills/release-dsh-plugin/SKILL.md`）**,此处只列六条脚本已堵死的硬坑:

1. **Shell 管道会吞掉上游命令的退出码**。
   - **违反会怎样**:写 `pnpm test | tail -n 20; echo $?` 时,`$?` 取到的是 `tail` 的退出码 `0`,前段测试挂了也被误判为通过。
   - **根因**:POSIX shell 默认只返回管道最末命令的退出码(除非显式 `set -o pipefail`)。
   - **现在靠什么防**:发布检查统一进 `scripts/release.mjs` 用 `execFileSync` 直接拿退出码,不手敲带管道的临时命令。
   - **证据**:`scripts/release.mjs`、`ca11b54`。

2. **`verify` 的 `RELEASE_MARKERS` / `RELEASE_ABSENT` 必须写构建/压缩后的产物形态,且支持同文件多条数组**。
   - **违反会怎样**:按 TypeScript 源码里的类型名、注释或未编译写法设标志,解包 tarball 后匹配不到假红;或同一文件设多条检查时 JSON 重复键互相覆盖,漏检前几条。
   - **根因**:npm tarball 里只含 `tsc` 输出的 `lib/*.js`,不含 TS 语法与源码注释;JSON 对象同 key 后覆盖前。
   - **现在靠什么防**:对照 `lib/` 真实编译产物写标志;提交 `f3fad81` 已支持 `{"lib/x.js": ["needle1", "needle2"]}` 数组写法。
   - **证据**:提交 `f3fad81`、`scripts/release.mjs:18-20`。

3. **CI 核对与打 tag 必须比对完整 40 位 commit sha,绝不用短 sha**。
   - **违反会怎样**:用短 sha 前缀匹配或仅看「最新一次 CI 绿了」,可能把旧提交的绿灯当成本次 `HEAD` 的绿灯,把没过 CI 的提交打出 tag 发上 npm。
   - **根因**:短 sha 或分支级状态无法唯一锚定当前 `HEAD`。
   - **现在靠什么防**:`scripts/release.mjs` 的 `ci` 与 `tag` 门槛均强制比对 `git rev-parse HEAD` 的完整 40 位 sha 且结论为 `success`。
   - **证据**:提交 `ca11b54`、`scripts/release.mjs`。

4. **不要读 `/proc/loadavg` 查机器负载——那是 Linux 专属,macOS 上直接 `ENOENT`**。
   - **违反会怎样**:`pnpm release:skipped` 在 macOS 开发机开跑前读取 `/proc/loadavg` 直接崩掉。
   - **根因**:macOS 没有 Linux 的 procfs。
   - **现在靠什么防**:改用 Node 标准库 `os.loadavg()`(`node:os`),跨平台可用。
   - **证据**:提交 `57a057b`、`scripts/release.mjs:23`。

5. **GitHub Actions 的 `/actions/runs/{id}/jobs` 返回对象里没有 `logs_url` 字段**。
   - **违反会怎样**:读 `job.logs_url` 拿到 `undefined`,CI 红了脚本拉不到失败日志,发版者两眼一抹黑。
   - **根因**:GitHub Jobs API 只返回 `job.id`,日志端点是固定模板 `/repos/{owner}/{repo}/actions/jobs/{job.id}/logs`。
   - **现在靠什么防**:`scripts/release.mjs:69-75` 按 `job.id` 显式拼装日志 URL。
   - **证据**:提交 `ca11b54`、`scripts/release.mjs:69-75`。

6. **绝不先打 tag 再等 CI**。
   - **违反会怎样**:tag 推出去触发发布或被外部抓取后 CI 才爆红,被迫删 tag 重打(挪 tag),直接破坏版本不可变性与下游缓存一致性。
   - **根因**:tag 一经推送即产生外部副作用。
   - **现在靠什么防**:`scripts/release.mjs` 的 `tag <ver>` 门槛硬性要求精确完整 sha 的 CI 已为 `success` 才允许创建标签。
   - **证据**:提交 `ca11b54`、`scripts/release.mjs`。

---

## 七、调试手法

1. **探针先于派工:动手前先用最小脚本验证关键假设,不成立立刻停下报告**。
   - **违反会怎样**:直接按设计稿或直觉派工写完几百行代码与测试,集成时才发现宿主机制不支持,整批返工。两天内至少发生过四次「任务书前提不成立」被探针提前拦住的案例:① `@Remote` 裸写不认流(D46);② `backends.*.model` 不能标 `volatile`(D48);③ `configEditor.edit` 写普通字段会重建池杀在途轮(D48);④ D47 设计稿 §5.1「刷新必读到日志」与 §5.4「自动订阅实时流」与 D18/D46 硬约束冲突。
   - **根因**:对外部宿主/协议边界的纸面推演远不如 30 行真机探针可靠。
   - **现在靠什么防**:任务书模板把「先验证前提、不成立即停下报告」列为第 0 步;高风险假设(schemastery、Gateway 流、CLI 协议行为)一律先跑独立探针(如 `/tmp/acp-defaults.v7tWlG/probe.mjs`)留证再写生产代码。
   - **证据**:D34、D40、D46、D47 Step 9、D48、`/tmp/acp-defaults.v7tWlG/probe.mjs`。

2. **先逐字读错误原文,绝不盲猜**。
   - **违反会怎样**:跳过报错栈与原始消息凭经验盲猜十几分钟(例如曾以为是 Cordis/ESM 路径解析问题,实际报错原文就是 jsdom 下 `import.meta.url` 不是 `file:` scheme 导致 `fileURLToPath` 抛错)。
   - **根因**:猜测会让人不断修改无关代码,把简单环境差异放大成复杂迷案。
   - **现在靠什么防**:遇到异常先读完整 `name`、`message`、`cause` 与堆栈第一行;在 jsdom 环境下读本地文件时注意 `import.meta.url` 行为(见 `a9232eb` 注释)。
   - **证据**:提交 `a9232eb`、`tests/client.spec.tsx`（`pins the DSH "without inject" fix` 注释）。

3. **复杂 UI/渲染缺陷拿像素级证据,不凭肉眼印象下结论**。
   - **违反会怎样**:把 7.8 Hz 的 GPU 合成器瓦片闪白误判成「5 秒轮询重排」或「1 秒计时重渲染」,白改一堆数据源或 React memo 却完全治不了闪烁。
   - **根因**:人眼看不清 33–133 ms 的单帧脉冲,也分不清布局跳动与光栅瓦片丢弃。
   - **现在靠什么防**:录屏逐帧拆解 + 统计暗像素占比 + 比对跨帧像素坐标与不闪区域的 DOM 合成层对应关系。
   - **证据**:D49、`/tmp/acp-flicker/ANALYSIS.md`。

4. **用对照实验(含变异实验)验证因果,不只靠「读代码觉得对」**。
   - **违反会怎样**:以为某处校验或测试护住了边界,实际分支压根没走到或被另一处兜底掩盖。
   - **根因**:静态阅读无法验证运行时分支可达性与测试的真杀伤力。
   - **现在靠什么防**:D16 六维评审、D19 旗标校验、D48 热更新对比均用对照/变异实验——故意改坏生产代码确认测试变红,或同一探针跑 `ordinary` vs `volatile` 两组看实际输出差异。
   - **证据**:D16、D19（2026-11-05 六类变异自检）、D48、`/tmp/acp-defaults.v7tWlG/ordinary-named-model.log`。

5. **查宿主与组件行为时直接读 `lib/index.js` 或 `src/` 实现,不要只读 `.d.ts` 类型声明**。
   - **违反会怎样**:`.d.ts` 只声明参数类型,不暴露运行期副作用与 DOM 结构——只看类型会踩中:① `DisclosureRow` 在 `expandOnRowClick` 时删掉内层 `<button>` 改为整行 `<div role="button">`;② `dsh-settings` 的 `isVolatilePath` 行为;③ `dsh-subprocess-local` 的 `resolveExecutable` 把无执行权限、同名目录、目录不可读全部吞并报成 `SUBPROCESS_EXECUTABLE_NOT_FOUND`(曾导致 D31 文档与真实行为相反)。
   - **根因**:类型签名是契约下界,不是实现全貌。
   - **现在靠什么防**:遇到边界行为直接核对 `node_modules/@deepseek-ai/*` 的编译产物或源码实现。
   - **证据**:D31（2026-11-25 修订「找不到」的实际范围）、D42、提交 `501fcda`、`node_modules/@deepseek-ai/dsh-client-ui-primitives/src/DisclosureRow.tsx:64-118`。

6. **先看真实 ID 与产物路径长什么样,绝不凭印象写截断、正则或 `verify` 标志规则**。
   - **违反会怎样**:2026-12-02 一天内两次凭印象写规则翻车:① 写 owner 短标识截断时按「原始字符串前 8 位」设想,没先看宿主真实 `SessionId` 带固定前缀 `session-<uuid>`,结果所有会话截出来全是 `session-`(零区分度),补查真实格式后才改为剥离 `session-` 前缀取后 8 位(`shortOwner`);② 发版设 `RELEASE_MARKERS` 时凭印象写成 `lib/client/...` 子目录路径,实际 `package.json` 的 `./client` 出口是单文件 `lib/client.js`,路径直接对不上。
   - **根因**:脑中记的「大概形状」和磁盘/运行期真实值常差一个前缀或一层目录;单测用自己造的短 ID(`test-session-0001` / `owner-A`)往往暴露不出真实前缀问题。
   - **现在靠什么防**:凡写 ID 解析/截断先查注册表或宿主生成源码取真实样本(如 `session-4b73dbf3-...`),测试夹具直接用宿主同形 ID;凡写 `RELEASE_MARKERS` 先 `ls lib/` 核对实际打包路径再填。
   - **证据**:D20(2026-12-02 修订,提交 `e7c8a14`)、`src/client/panel-chrome.tsx`(`shortOwner`)、`package.json:17`(`"./client": "./lib/client.js"`)、`tests/client.spec.tsx:3050-3106`。

---

## 八、渲染与性能

> **术语速览**:**ScrollingContentsLayer** 是 Chromium 滚动容器内部用于光栅化的图层;浏览器把大面积滚动内容切成固定像素尺寸的 **GPU 瓦片（Raster Tile）** 分块绘制,再由合成器拼装上屏。

1. **不要把 `position: sticky` 头部、高频重绘动画、二级 sticky 子元素和长滚动正文塞进同一个滚动容器**。
   - **违反会怎样**:在 macOS Electron/Chromium 桌面端,当详情页有在途轮、历史长 Markdown 轮展开且页面向下滚动时,正文区与下方历史卡片出现约 **7.8 次/秒(3.334 秒内 26 次,6–10 Hz)** 的整块闪白;同时 `padding: 16` 的滚动容器配 `sticky top: 0` 会在头部上方漏出 16px 滚动残影,且 `<header>` 的 `zIndex: 1` 会被代码块 `.bannerWrap` 的 `z-index: 6` 盖住。
   - **关键像素证据**(录屏 `video_20261127_104055.mp4`,101 帧):
     - 在 `f044 (1.467s)`、`f073 (2.434s)`、`f075 (2.500s)` 跨 1 秒以上的三帧中,正文首行「`只改归因，没放宽身份检查...`」均被**同一 Y 像素行的笔直水平线从字符正中切开**(上半截清晰、下半截及下方全白)——React 重渲染或卸载不可能把单行字横向切半,这是 GPU 瓦片网格边界丢弃的直接指纹;
     - 所有闪白帧中,独立合成层(sticky `<header>`、代码块 sticky `.bannerWrap`、`overflow-x: auto` 表格)全程清晰不闪,而共享同一 ScrollingContentsLayer 的正文与下方卡片同毫秒齐闪齐回。
   - **根因(推断:精确触发源待真机 DevTools `Paint flashing` + `Layer borders` 最终确认)**:`StateDot` 用 `stroke-dasharray/dashoffset` 做 60fps 无停顿主线程 SVG 重绘,`TextShimmer` 叠 32Hz `mask-image` 步进动画,若展开实时输出再叠 150ms `scrollTop` 写入,在无绘制隔离的单滚动容器内与两级 `position: sticky` 共存,持续冲击同一 ScrollingContentsLayer 瓦片失效。
   - **现在靠什么防**:
     1. 参照官方 `TextPreview.module.css` 拆分布局:外层 `<section>` 改为 `overflow: hidden` 非滚动 flex 列,`<header>` 移出滚动区成固定块,正文移入独立 `<div data-detail-scroll>`(`flex: 1; minHeight: 0; overflowY: auto; isolation: isolate`);
     2. `<RunningWorkspace>` 加 `contain: 'layout paint'`,并以滚动容器为 `root` 挂 `IntersectionObserver`,滚出视口或页签隐藏(`tab.visible === false`)时标 `data-detail-offscreen` 暂停内部动画、`TextShimmer` 传 `active={false}`、暂停离屏 `scrollTop` 写入;
     3. 在 `.acp-detail-md` 中取消代码块 `.bannerWrap` 的二级 sticky(`position: static; z-index: auto`);
     4. **边界说明**:jsdom 测不到真实 GPU 瓦片重绘,自动化单测锁住分层 DOM、CSS 规则与 `IntersectionObserver` 逻辑,最终消除闪白效果**待真机录屏确认**。
   - **证据**:D49、提交 `45b0faf`、`/tmp/acp-flicker/ANALYSIS.md`、`src/client/ChatDetail.tsx:220-258,452-476`、`src/client/panel-chrome.tsx:228-229`、`tests/client.spec.tsx`。

2. **在途态轮询内容未变时不要为了「推进时钟」每 5 秒发布新快照引用**。
   - **违反会怎样**:即使后端返回的数据逐字段相同,每 5 秒也会触发整个列表/详情/工作流树全量重渲染,并把 `LiveElapsed` 的 `useEffect([now, startedAt])` 本地 1 秒定时器每 5 秒重置一次,徒增重绘抖动。
   - **根因**:`detail-source.ts` / `chats-source.ts` / `workflows-source.ts` 早先在引入 `LiveElapsed` 独立时钟前,曾靠 `!hasRunning` 跳过相等比较来刷新显示时长。
   - **现在靠什么防**:有在途任务且内容未变时**保持快轮询间隔(5 秒,不退避到 30 秒),但复用原快照引用、不通知 React 订阅者**;由 `tests/client.spec.tsx` 三条 D49 用例锁住引用相等与快轮询不退避。
   - **证据**:D49、提交 `45b0faf`、`src/client/detail-source.ts`、`src/client/chats-source.ts`、`src/client/workflows-source.ts`、`tests/client.spec.tsx:727-744,1128-1147,2359-2379`。

3. **列表区的动画组件和详情区一样要接离屏停摆;D49 只做了详情页,列表卡一直漏着**。
   - **违反会怎样**:2026-12-02 实测(修复前),DSH 窗口可见时 `renderer` + `gpu-process` + `WindowServer` 三进程合计持续约 **100% 单核**,窗口被完全遮住时降到约 **2%**;当时侧栏约 **6 个**官方 `StateDot` `ongoing` loader 同时在转(4 张运行中团队卡 + 1 张活跃会话卡 + 工作流成员点)。列表卡从 2026-11-18(`0b8cf66` 改用官方 `StateDot`)起就渲染这个 loader,D49(2026-11-27)只给详情页接了 `IntersectionObserver` + `tab.visible`,列表卡、已释放区、团队卡、工作流区块全部漏掉,`grep -c IntersectionObserver src/client/ChatsPanel.tsx src/client/TeamSection.tsx` 为 `0 0`。
   - **根因**:① 官方 `StateDot` 的 loader 是非合成层的 CSS 动画(`stroke-dasharray` + 旋转),没有暂停参数,只能靠外层 `animation-play-state: paused`;② D49 按「哪里闪修哪里」只改了详情页,没有把「所有会转的东西」列一遍;③ 暂停规则写在 `<MarkdownCompactStyle />` 的 CSS 里,**只有渲染了它的视图才把规则放进文档**——只在列表上挂 `data-detail-offscreen`、不开详情页时,属性什么也不做。
   - **现在靠什么防**:`panel-chrome.tsx` 的 `useInView`(不传 root,所有滚动祖先裁剪)供列表卡、团队卡、工作流区块共用;页签可见性由 `ChatsPanelView` 统一传入;列表面板自己渲染 `<MarkdownCompactStyle />`;`tests/client.spec.tsx`「list and team card animation pause (D55)」五例 + 两组变异对照守住。新增任何会转的组件(`StateDot ongoing`、`TextShimmer`、`DisclosureRow running`)时,先问它在离屏和页签隐藏时停不停。
   - **边界**:这只管**看不见**的卡片。运行中的卡片在屏幕上时 loader 照常转,负载能降多少待真机按同口径复测;jsdom 量不到渲染开销。另外 play-state 暂停对「标记后才挂载的 loader」无效,见下一条。
   - **证据**:D55、D49、`src/client/panel-chrome.tsx`(`useInView`、`MARKDOWN_COMPACT_CSS`)、`src/client/ChatsPanel.tsx`、`src/client/TeamSection.tsx`、官方 `packages/client/ui-primitives/src/StateDot.tsx:51-66` 与 `StateDot.module.css:44,61`。

4. **列表区的持续动画是整机 CPU 的大头(6 个 loader ≈ 100% 单核),列表只用静态点,动画留给用户正盯着的地方;而且要静止官方 loader,只能 `animation: none`,不能 `animation-play-state: paused`**。
   - **违反会怎样**:D55 之后,窗口可见、卡片在屏幕上时那约 6 个 `StateDot` `ongoing` loader 仍然在转,三进程合计约 100% 单核的场景原样存在——D55 只管看不见的卡片。若按直觉用 play-state 把列表 loader「永远暂停」(D56 任务书的方案 ③),真机上 loader **照转不误**:真实时间 headless Chrome 158 经 CDP 测,400 ms 内旋转矩阵从 `matrix(-0.894, …)` 变到 `matrix(0.702, …)`,`playState` 为 `running`;jsdom 里属性和 CSS 都在,单测全绿。
   - **根因**:官方 `StateDot` 的 `syncSpinner` 在挂载和每次 `animationstart` 时把每个动画的 `startTime` 设为 0(为了让多个 loader 同相)。loader 挂载在已暂停的祖先下时,这一步让动画从 paused 变 running;CSS Animations 2 §2 规定,设置 `startTime` 导致播放状态进出 paused 后,`animation-play-state` 的后续变化不再作用于该动画。`animation: none` 不生成动画对象,没有 `startTime` 可设。官方自己的 `prefers-reduced-motion` 分支也是 `animation: none`。
   - **现在靠什么防**:列表卡、工作流运行行与成员点(`ChatStateDot still`)、团队角色卡的点挂 `data-dot-still`,`MARKDOWN_COMPACT_CSS` 里 `[data-dot-still] * { animation: none !important; }`;详情页不挂。`tests/client.spec.tsx`「still running dots outside the detail page (D56)」五例,其中 ⑤ 断言该规则不含 `animation-play-state`,变异「换回 play-state」→ ⑤ 红。凡涉及「停官方动画」,先在真实浏览器里量 `getAnimations()` 和 `transform` 两次采样,不信 jsdom。
   - **边界**:负载降幅待真机复测;DSH 内置 Electron 44.7.0(Chromium 152)未单独跑探针。详情页(D49)和 D55 仍是 play-state 暂停,对「页签隐藏后才开始的一轮」无效,作为遗留登记在 D56。
   - **证据**:D56、D55 补记、`/tmp/acp-ext-design/d56-probe/`(`probe3.html`、`cdp.mjs`、`result3.json`)、官方 `StateDot.tsx:19-34`(`syncSpinner` / `pinSpinner`)与 `StateDot.module.css:85-95`(reduced-motion)、CSS Animations 2 §2。

5. **每帧新引用会击穿所有 memo:先让数据引用稳定,再给视图加 memo;而跨 Gateway 的数据在客户端一定是新对象,引用要在收帧处重新对齐。验证用渲染次数断言,不测时间**。
   - **违反会怎样**:1.0.0 的 `turn-blocks.tsx` 零 `memo`,在途帧每 150 ms 一到,整条时间线全部重渲染,工具卡还每帧给官方 `DisclosureRow` 新建 `icon` / `collapsedContent`,另一用户实测 Renderer 156.7%、WindowServer 73%。若只按直觉修宿主 `snapshot()` 的引用,渲染进程一点不变:变异「去掉客户端对齐、只留宿主修复」时 40 块 × 20 帧照样 800 次渲染。
   - **根因**:① `snapshot()` 每帧 `{ ...block }`;② 更根本的是在途帧经 Gateway 以 JSON 传到渲染进程,客户端每帧反序列化出全新对象——宿主复用同一对象,客户端两帧 `===` 仍为 false(`/tmp/d62-probe/` 真实 rc.5 Gateway 探针)。jsdom 单测直接把同一 JS 对象推给组件,天然看不到这一层,修宿主就能「测绿」。
   - **现在靠什么防**:`TurnBlocks` 的 `useStableBlocks` 在收帧处按块身份结构比较、交回上一帧对象;块视图 `memo` 用默认浅比较;官方 `memo` 组件的节点类 props 用 `useMemo` / 模块常量。测试每帧先 `JSON.parse(JSON.stringify(...))` 模拟 Gateway,再数 `DisclosureRow` 替身的渲染次数(`tests/client.spec.tsx` D62 例:修前 800、修后 20),三组变异(去 memo / 去客户端对齐 / 宿主全复制)各自变红。凡是跨 Remote 的数据驱动 memo,先确认引用在哪一侧还活着。
   - **证据**:D62、`src/client/turn-blocks.tsx`(`useStableBlocks`、各视图 `memo`)、`src/turn-events.ts`(`snapshot()` 的副本复用)、`/tmp/d62-probe/d62-transport-probe.spec.ts`、官方 `DisclosureRow` 为 `memo`(`dsh-client-ui-primitives/lib/index.js:1088`)。

6. **定上限先量数据,别拍个数;先降级(省略内容、留头),再丢弃;并把丢了什么告诉用户**。
   - **违反会怎样**:D58 拍的「每轮只留 64 个工具块」在 25 秒的读文件任务里就撞上,最早的调用整块消失,界面只给一句「部分过程未保留」,用户以为存盘失败。更大的口子在落盘:真实日志 80 轮里 60 轮被截,单轮最多只剩 35 个工具块,因为 128 KiB 一行是整块丢弃。
   - **根因**:按个数限会把大小差两个数量级的块(头 0.4K,正文 0.2K–48K)当成一样;整块丢弃让「做过什么」和「做的细节」一起没了,而用户通常只需要前者。
   - **现在靠什么防**:内存按正文字节预算,先省略最旧调用的输出、留头和短输入,再丢块;落盘同一顺序;计数(`blocksOmitted`)随快照、帧、记录一起走,轮次头部按计数说话(D75)。改上限前先用 `/tmp/d75-measure.mjs` 这类脚本读真实日志量分布,把推算写进常量注释。
   - **证据**:D75、`src/turn-events.ts`(`BODY_BUDGET_CHARS`、`elidedTool`、`rebudget`)、`src/turn-log.ts`(`elideToFit`)、真实日志统计。

---

## 附:事故年表

> 按事件提炼自 [DECISIONS.md](../DECISIONS.md) 与提交历史,一行一条,链到证据。

- **2026-11-03｜错版 peer 致插件失活**:误装 `0.1.0-rc.6` 导致 provider 行无法激活,确立 peer 紧跟 App 版本基线(D2)。
- **2026-11-04｜`run.ts` 消重重构回归 5 例**:把 `startAcpRun` 改为薄包装后官方协议面测试当场红 5 例,当场撤销,确立双实现并存(D11)。
- **2026-11-04｜硬依赖 `ctx.tools` 拖垮官方测试**:插件入口直接读 `ctx.tools` 致无工具服务的测试上下文整体失败,改为响应式 `ctx.inject(['tools'], ...)`(D13 / D16)。
- **2026-11-04｜试用前评审抓出 P0 并发泄漏与取消污染**:`busy` 放在 `await` 之后致并发重连建双连接;`cancelled` 不复位污染后续轮;取消轮迟到块污染下轮(D14)。
- **2026-11-04｜六维评审抓出盲降级与无界拆卸**:所有 load 失败都降级覆盖注册表、释放初移出活跃表致新旧双进程同 load、挂起 load 卡死 `disposeAll`,全部收紧(D6 / D16)。
- **2026-11-09｜网络切换暴露「能 load 一用就崩」死循环**:4 个 kiro 会话可 `session/load` 但 8 秒必断,无限重试,补齐内存连续 3 次 `error` 后主动新会话恢复(D6 2026-11-09 修订)。
- **2026-11-18｜过宽 load 降级误弃上下文**:三引擎审查指出任何协议级拒绝都降级会把暂时性错误变丢会话,收窄为仅明确「会话不存在」才降级(D6 2026-11-18 修订)。
- **2026-11-19｜Codex 取消竞态致 `turn/interrupt` 永不发出**:取消早于 `turn/start` 回复时未知 `turnId` 直接返回,补齐回复到达后补发中断及 300ms 延迟回归(D2 2026-11-19 修订)。
- **2026-11-25｜Kiro v3 刚建会话 `effortLevel` 延迟就绪且非法值静默成功**:真机探针发现新建/重连后约 40–240ms 才补出 `effortLevel`,且非法值回成功不报错,改为配置期校验 + 按回复核对有限重试(D34)。
- **2026-11-25｜宿主 `resolveExecutable` 吞掉权限错误**:核对实现发现无执行权限/同名目录均报成找不到,与原设计假设相反,据此修正 D31 文档与改派说明(D31 2026-11-25 修订)。
- **2026-11-26｜撤销误拦 `wait_agent`**:漏读官方 `wait-agent.ts` 的 inbox 提前唤醒逻辑,错把 `job_output` 的 600s 阻塞假设套到 `wait_agent`,0.7.1 撤销拦截(D22 2026-11-26 修订、提交 `2c66d7b`)。
- **2026-11-26｜独立 `skill` 开关发布 15 分钟即撤并**:仅开技能加载不开只读文件会导致无法读 `references`,0.6.0 合并进 `readOnlyFs`(D37 2026-11-26 修订、提交 `4af44ab`)。
- **2026-11-26｜agy 1.5.13 探针推翻 `effortLevel` 复用假设**:实测 `effortLevel` 报 `-32602`,须走 `thought_level`(四档、无 `max`),且跨进程 `session/load` 会回到默认 `high` 须重连重设(D40、提交 `caa7546`)。
- **2026-11-26｜发版脚本现敲累计 7 类错**:管道吞退出码、短 sha 误判、缺 `logs_url`、先打 tag 再等 CI、Linux 专属 `/proc/loadavg`、单键覆盖多条标志,沉淀为 `scripts/release.mjs` 与 skill(提交 `ca11b54`、`57a057b`、`f3fad81`)。
- **2026-11-26｜D46 裸 `@Remote` 被识别为 unary**:SRC 反射不从 `async *` 推断流模式,改为 `@Remote({ mode: 'stream' })` 并补真实 Gateway 端到端测试(D46、提交 `8f0d65c`)。
- **2026-11-26｜D47 两路合并暴露重复 mock/导入与 `DisclosureRow` 假按钮**:Vitest 未拦截的重复键与 `DisclosureRow` 整行即按钮行为经 `tsc` 与真组件核对修净(D47、提交 `501fcda`)。
- **2026-11-27｜只读 `watch` 误套写操作 owner 校验**:详情页能看跨主会话历史却看不到实时输出,0.7.4 改回仅按存在性校验(D44 修订、提交 `7a1ce33`)。
- **2026-11-27｜0.7.5 误诊 `without inject` 为父作用域 `scope.get('remote')`**:在 `inject(['remote'])` 内捕获整个 `remote` 对象并加了只盯变量名的源码断言,实际 0.7.2–0.7.7 仍持续在 `remote.acpResume` 上触发 `cannot get property "remote.acpResume" without inject`(提交 `a9232eb`)。
- **2026-11-27｜探针证伪 `backends.*.model` 标 `volatile` 与 `configEditor.edit` 热改**:证实字典子项不可标 `volatile`、写普通字段必销毁池杀在途轮,改走顶层 `backendDefaults` 字典(D48、提交 `6f8f0ce`)。
- **2026-11-27｜详情页单滚动容器触发约 7.8 Hz GPU 瓦片闪白与顶缝漏字**:录屏逐帧抓出跨秒同像素行水平半字裁切,0.7.6 拆分隔离滚动区、离屏停动画并稳定在途快照,待真机复核(D49、提交 `45b0faf`)。
- **2026-11-27｜后端额度耗尽与通用故障混标为红「出错」**:Codex `usageLimitExceeded` 实发后暴露调度模型与面板无法区分「换后端/等重置」与代码故障,0.7.7 新增宿主侧 `failure-class.ts` 分类与橙色「额度耗尽」标注、原文不回显,agy/kiro 通用正则待样本校准(D50)。
- **2026-11-27｜根治 `remote.acpResume` `without inject` 与手抄测试缺口**:确认 `remote.<namespace>` 须在 `inject(['remote.acpResume'])` 作用域内现场读取,并查出初版 `live-gateway-consumer.spec.ts` 手抄修法未加载 `src/client/index.ts`;改为真实 `Gateway` + `ClientGateway` 加载真实入口并做红/绿变异对照,同步补齐 `$mount` disposer 顺序释放与 abort 感知(`src/client/index.ts`、`tests/live-gateway-consumer.spec.ts`)。
- **2026-11-27｜误用 kiro 的 `_session/steer` 探针误判 agy 不支持插话**:只探私有方法收到 `-32601` 遂断定 agy 无插话能力;查阅 1.5.0 changelog 并经四组 `agy 1.5.18` 真机实测确认其采用在途并发 `session/prompt` 代次接力,0.7.9 落地 `prompt-handoff`、版本门禁(`>= 1.5.0`)与列表三态 `steer` 能力标注(D19 修订、D51)。
- **2026-11-30｜`lingee-cli` 接入排障证伪 SDK 断链假设并补齐三处缺口**:直连 `openAcpConnection` 与日志溯源证实 `lingee-cli 0.1.7` 通知全兼容 SDK 1.4.0,真实失败系上游 503 经 JSON-RPC `-32603` 返回被 `prompt()` 误归为 `category: transport`(且核实 SDK `jsonrpc.js:778-791` 会捕获通知 `ZodError` 并向 `console.error` 泄露 `message.raw`);0.7.10 落地入站 `validateSessionUpdate` 过滤、`prompt()` `protocol`/`schema` 诊断细分及解释器包装型后端 `[interpreter, script, '--version']` 探测(D52)。
- **2026-11-30｜上游 503 经 `-32603` 返回无结构化 `data`,按实发样本收窄识别并走模型指引**:`lingee-cli` `OpenTurn` 失败时轮次未启动但 `-32603` 不带结构化 `data`,不做自动重试;0.7.11 扩展 `FailureKind` 加入 `upstream-unavailable`(只认实发 `-32603` + `start turn:` 与预留结构化 `data`,不写泛化 503 正则),配模型指引 `safe to send again` 与面板橙色「上游暂不可用」(D50 修订)。
- **2026-12-01｜D54 远端会话清理:两个「看似通过」的断言都是摆设,变异对照揭穿后才真守住**:① mock 用普通 `Error` 注入 marker,SDK 包成 `Internal error`,「不回显」恒真——改用 `RequestError` 后 marker 才抵达宿主,去掉包装才真红;② 把 `listSessions` 挪进 `implementation` 对象却没在 `agent()` 链上注册,mock 回 `Method not found`,真机通、mock 红,误判为宿主 bug。两个标题 `{backend}` 未插值的真 bug 由面板用例抓到。教训:**变异对照不是仪式,今天两条摆设断言都是它揭穿的**。
- **2026-12-02｜列表卡 loader 不停致三进程合计约 100% 单核**:D49 只给详情页接了离屏停摆,列表卡、团队卡、工作流区块约 6 个 `StateDot` loader 一直在转;且暂停规则只随详情页注入,列表单挂属性无效。0.8.1 加不传 root 的 `useInView`、列表面板自己注入规则,实际降幅待真机复测(D55)。
- **2026-12-02｜方案「永远 play-state 暂停」被真机探针证伪**:D56 任务书推荐给列表 loader 永远挂 `data-detail-offscreen`;真实时间 Chrome 探针显示官方 `syncSpinner` 设 `startTime` 后 play-state 失效,loader 照转,jsdom 全绿。0.8.2 改用 `[data-dot-still] * { animation: none }`,列表区不再有转动的 loader;顺带查出 D55/D49 对「标记后才挂载的 loader」同样无效(D56、D55 补记)。
- **2026-12-02｜两次凭印象写 ID/产物路径规则翻车**:① 未核对宿主真实 `session-<uuid>` 格式,截前 8 位会全变 `session-`,0.8.3 改由 `shortOwner` 剥离前缀再取 8 位并用宿主同形 ID 锁住回归(提交 `e7c8a14`);② 凭印象把单文件打包产物 `lib/client.js` 写成 `lib/client/` 目录。教训:先看真实 ID 与 `ls lib/` 产物,再写规则。
- **2026-12-04｜D59 新套件首跑 2 例夹具错**:直接调 `execute` 仍过 schema 校验、带 `agent` 的后台 send 需要 agent 注册表,修正夹具后由变异组还原跑复验(D59,见第四节第 13 条)。
- **2026-12-04｜在途流式 Renderer 156.7%**:时间线零 `memo` 且帧经 Gateway 以 JSON 到达、每帧全新对象;只修宿主快照引用无效,改为客户端收帧处按块身份对齐 + 视图 `memo`,40 块 × 20 帧渲染 800 → 20(D62,见第八节第 5 条)。
- **2026-12-04｜新客户端模块顶层读图标,两个入口套件加载即失败**:D63 `tool-view.tsx` 顶层 `<IconSendOutlineRegular />` 让缺该导出的 primitives 替身在导入时抛错,改为首次渲染才建(D63,见第四节第 14 条)。
- **2026-12-07｜workflow.spec 全量偶发红,根因是 mock 会话表非原子写**:兄弟进程启动时读到被截断的空表、在 initialize 前退出;时间放大探针 100% 复现,改为临时文件 + 改名后消失(D68,见第四节第 3 条补记)。
- **2026-12-08｜「部分过程未保留」:64 个工具块的上限 25 秒就满,落盘 75% 的轮被截**:改为按正文字节预算先省略输出、再丢块,落盘同序,提示按计数放在轮次头部(D75,见第八节第 6 条)。
- **2026-12-08｜1.4.0 工具卡展开态仅凭 jsdom 放行致四类渲染失调**:未在真实浏览器点开工具卡验收,导致裸 `CommandText` 横滚、紫红 `JsonTree`、14px 正文输出与命令重复一并上线;1.4.4 对齐 DSH `ToolRow`（执行类统一单张换行 `TerminalBlock`、通用卡单字阶两列 `.ioCard` 配内缩滚动条）并经 `ego-browser` 416px 实机截图验收,确立「交互展开态 UI 改动必真机截图验收」永久规矩(D84,见第四节第 15 条)。
- **2026-12-09｜D89 顶栏直聊独立审计暴露生命周期与非快乐路径 UX 盲区**:kiro 审计查出直聊标记内存态重启丢失、无工作区回落 `process.cwd()`、设置变更中拒发漏判、引导卡关着也轮询 115 次、起始页签重挂载双启动 5 项实现/CPU 缺陷并先行修净;UX 自省分诊 10 条建议后落地 8 项（顶栏图标去撞形、被动缓存标默认后端、未就绪后端灰显附原因、报错/空菜单跳后端状态、角色引导计时、起始页签换后端、「直聊」徽标 `title`、关闭态显式说明）并驳回 2 项,沉淀「入口 UI 必同审宿主邻近图标与非快乐路径」(D93,见第四节第 17 条)。
