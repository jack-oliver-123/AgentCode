# 渐进式 Skill 能力包与隔离执行 Plan

## 绑定输入

- `docs/task11/spec.md`: `e799f86ffaee643211f34a5c5e314ee987cb09fb`

## 方案摘要

采用“全局不可变 package catalog + 顶层 run 固定 `RunSkillSnapshot` + session 级 SkillRuntime + 每次 Provider 请求从 run 快照解析 execution environment”的方案。

Skill package 的加载、激活和 package provenance 只由 `SkillCatalog`/resource control path 建立。catalog 将 bundled、用户级和项目级定义解析成带来源和 SHA-256 的不可变快照，`SkillWatcher` 只负责触发完整重载，不能直接修改 active 状态。普通 workspace 工具仍可能按用户权限读取项目 Skill 源文件，但只能产生 live ordinary output。每个 `ChatSessionController` 拥有独立 `SkillSessionRuntime`，负责 shared 激活集合、参数绑定、归档和 isolated 子运行，因此 `/clear`、session resume 和 PermissionManager 的 session 边界保持一致。

`ChatSessionController` 在顶层 run 接受输入后、任何 compact/Provider 工作前，从当前 catalog 与 session active 状态构造不可变 `RunSkillSnapshot`。AgentLoop 在每个 Provider 请求前调用只读 `resolveEnvironment(runSnapshot, runActivations)`；显式激活可在下一迭代从同一 package 快照生效，外部热更新只能影响下一个顶层 run。`activate_skill` 使用专用 control handler，既形成调度屏障，也把 isolated 子运行的流式事件沿 AgentLoop async generator 传给现有 TUI。

工具白名单由独立 `createScopedToolRegistry()` 包装现有 ordinary registry，不扩展 `ToolRegistry` 公共接口。包装同时限制 declaration 与 `get()`，并可把被明确选择的隐藏 MCP 工具提升成当前请求 declaration。`activate_skill` 与 `read_skill_resource` 不进入普通 `ToolDefinition`/`executeToolCall()` 通道；模块私有的 `ControlToolRegistry` 同时持有 Provider declaration 与 handler，AgentLoop 在 ordinary registry 之前按保留名称分派。MCP/Skill 即使构造同名 ToolDefinition 也只能被拒绝，不能伪造系统 capability 或绕过 PermissionManager。

核心 `CommandRegistry` 保持 sealed。动态 Skill 短命令由 `SkillCommandRegistryView` 维护不可变 generation，再与核心 registry 组成 `CompositeCommandRegistryView`。所有显式 Skill 调用最终走稳定 `/skill` operation；短命令只是同一 operation 的动态别名。运行中调用写入 Queue v2 的 typed Skill payload，执行时重新对账来源和当前定义。

未采用的方案：

- 不把 AgentCode 策略写成嵌套 `metadata.agentcode` 对象，因为 Agent Skills 规范要求 metadata value 为字符串。
- 不把 `allowed-tools` 复用为可见白名单或权限授权，避免改变标准语义和引入隐式提权。
- 不把 Skill 正文作为普通 tool result 永久堆进 Provider messages；正文由动态 system context 承载，避免 compaction 后重复、停用后残留和参数提权。
- 不在 isolated Skill 的普通工具调用内部隐藏运行 child loop；那会阻断 TUI 流式状态、Steer 和 typed Stop。
- 不让 watcher 原地修改 catalog map；半写文件、rename 窗口或单项失败不能产生混合 generation。
- 不修改 sealed registry 使其可变；组合快照保留现有 parser/dispatcher 的确定性和已建立的核心命令不变量。
- 不为 v1 引入通用 subagent、插件系统、远程 Skill 安装器或新的脚本沙箱。

## 组件与职责

| 组件 | 职责 | 依赖 |
|------|------|------|
| `SkillSchema` | 严格解析 frontmatter、AgentCode 扁平 metadata、占位符和组合约束 | `yaml`, `node:crypto` |
| `SkillPackageReader` | 安全读取完整包、拒绝链接、构造内容哈希 manifest、计算 definition/resource/package hash | `shared/safeFs`, `node:path` |
| `SkillPrivateStore` | 创建跨平台私有 child/materialization 分区、验证 owner/ACL/mode、生成不复用的一次性 materialization 与清理 | `node:fs`, platform ACL port |
| `SkillCatalog` | 扫描五级来源、确定优先级、按启动期固定工具目录校验、发布 immutable generation 和诊断 | `SkillSchema`, `ToolRegistry` |
| `SkillWatcher` | 有界监听 root/全部候选目录、150 ms 防抖、2 秒 root/最近父目录/全候选 fingerprint polling、完整 reload 与 dispose | `node:fs`, `SkillCatalog` |
| `SkillPromptRenderer` | 渲染目录、active shared SOP、资源索引和参数 binding，不泄漏绝对路径 | `SkillCatalogSnapshot`, `SkillSessionSnapshot` |
| `SkillSessionRuntime` | 管理单 session shared 激活、版本对账、持久化 activity、调用路由和当前 child | `SessionArchivePort`, `SkillCatalog` |
| `SkillHistoryBuilder` | 复制 none/recent/summary 历史，保留完整 turn 和 tool pair | `ContextManager` 边界函数, Provider |
| `SkillRunController` | 执行 isolated child loop、模型覆盖、Steer/Stop、结果摘要和 child archive | `runAgentLoop`, `SkillHistoryBuilder` |
| `SkillRunArchive` | 在已验证私有 workspace 中持久化 child transcript、完成/失败/中断状态和引用 | `SkillPrivateStore` |
| `ControlToolRegistry` | 以不可扩展的内部 control plane 注册 activation/resource declaration 与 handler | `AgentLoop`, `SkillSessionRuntime` |
| `SkillControlHandler` | 处理 activation batch、激活屏障和 child 事件上送 | `SkillSessionRuntime`, `AgentLoop` |
| `read_skill_resource` | 按 run package manifest 读取或 materialize 资源，拒绝 stale hash | `SkillPackageReader`, `SkillPrivateStore` |
| `ScopedToolRegistry` | 按 mode 与 Skill 名单限制 declaration/get，提升选中的隐藏 MCP declaration | `ToolRegistry` |
| `RunSkillSnapshotFactory` | 在顶层 run 开始时固定 catalog/package/tool universe 与 active set | `SkillCatalog`, `SkillSessionRuntime` |
| `IterationEnvironmentResolver` | 从固定 run snapshot 与本 run 激活结果组合 system、model、ordinary registry 和 control declarations | system prompt builder, Skill runtime |
| `SkillModelResolver` | 复用当前 Provider 实例，按严格 context-window 前缀表解析 isolated model | `context/contextWindow` |
| `SkillCommandRegistryView` | 从 catalog generation 生成无冲突短命令的动态只读索引 | command types |
| `CompositeCommandRegistryView` | 合并 sealed core 与动态 Skill 命令，统一 lookup/list/suggest | core registry, Skill registry |
| `/skill` 与 `/skills` handlers | 显式调用、诊断、show、deactivate、reload 和 panel actions | dispatcher, catalog/runtime |
| Queue v2 | 持久化普通 prompt 或 Skill invocation，迁移 v1，执行时对账 | `SessionQueueStore` |
| Skill runtime UI | 展示 catalog/active/child 状态、typed activity 和诊断，保持单列布局 | `AppRuntime`, Ink components |
| bundled packages | 提供 `commit`、`review`、`test` 的真实标准目录包 | npm package files |

## 交互与数据流

### 1：启动、发现与工具依赖校验

```text
bootstrapApp
  -> 创建 base ToolRegistry 与 MCP manager，完成本进程唯一一次工具目录快照
  -> SkillCatalog.open(projectRoot, homeDir, bundledRoot)
       -> SkillPackageReader 严格读取候选
       -> 按来源优先级生成 effective/shadowed/quarantined
       -> 对 base ToolRegistry.list() 精确校验 visible-tools
       -> bundled invalid => 抛 fatal startup error
       -> user/project invalid => 保存诊断
       -> 原子发布 SkillCatalogSnapshot generation=1
  -> 创建 SkillWatcher
  -> 创建 sealed core registry + dynamic Skill command view
  -> 为每个 session controller 创建独立 SkillSessionRuntime
```

`SkillCatalog.open()` 在 MCP 初始化之后完成最终工具依赖校验，避免把尚未初始化的工具误报为不存在。可以先并行读取候选文件，但在 base/MCP registry 可用前不发布可执行 snapshot。v1 不订阅运行期 MCP tool-list 变化；连接或工具列表修复后通过进程重启重建目录，`/skills reload` 只重读包并复用固定工具快照。

`definitionHash` 使用原始 `SKILL.md` bytes 的 SHA-256；`resourceHash` 使用 held handle 的 bytes。资源 entry 是 `{path,type:'directory',size:0,sha256:null}` 或 `{path,type:'file',size,sha256}`，`SKILL.md` 不重复进入资源 entry；path 做 NFC、统一 `/` 并按 UTF-8 bytes 排序。所有 digest wire 值，包括 `definitionHash`、file entry `sha256`、`resourceHash`、`packageHash` 和 checksum，都必须是恰好 64 个 ASCII 小写十六进制字符。`packageHash` 固定为无 BOM/无尾随换行 UTF-8 `JSON.stringify({schema:'agentcode-skill-package-v1',definitionHash,resources})` 的 SHA-256，属性插入顺序如式中所示，并提供跨 Windows/POSIX golden vector。读取资源时必须匹配 run-start manifest，不能按旧 packageHash 返回新 bytes。catalog generation 在 packageHash、诊断或 effective precedence 变化时增加。模型只看到 Skill name、description 和短 source label，不看到本地绝对路径或完整 hash。

`sourceId` 使用 `scopeKind + ':' + normalizedRelativePackagePath + ':' + skillName`；路径分隔符统一 `/`、字符串 NFC，Windows compare key 统一小写，绝对 project/home 路径不持久化。扫描器从同一个 `SkillLimits` 模块取得 128/256/depth 8/256 KiB/2 MiB/8 MiB/64 MiB 上限。它先对所有候选做不读内容的 metadata/stat prepass；bundled 按路径排序先保留预算，超限在启动期 fatal、运行期保留 last-good 并 degraded；其他候选按 scope 优先级和规范相对路径排序，只有整包 declared bytes 放得下剩余预算才读取，否则以 `rescan_budget_exhausted` 隔离且读取 0 bytes。读取期 metadata 漂移产生 `candidate_changed_during_scan`。整个 candidate 状态集完成后才原子发布，prompt 显示截断不影响 packageHash。

### 2：Provider 请求前环境重建

```text
ChatSessionController.submitUserText
  -> SkillSessionRuntime.reconcile(current catalog) 并持久化 update/invalidate
  -> RunSkillSnapshotFactory.capture(catalog, active set, mode, fixed tool universe)
  -> pre-loop offload / compact（使用同一顶层 AbortSignal）
  -> runAgentLoop(input, runSnapshot, deps.resolveEnvironment)
       -> iteration boundary
       -> 合并 runSnapshot + 本 run 已持久化 shared activations
       -> buildSystemPrompt(base modules + run catalog + active SOP)
       -> createScopedToolRegistry(base, mode, active whitelist)
       -> ControlToolRegistry.listApplicableDeclarations(run state)
       -> ContextManager.setSystemContextEstimate(system)
       -> Provider.stream(environment snapshot)
```

`AgentLoopEnvironment` 在一次 Provider 请求、响应解析及随后工具执行期间固定。下一次 iteration 只能看到本 run 已成功持久化的显式激活；catalog 热更新、外部资源变化、session 管理命令和工具目录变化均不能替换 `RunSkillSnapshot`，只在下一顶层 run 开始前对账。

active SOP module 顺序固定为：identity -> immutable constraints -> active skills -> task mode/actions/tools/output -> project context/rules/custom instructions/memory。Skill 内容不能覆盖核心 constraints；renderer 在每个 Skill 外包裹 name、source、packageHash 和相对资源说明。

现有 `ContextManager` 的 dormant `SkillContextSource` recovery path 不接入新正文。动态 system 已在每次请求重建正文，若同时把正文写入 compacted Provider messages，会导致重复和停用后陈旧指令。实现时移除该未使用 recovery body 路径或保持空 source，并增加动态 system 字符估算接口，使激活发生在首次 token usage 前也不会低估自动压缩水位。

### 3：模型激活 shared Skill

```text
Provider -> tool call activate_skill(name)
AgentLoop -> 发现 control handler / iteration barrier
  -> 拒绝同一响应中的 ordinary calls（生成可重试 tool result）
  -> SkillControlHandler.activateShared(name, currentRun)
       -> 只从 RunSkillSnapshot 解析 definition/package
       -> 校验规范预算、source/packageHash；Agent mode 只在 environment 中与 visible-tools 求交集
       -> append skill.activated activity（先持久化）
       -> 原子更新 session active set
       -> 返回精简 activation result
AgentLoop -> 下一 iteration resolveEnvironment
  -> SOP 出现在 system
  -> tools 变为 mode ∩ active whitelist union
```

同一响应只包含多个 shared activation 时按 call 顺序串行执行。每个 activity 独立持久化；已成功激活的前项不会因后项失败回滚，但每个 tool result 都准确反映状态。batch 混合 shared/isolated 或包含多个 isolated 时先整体校验并整批返回 `ambiguous_activation_batch`，不写 activity、不启动 child。重复名称只更新 lastUsedOrder；如果无需写 activity 就返回 `already_active`，不产生重复正文。

### 4：用户显式调用 shared Skill

```text
InputRouter -> /skill commit "message" 或 /commit "message"
CompositeCommandRegistryView -> Skill CommandDefinition
CommandDispatcher preflight
  -> 空闲时按当前 catalog source/packageHash、合法 Agent mode、预算、run policy 校验并捕获 run snapshot
AppCommandExecutor
  -> 空闲：SkillSessionRuntime.activateAndPrepareInvocation()
       -> append activation activity
       -> 构造 providerContent + uiText + provenance=skill-invocation
       -> AppSessionRuntime.launchSkillInvocation()
  -> 运行中：Queue v2 add({kind: skill, sourceId, name, rawArguments, argv})
```

显式 invocation 的 system SOP 保持模板原文；binding renderer 生成 user-role 结构化绑定。Provider 使用 `providerContent`，TUI/archive 使用 `uiText` 显示用户原始短命令。`$ARGUMENTS` 与 `$0..$9` 只作为 binding 值，不执行字符串表达式，也不进入 system。

### 5：模型激活 isolated Skill

```text
Provider -> activate_skill(name=isolated)
AgentLoop -> SkillControlHandler (barrier)
       -> SkillRunController.run(request, parent RunSkillSnapshot)
       -> 设置 activeChild / Steer sink
       -> SkillHistoryBuilder 生成历史（同一 Stop signal）
       -> SkillModelResolver 解析同 Provider model/context window
       -> 创建 child ContextManager + exact scoped registry + 同 package snapshot
       -> child runAgentLoop，逐事件 yield SkillRunEvent
       -> SkillRunArchive 在已验证私有 workspace 串行写 child records
       -> 生成 bounded result summary
       -> 清除 activeChild
  -> control handler 返回 summary tool result
AgentLoop -> 把 summary 作为 activate_skill tool result 加入父 messages
  -> 父模型继续生成最终主回答
```

`SkillControlHandler` 是 async generator handler，不是普通 ToolDefinition 的不可观察 Promise。它把 child 的 thinking/tool/retry/token/stop 状态映射成新增 AgentLoop skill events，`ChatSessionController.applyAgentLoopEvent()` 因而可以像现有流式事件一样持续 yield TUI state。

child registry 不包含主 active shared Skill 工具并集。`read_skill_resource` 只绑定当前 isolated definition；`activate_skill` 在 child 中存在但拒绝嵌套 isolated，shared dependency 激活也不写入主 session，v1 统一返回 `nested_skill_not_supported`，避免递归状态图。

### 6：用户显式调用 isolated Skill

```text
CommandDispatcher -> AppSessionRuntime.launchSkillInvocation
  -> ChatSessionController.submitSkillInvocation
       -> 建立主 user UI/provider invocation
       -> SkillRunController.run 并流式 yield 状态
       -> appendSkillTurnEnvelope(user invocation + assistant summary + skill.result activity)
       -> 主 providerContext 只追加 invocation + summary
  -> workspace.recordTurn()
```

显式调用不先调用主模型，避免为了启动 child 多付一轮。`appendSkillTurnEnvelope()` 使用稳定 `transactionId`，把 invocation、summary、result activity 编码为一条换行终止的版本化 JSONL record 并 fsync；只有 `committed` 才同时发布 main turn 与 workspace turnCount。write/fsync 错误必须用同一 ID 仲裁：`not_committed` 保留调用且不发布主内存状态，`uncertain` 冻结后续 Provider/tool/Queue，不能沿用 warning-only 行为或继续调度。恢复器只展开完整可解析 envelope；framing repair 只截最后 newline 后的 torn bytes，完整未知未来 record 原样保留。child transcript 与 main turn 使用同一 runId/reference，但 child 文件不混入普通 session restore 序列。

### 7：history 选择和结果回流

```text
none    -> []
recent  -> splitCompleteTurns(providerContext) -> 最后 N 个完整 turn
summary -> clone(providerContext) -> no-tools summary request -> 1 条 tagged context message
```

当前 invocation 始终最后追加。recent 不拆 tool sequence；若尾部有不完整 sequence，沿用 session restore 的完整性规则删除不完整尾部。summary 使用 `SkillModelResolver` 得到的 child model（若指定）及同一 AbortSignal，但 tools 为空、toolChoice=none，不修改父 ContextManager 或 providerContext。history、summary input 和 result output 分别使用 spec 的规范 token 公式，超限只按完整 turn 裁剪或在启动前拒绝。

child 最终文本在上限内直接作为 result summary；超限时执行一次 no-tools 摘要。摘要失败回退到 Unicode 安全截断的 finalText，并设置 `fallback=true`。child task 本身失败时不生成成功摘要，只返回 typed failure；已发生副作用在 activity 和 UI 中明确保留。

### 8：白名单、MCP declaration 与权限

```text
baseDefinitions = baseRegistry.list()
modeAllowed      = default ? all : risk=read
skillAllowed     = active shared union 或 isolated exact set
ordinary         = modeAllowed ∩ skillAllowed
ordinaryRegistry = ScopedToolRegistry(ordinary)
control          = ControlToolRegistry.applicableDeclarations(run state)
providerTools    = ordinaryRegistry declarations + control
```

无 active shared Skill 时 `skillAllowed` 视为 all，保留现有行为。`visible-tools` 只声明最大可见集，不声明 required tools；名称存在性只对启动期固定工具 universe 校验，mode 交集移除一个或全部工具都不使 Skill 失效。`ScopedToolRegistry.getProviderDeclarations()` 从 selected definitions 直接生成，因此被选中的 hidden MCP tool 可以显示；`get()` 只查 selected map，因此猜测未选 MCP 名称不会穿透 CompositeToolRegistry。

`ControlToolRegistry` 不是通用可注册 registry：模块只导出由 AgentCode bootstrap 创建的 opaque port，不导出 `register()` 或可构造的 capability 字段。它在闭包内绑定两个保留名称、Provider declaration 与 handler；AgentLoop 先向 control port 查询，再把其余调用交给 ordinary `ToolExecutor`。ordinary/MCP registry 中的同名定义在 startup 被拒绝，任意对象上的 `permissionPolicy`/`scheduling` 字段都没有语义，因此不能通过结构类型伪造免审批能力。

### 9：资源读取与 TOCTOU 防护

```text
read_skill_resource({name, path, mode = 'content'})
  -> 从 RunSkillSnapshot 解析 expected sourceId + packageHash + resourceHash
  -> normalize relative path
  -> open package root / walk components without following links
  -> open target handle
  -> fstat + realpath containment + regular-file + nlink=1 check
  -> bounded read from held handle
  -> second fstat + fingerprint + expected resourceHash check
  -> content: 返回有界严格 UTF-8；否则 typed materialization_required
  -> materialize: 写入新的 session-private materializationId 路径，fsync 并从目标 held handle 复核 hash
  -> return discriminated content/materialized result
```

工具 wire schema 为 `{name:string,path:string,mode?:'content'|'materialize'}`。`content` 返回 `{kind:'content',content,encoding:'utf-8',size,resourceHash,packageHash}`；binary/invalid UTF-8/超过 256 KiB 返回 `materialization_required`。`materialize` 返回 `{kind:'materialized',materializationId,path,size,copiedSha256,packageHash,mutableBySessionOwner:true}`，单资源仍不得超过 2 MiB；未知 mode 返回 `invalid_resource_mode`。工具不先校验 path 再按名称重开，避免验证后被替换。Windows 路径拒绝盘符、UNC、设备 namespace 和大小写逃逸；任意 link count 或 hash 漂移返回 typed stale/unsafe error。资源 manifest 只向模型列有界相对路径、类型和大小，但 run snapshot 持有完整 hash manifest。

每次 materialize 都创建新 `materializationId`，不按 hash 复用旧副本；loader/control tool 永不返回原包绝对路径。v1 不新增 OS sandbox，所以普通 `read_file`、`search_code` 或 `run_command` 仍可能猜中项目 Skill 路径并读取实时 workspace；这些 bytes 只能记为 ordinary live output，不能替换 pinned SOP、进入 `read_skill_resource` 响应或继承当前 package/resource provenance。POSIX `0600` 与 Windows owner ACL 只提供跨主体隐私，同一 session owner 可以修改副本。因此 `copiedSha256` 只证明返回前复制结果，不能证明稍后普通工具实际执行的 bytes；普通命令仍经 PermissionManager，审计记录不得把路径消费冒充为受控 hash-bound execution。测试会先篡改旧副本，再确认下一次 materialize 使用新路径和正确 source bytes。

### 10：hot reload 与 active 对账

```text
fs event burst -> debounce -> catalog.reload()
  -> 扫描全部 roots
  -> 构建 candidate snapshot
  -> bundled fatal candidate? 保留当前运行快照 + fatal diagnostic
  -> user/project invalid? candidate.quarantined
  -> atomic publish generation N+1
  -> subscribers 更新 command view/runtime status

next top-level run start -> SkillSessionRuntime.reconcile(snapshot)
  -> same source + new valid packageHash: append skill.updated -> 更新 active snapshot
  -> missing/invalid/source changed: append skill.invalidated -> fail-closed remove
```

启动期 bundled invalid 抛错；运行期 bundled 文件异常不会让 watcher 抛出未捕获错误或把当前 run 快照置空，而是标记 fatal/degraded，阻止新 invocation，并在下一顶层 run 停用受影响 active Skill。metadata prepass 为 effective、shadowed、quarantined、over-budget 和半写候选都生成观察描述。watch set 先放所有 root 与尚不存在 root 的最近父目录，再按 scope/path 稳定顺序放候选内目录，最多 1,024 个 handle；超限标记 `watch-degraded` 并依赖 poll，而不是遗漏诊断。

2 秒 poll 同时覆盖所有 root、尚不存在 root 的最近父目录和全部已发现候选。root/parent fingerprint 包含相关目录项名称与 file identity，用来发现丢失创建事件后的新 root/package；candidate fingerprint 递归包含规范 path/type/size/mtime/ctime/file identity/nlink。变化或无法可靠读取都只触发完整 rescan，因而新包创建事件丢失以及 quarantined candidate 原地修复、没有 rename 且 fs event 丢失时都能恢复。150 ms 防抖、manual reload 和 poll 共用同一串行 reload chain，发布后原子重建 watch set。可测可见时间是 detection + debounce + actual rescan；8 MiB 本地 fixture 要求 rescan <=350 ms，因而最迟 2.5 秒，较慢扫描显示进行中/降级。dispose abort watcher/poller 并等待正在提交的 reload。

### 11：session archive 与 restore

新增 activity：

```text
skill.activated
skill.updated
skill.deactivated
skill.invalidated
skill.run.started
skill.run.completed
skill.run.failed
skill.run.stopped
```

shared activity 保存 `name/sourceId/packageHash/previousPackageHash?/reason/createdAt`。isolated completed 保存 `skillRunId/name/sourceId/packageHash/childArchiveRef/summary/fallback/createdAt`。只保存相对 child archive ref，不保存绝对路径。

`SessionRestore` 继续容错跳过未知 record；按 activity 原顺序 fold active set。恢复时把 fold 结果交给 `SkillSessionRuntime` 与当前 catalog 对账。`ProviderTextMessage.provenance` 扩展为 `steer | skill-invocation | skill-result`，并增加内部 `uiText`，provider adapters 只序列化 role/content，archive 保存 provenance/uiText。只有 steer 不形成 turn boundary；skill-invocation 是真实用户 turn。

`ContextManager`、turnCount 和 `splitCompleteTurns()` 明确只把 provenance=steer 排除，Skill activity 不进入 Provider messages。显式 isolated main turn 通过带稳定 `transactionId` 的单条 `skill-turn` envelope 保存 user+assistant+activity；shared activity 使用稳定 `recordId`。恢复器验证完整、已知 envelope 后才同时重建 providerContext 与 TUI；未知但换行终止的完整未来 record 按 bytes 保留、语义跳过，只有最后一个换行后的 torn bytes 可由 framing repair 删除。

`SkillPrivateStore.openSessionWorkspace()` 在 child Provider 调用前建立 `archive/` 与 `materialized/` 分区。POSIX 对每个对象 read-back 当前 uid owner，验证目录 `0700`、文件 `0600`；Windows 通过可注入 ACL port 设置并读回 owner SID 与 allow DACL。私有根必须关闭来自其外部父目录的继承，并仅设置当前用户/SYSTEM 两条可向下继承的显式 allow ACE；子目录/文件可以只继承自这个已验证私有根，但 owner 必须仍为当前用户、allow SID 集必须仍精确等于当前用户/SYSTEM，且不得存在来自根外的 inherited allow。验证失败即拒绝 isolated/materialize。materialized 文件对 owner 可写是公开语义，不作为 archive commit 证明。`SessionCleaner` 删除父 session 时联动删除 workspace，并只清理无 archive 引用且超过 24 小时的 orphan；paused/可恢复 session 永不按 orphan 删除。

child archive 总上限 32 MiB，其中 64 KiB 只供唯一 terminal record；单条非终态 record 最大 256 KiB，每个 Provider/tool operation 的非终态归档 allowance 最大 512 KiB。每条普通非终态 append 都先验证 `currentBytes + recordBytes + 64 KiB <= 32 MiB`；任何 Provider/tool 开始前还要求 `currentBytes + 512 KiB + 64 KiB <= 32 MiB`。任一条件不满足时不写该非终态或启动可能产生副作用的 operation，直接写入并 fsync 不超过 64 KiB 的 `archive_limit` terminal。Provider 在本次 allowance 耗尽时 abort；已经获准启动的工具结果必须在预留的 512 KiB 内以有界、redacted record 收口。

默认 Windows ACL port 只使用 `execFile` 参数数组，不插值 shell：以 `whoami.exe` 取得 account name，以 `whoami.exe /user /fo csv /nh` 严格解析当前用户 SID；对新建私有根先运行 `icacls.exe <dir> /inheritance:r /grant:r *<userSid>:(OI)(CI)F *S-1-5-18:(OI)(CI)F`，确保从受限父目录继承权限时当前 owner 也具备 `WRITE_OWNER`，再运行 `icacls.exe <dir> /setowner <account>`。read-back 通过 `powershell.exe -NoProfile -NonInteractive -Command <static-script>`，目标路径仅由专用环境变量传入；脚本把 owner 和每个 ACE 的 SID/type/rights/inheritance/source 作为 JSON 输出。root helper 要求 owner SID 精确等于当前用户、allow SID 集精确等于当前用户和 SYSTEM、没有从外部父目录继承的 allow；child helper 允许来自已验证私有根的继承，但拒绝其他 SID 或根外来源。命令缺失、DACL 设置失败、setowner 失败、输出不可解析、owner 不符或额外 allow 均 fail closed。

真实 Windows ACL smoke 只在具备双主体 fixture 的发布 runner 上计为通过：runner 预置一个无管理员权限、SID 不同的 probe account，用该凭据启动只读 Node helper 访问 workspace，预期 Win32 access denied；证据记录 owner SID、probe SID、ACL JSON、helper exit/error。缺少该 runner 时状态必须是 blocked，不能用 mock 或仅 `icacls` 文本冒充平台通过。

### 12：typed Queue v2 与 durable generation

```typescript
type SessionQueuePayload =
  | { kind: 'prompt'; text: string }
  | {
      kind: 'skill';
      name: string;
      sourceId: string;
      rawArguments: string;
      argv: readonly string[];
    };

type SessionQueueStateV2 = {
  schemaVersion: 2;
  generation: number;
  mutationId: string;
  paused: boolean;
  items: readonly {
    queueItemId: string;
    createdAt: string;
    agentMode: string;
    status: 'queued' | 'running';
    payload: SessionQueuePayload;
  }[];
  checksum: string;
};

type QueueMutationResult = {
  mutationId: string;
  queueItemId?: string;
  status: 'committed' | 'not_committed' | 'uncertain';
  generation?: number;
};
```

schema v1 `{text}` 读取时在内存迁移为 generation 0 的 `{kind:'prompt',text}`；第一次状态变更成功提交 v2 后才允许清理 legacy 文件。每次 add/remove/clear/pause/resume/startNext/complete/fail 在任何 I/O 前创建稳定 `mutationId`；add 同时创建与本次逻辑操作绑定的 `queueItemId`，自动重试必须复用二者。下一状态使用固定字段顺序和无 checksum 字段的规范 JSON 计算 SHA-256，再加入恰好 64 个 ASCII 小写十六进制字符的 checksum；序列化后的单个 state 必须不超过 `MAX_QUEUE_BYTES`，否则在报告 add 成功前拒绝。

`SessionQueueStore` 在 session 私有 `queue-v2/` 中直接 exclusive-create 最终文件 `<zero-padded-generation>-<mutationId>.json`；generation 必须大于目录中所有文件名携带的 generation，包括 torn、checksum 错误和 schema-invalid 文件，因此编号永不复用、任何目标永不覆盖。提交顺序是 `writeAll -> file fsync -> close -> POSIX directory fsync -> reopen/parse/checksum read-back`；Windows 同样以 exclusive create 建立最终目标并执行 file fsync/read-back，不依赖覆盖式 rename。只有完整链路成功才交换内存状态并返回 `committed`。v1 的 crash contract 明确限定为进程 kill/异常退出注入，不把断电或存储控制器丢写声称为已验证。

任何 final file 创建后的 write/fsync/close/directory-fsync/read-back 错误都先把 store 置为 `queue_io_uncertain`，同步禁止全部 Queue mutation 与 startNext/drain，不能把失败返回给上层后继续使用旧内存状态。随后以同一 `mutationId` 只读扫描并重新 fsync 仲裁：目标是唯一、完整且匹配本次 mutation 的最高 generation 时采用该 state 并返回 `committed`；目标缺失或无效且前一 generation 仍完整时返回 `not_committed`，但该失败 generation 的编号永久保留；出现同 generation 多目标、目标内容与 mutation 不符、无法重新 fsync 或仍有 I/O 错误时返回 `uncertain` 并保持 paused/frozen，直到 reopen/reconcile 或重启得到确定结论。调用方对 `uncertain` 必须保留用户输入，不可自动发起新 mutation；对 `not_committed` 的自动重试复用 `mutationId/queueItemId`，store 以 `queueItemId` 幂等去重并选择新的、更大且从未使用的 generation。

至少保留最新两个有效 generation；旧文件清理只在新 generation 确定 committed 后 best-effort 进行，失败产生诊断但不删除最新两个。恢复忽略 torn、坏 checksum 与 schema-invalid 文件，选择唯一 generation 最大的完整 state；同代存在多个目标时 fail closed 为 `queue_io_uncertain`，不能任意选择。若没有 v2 才读取 legacy。进程重启或 session resume 读到任何非空 Queue 时都强制 `paused=true`；其中 `running` item 先转回 `queued` 并记录 interrupted recovery，绝不自动重放。由此，单次 mutation 的公开结果只有 `committed | not_committed | uncertain`，且任一不确定状态都不会启动 Queue 工作。

`runQueuedItem()` 先通过 startNext mutation 把目标改为 running，只有该 state committed 才根据 payload 选择 `launchTurn` 或 `launchSkillInvocation`。记录的合法 `agentMode` 作为该项 execution policy 冻结；未知 mode 以 `unsupported_agent_mode` 暂停。Skill payload 执行时必须仍由同一 sourceId 生效；hash 可以更新并记录实际执行 hash。执行成功后的 complete/remove、执行失败或 source/定义/mode 错误后的 fail+pause 都取得稳定 mutation ID，并只在目标 state 仲裁为 committed 后更新内存或考虑下一项；not_committed 保留 running/原项并停止本次 drain，uncertain 冻结整个 store。任何路径都不改用 shadowed 候选或在完成 mutation 未确定时启动下一项。

### 13：动态命令和帮助补全

```text
sealed core registry
        +
SkillCommandRegistryView(snapshot generation)
        |
CompositeCommandRegistryView
        -> CommandParser
        -> CommandCompletionService
        -> /help handler
        -> CommandDispatcher
```

核心 lookup 优先；Skill name 与任一核心 canonical/alias 冲突时不进入 short index。Skill 之间的 effective name 已由 catalog 唯一化。动态 command metadata 的 source 为 `{type:'skill', id:sourceId}`，argumentMode=raw，execution=hybrid，activeRunPolicy=queue。

新增核心 `/skill` 和 `/skills`，因此即使短命令冲突或目录预算省略，用户仍有稳定入口。`/help` handler 不再只闭包捕获 `createBuiltinCommands()` 数组，而从 dispatch context 的组合 registry snapshot 读取。completion 增加 Skill names、`/skills` subcommands 和 active names，刷新时复位当前 completion cycle。

### 14：AppRuntime、TUI 与状态

`AppSnapshot` 增加只读 `skills` 分区：catalog generation、counts、active names、watch state、active child。新增 events 只携带安全摘要，不携带 SOP、参数 binding 或 child messages。

`SkillPanel` 复用当前单列 panel 区和现有 InputPane suspend 机制，显示有限条目及诊断；不创建第二个滚动容器。`TranscriptPane` 新增 Skill typed activity 格式；`StatusPanel/StatusService/StatusBar` 显示简短 active 状态。审批或 interaction 打开时 InputPane 仍渲染，现有 runtime control 路由不被 Skill panel 截断。

### 15：bundled 包与 npm 发布

bundled 文件位于仓库根 `skills/commit/`、`skills/review/`、`skills/test/`，入口均为真实 `SKILL.md`。`package.json.files` 增加 `skills`。`resolveBundledSkillRoot()` 从当前 module URL 向上寻找同一 package 的 `package.json + skills`，并允许 bootstrap 测试注入，避免 `tsx src` 与 `node dist` 使用两套常量正文。

三个 bundled 包的 v1 `visible-tools` 固定为：`commit = read_file, glob_files, search_code, run_command`；`review = read_file, glob_files, search_code`；`test = read_file, glob_files, search_code, run_command`。`commit` 不执行 push；`review` 不含 write/execute tools且不替代 core ReviewRunner；`test` 的 `run_command` 继续走 PermissionManager。发布验证使用 `npm pack --dry-run --json` 解析结构化输出，不用字符串猜测。

## 接口与数据结构

### `SkillDefinition`

- 输入：安全读取的 raw `SKILL.md`、source descriptor、resource manifest。
- 字段：`name`, `description`, `body`, `source`, `sourceId`, `definitionHash`, `packageHash`, `execution`, `visibleTools`, `history`, `model`, `placeholders`, `resources[{path,type,size,sha256}]`；directory entry 固定 `size=0, sha256=null`，file entry 为 byte size 与恰好 64 位 ASCII 小写 hex SHA-256。
- 约束：对象深冻结；body 未截断；visibleTools 去重但保留声明顺序；metadata 原值可用于诊断但不进入模型。
- 错误：`SkillDiagnostic`，包含稳定 code、scope、相对 location、field、message 和 recoverable。

### `SkillLimits`

- 单一常量模块实现 spec 的规范值：128 candidates/root、256 entries/package、depth 8、256 KiB `SKILL.md`、2 MiB/resource、8 MiB/package、64 MiB/rescan、4,096 catalog tokens、32 KiB arguments、256 KiB text output、32 MiB child archive、64 KiB terminal reserve、256 KiB nonterminal record、512 KiB Provider/tool operation allowance、150 ms debounce、2 s polling、1,024 watcher handles、24h orphan retention。
- token 预算函数接收 resolved model context window，按 spec 的 `min(fixed, floor(context*fraction))` 公式返回 active/history/summary/result 上限；不得由各组件自选默认值。
- 所有 byte size 使用 UTF-8 bytes，token size 使用现有 tokenizer/estimator；测试固定 estimator fixture，避免字符数与 token 数混用。

### `SkillCatalogSnapshot`

- 输入：一次完整 scan 的全部候选与启动期固定 ordinary tool name set。
- 输出：`generation`, `effectiveByName`, `shadowed`, `quarantined`, `diagnostics`, `catalogPromptItems`, `watchState`。
- 约束：发布后不可变；effective map 只有校验通过且工具齐全的定义。
- 错误：启动期 bundled fatal 抛 `SkillCatalogStartupError`；热更新错误进入 snapshot diagnostics。

### `SkillSessionSnapshot`

- 输入：archive fold、显式/模型激活、catalog reconcile。
- 输出：`sessionId`, `activeShared`, `lastUsedOrder`, `activeChild`, `generation`。
- active item：`name`, `sourceId`, `packageHash`, `activatedAt`, `lastUsedOrder`。
- 约束：任何成功状态变更都已经通过 archive 持久化；snapshot 仅属于一个 session。

### `SkillHistoryPolicy`

- `none`: 不携带此前 turn。
- `summary`: 对主历史 clone 做一次 no-tools 摘要。
- `recent`: `turns` 为 1..20，选择最后 N 个完整 turn。
- 错误：历史超预算时按完整 turn 从旧到新继续裁剪；仍无法容纳当前 invocation 时拒绝启动。

### `SkillModelResolver`

- 输入：当前 Provider 实例/protocol、主 model ID、可选 Skill model ID。
- 输出：同一 Provider 实例使用的 `modelId/contextWindowTokens`；缺省 Skill model 返回主模型当前 context window，显式 model 由 `lookupContextWindowStrict()` 最长前缀匹配。
- 约束：显式 ID 先满足 1..128 ASCII allowlist；v1 不创建或切换 Provider、base URL 或凭据。未知 context-window 前缀在 child/history 工作前返回 `unsupported_skill_model`，真实端点不支持则保留 Provider 的明确 request error。

### `SkillInvocation`

- 输入：`name`, `sourceId`, `rawArguments`, `argv`, `trigger=user|model`, `parentRunId?`。
- 输出：`skillRunId`, `packageHash`, `providerContent`, `uiText`, `bindings`。
- 约束：raw/argv 有独立大小上限；bindings 始终 user-role；不渲染任意表达式。
- 错误：stale source、invalid hash、unsupported serialized Agent mode、budget exceeded、nested isolated。当前 Agent mode 移除 visible tool 不属于激活错误。

### `RunSkillSnapshot`

- 输入：顶层 `runId`、当前 `SkillCatalogSnapshot`、已对账 `SkillSessionSnapshot`、Agent mode、启动期 ordinary tool set。
- 输出：深冻结的 `catalogGeneration`, `packagesByName`, `activeAtStart`, `mode`, `ordinaryToolNames`；packages 保存完整 resource hash manifest。
- 约束：从 capture 到顶层 run 归档结算都不替换；本 run 新 shared activation 只能引用 `packagesByName` 中对象。hot reload 只影响下一次 capture。

### `AgentLoopEnvironment`

- 输入：当前 iteration、`RunSkillSnapshot`、本 run 已持久化 activation set。
- 输出：`runSnapshotId`, `iteration`, `system`, `model`, `ordinaryToolRegistry`, `controlToolPort`, `providerDeclarations`。
- 约束：一次 Provider 请求及其调用执行期间不可变；ordinary declaration 必须能由 ordinary registry `get()` 执行，不可见 ordinary tool 在 `get()` 中不存在；control declaration 只能由 opaque control port 分派。

### `AgentControlToolHandler`

- 输入：validated tool call、iteration environment、顶层 AbortSignal。
- 输出：`AsyncGenerator<AgentLoopEvent, ToolExecutionResult>`。
- 约束：handler 与 declaration 在模块私有 `ControlToolRegistry` 闭包绑定；AgentLoop 为同响应其他普通 calls 生成配对 error，混合 shared/isolated 或多个 isolated 整批拒绝，Stop 后 sibling 生成 `cancelled_by_stop`。
- 错误：所有失败以正常 ToolExecutionResult 返回，除不可恢复 controller invariant 外不抛出丢失 tool pair 的异常。

### `SkillRunEvent`

- 类型：started、history、thinking、tool、retry、token、summarizing、completed、failed、stopped。
- UI：映射为现有 draft/activity，不携带 child 原始 tool JSON 或 secret。
- archive：started 后创建 child file；终态恰好一个，崩溃恢复时无终态记录推导 interrupted。

### `ArchivedSkillTurnEnvelope` / `SessionArchivePort.appendSkillTurnEnvelope`

- 输入：`schemaVersion=1`, `transactionId`, Skill user invocation、assistant summary、skill result activity。
- 行为：shared activity 使用稳定 `recordId`，envelope 使用稳定 `transactionId`；两者都序列化为一条换行终止的 JSONL record，从 held file handle 串行完整写入并 fsync。公开提交结果为 `committed | not_committed | uncertain`；只有 committed 才更新主内存状态。
- 仲裁：write/fsync 报错后立即冻结新的 archive append、Provider、ordinary tool 与 Queue drain，并以同一 ID 重新读取。完整目标 record 已存在且重新 fsync 成功则 `committed`；目标不在任何换行终止行且 torn tail 可按 framing 安全删除则 `not_committed`；任何歧义进入 `archive_io_uncertain` 并保持冻结。自动重试复用 ID，按 ID 幂等去重，不能重复 append activity/turn。
- 恢复：已知 envelope 只有整行 JSON、schema 和三个 payload 都有效时才展开。framing repair 只找到最后一个换行 byte offset 并截掉其后的 torn bytes，不把当前版本能否识别业务 schema 当边界；完整但未知的未来 record 必须 byte-for-byte 保留并可在语义层跳过。`unknown-complete -> torn-tail -> repair -> append -> restart` fixture 必须恢复新记录且证明未知行未改变。既有普通 message wire 保持兼容；shared Skill activity 与复合 Skill turn 统一走本 strict port。

### `SkillCommandRegistryView`

- 输入：core claimed names、当前 catalog snapshot。
- 输出：只读 `lookup/listVisible/suggest` 与 generation。
- 约束：原子替换整张 index；生成命令只保存 name/sourceId，不保存可变 SkillDefinition 引用。
- 错误：冲突进入 catalog command diagnostic，不影响稳定 `/skill` 命令。

## 文件组织

| 操作 | 路径 | 目的 |
|------|------|------|
| 新建 | `src/app/skills/types.ts` | Skill、catalog、session、invocation、diagnostic 类型 |
| 新建 | `src/app/skills/limits.ts` | 全局 byte/token/count/watch/retention 规范常量与预算函数 |
| 新建 | `src/app/skills/parseSkill.ts` | strict frontmatter、metadata、placeholder 解析 |
| 新建 | `src/app/skills/SkillPackageReader.ts` | 安全包读取、完整 hash manifest、hardlink/TOCTOU/stale 防护 |
| 新建 | `src/app/skills/SkillPrivateStore.ts` | POSIX mode、Windows 私有根/子项 ACL 验证、安全 materialization 与 orphan 清理 port |
| 新建 | `src/shared/windowsAcl.ts` | 以 `execFile` 调用系统 ACL 工具，使用 SID 设置并 read-back owner/SYSTEM-only DACL |
| 新建 | `src/app/skills/SkillCatalog.ts` | 多 scope 发现、优先级、依赖校验和 immutable snapshot |
| 新建 | `src/app/skills/bundledRoot.ts` | T16 从 module URL 解析源码/dist 共用的已发布 bundled root，并提供测试注入 |
| 新建 | `src/app/skills/SkillWatcher.ts` | root/最近父目录/候选 watch+poll、防抖、reload 串行化和 dispose |
| 新建 | `src/app/skills/SkillPromptRenderer.ts` | catalog、active SOP、binding 渲染与预算 |
| 新建 | `src/app/skills/SkillSessionRuntime.ts` | session active 状态、对账、归档和 control handlers |
| 新建 | `src/app/skills/SkillHistoryBuilder.ts` | none/recent/summary 历史选择 |
| 新建 | `src/app/skills/SkillModelResolver.ts` | 当前 Provider model/context-window 解析与 preflight |
| 新建 | `src/app/skills/SkillRunController.ts` | isolated child loop、Steer/Stop、摘要回流 |
| 新建 | `src/app/skills/SkillRunArchive.ts` | child transcript 私有归档和恢复诊断 |
| 新建 | `src/app/skills/RunSkillSnapshot.ts` | 顶层 run package/tool/active 快照捕获 |
| 新建 | `src/app/skills/skillControlHandlers.ts` | T9 shared/resource 与 T11 isolated concrete control handler 行为 |
| 新建 | `src/app/skills/index.ts` | 模块公开入口 |
| 新建 | `src/tools/scopedRegistry.ts` | ordinary name/mode 过滤与 MCP declaration 提升，不承载 control tools |
| 新建 | `src/agent/ControlToolRegistry.ts` | opaque 保留名称 declaration/handler control plane，无公开 register |
| 修改 | `src/tools/registry.ts` | 暴露构造所需定义且保持既有 composite 语义 |
| 修改 | `src/agent/types.ts` | dynamic environment、control handler 和 SkillRunEvent 类型 |
| 修改 | `src/agent/AgentLoop.ts` | 每 iteration resolve、activation barrier、child event yield |
| 修改 | `src/agent/ToolScheduler.ts` | 识别 barrier 或只接收已剔除 control calls |
| 修改 | `src/context/ContextManager.ts` | 动态 system token 估算，避免 Skill recovery 重复 |
| 修改 | `src/context/contextWindow.ts` | 保留兼容 lookup，并增加显式 model 使用的 strict prefix resolver |
| 修改 | `src/context/compaction.ts` | 移除或收紧 dormant Skill body recovery 类型/行为 |
| 修改 | `src/context/index.ts` | 更新 context exports |
| 修改 | `src/system-prompt/builder.ts` | 接受每请求 Skill modules 并保持核心顺序 |
| 修改 | `src/system-prompt/types.ts` | dynamic module/build input 类型 |
| 修改 | `src/system-prompt/registry.ts` | active Skill 固定 order slot |
| 新建 | `src/commands/skillRegistry.ts` | 动态 Skill command view 与 core composite view |
| 修改 | `src/commands/types.ts` | invoke/manage Skill actions 与 snapshot source |
| 修改 | `src/commands/completion.ts` | Skill 短命令、names、subcommands、active 候选 |
| 修改 | `src/commands/builtins/metadata.ts` | `/skill`、`/skills` 元数据 |
| 修改 | `src/commands/builtins/operations.ts` | Skill grammar 和 operation |
| 修改 | `src/commands/builtins/handlers.ts` | Skill actions、动态 `/help` registry source |
| 修改 | `src/commands/builtins/index.ts` | core registry 与组合 view 组装入口 |
| 修改 | `src/commands/context.ts` | catalog/session Skill snapshot |
| 修改 | `src/commands/dispatcher.ts` | 继续使用 command snapshot，Skill stale preflight 由 executor 完成 |
| 修改 | `src/providers/types.ts` | Skill provenance 与内部 uiText |
| 修改 | `src/session/archiveSchema.ts` | 解析/保存 Skill provenance 和 uiText |
| 修改 | `src/session/SessionArchive.ts` | 稳定 ID Skill activities、单记录 appendSkillTurnEnvelope 与三态仲裁 API |
| 修改 | `src/session/SessionRestore.ts` | activity fold 输入、旧 archive 兼容和 turnCount |
| 修改 | `src/session/SessionCleaner.ts` | 父 session 联动 child workspace 与 24h orphan 清理 |
| 修改 | `src/session/ChatSessionController.ts` | Skill runtime、动态 environment、显式 invocation、child steer/stop |
| 修改 | `src/session/types.ts` | Skill activities、draft 和 UI message metadata |
| 修改 | `src/app/session/SessionQueueStore.ts` | schema v2 typed payload、exclusive immutable generation、三态 reconcile、幂等 ID、v1 migration、大小上限 |
| 修改 | `src/app/session/SessionWorkspace.ts` | restored Skill activities 和 session controller wiring |
| 修改 | `src/app/runtime/AppSessionRuntime.ts` | launchSkillInvocation、typed Queue drain、child lifecycle |
| 修改 | `src/app/runtime/AppCommandExecutor.ts` | Skill preflight/commit/panel/reload/deactivate actions |
| 修改 | `src/app/runtime/AppRuntime.ts` | Skill events |
| 修改 | `src/app/runtime/types.ts` | Skill snapshot 与 panel kind |
| 修改 | `src/app/runtime/InputRouter.ts` | 动态 completion refresh 后的既有路由保持 |
| 修改 | `src/app/status/StatusService.ts` | Skill 状态分区 |
| 修改 | `src/app/bootstrapApp.tsx` | catalog/watcher/composite commands/session runtime/dispose 组装 |
| 新建 | `src/tui/components/SkillPanel.tsx` | 单列 Skill list/diagnostic panel |
| 修改 | `src/tui/App.tsx` | Skill panel 和 composer capture 仲裁 |
| 修改 | `src/tui/components/TranscriptPane.tsx` | Skill typed activity |
| 修改 | `src/tui/components/StatusBar.tsx` | active Skill 简要状态 |
| 修改 | `src/tui/components/StatusPanel.tsx` | skills 分区 |
| 新建 | `skills/commit/SKILL.md` | bundled shared commit SOP |
| 新建 | `skills/review/SKILL.md` | bundled isolated review SOP |
| 新建 | `skills/test/SKILL.md` | bundled isolated test SOP |
| 修改 | `package.json` | 发布 `skills/`，不新增运行依赖 |
| 新建 | `tests/unit/skills/parseSkill.test.ts` | schema/frontmatter/placeholder 测试 |
| 新建 | `tests/unit/skills/SkillPackageReader.test.ts` | safe path/resource/TOCTOU 测试 |
| 新建 | `tests/unit/skills/SkillPrivateStore.test.ts` | POSIX mode、Windows ACL、materialize 与 cleanup 测试 |
| 新建 | `tests/unit/shared/windowsAcl.test.ts` | SID 参数、无 shell 调用、DACL read-back 与 fail-closed 测试 |
| 新建 | `tests/platform/windows/acl-smoke.ps1`, `acl-probe.mjs` | 双主体 Windows owner/DACL 真实读取拒绝 smoke |
| 新建 | `tests/unit/skills/SkillCatalog.test.ts` | scope/precedence/dependency/snapshot 测试 |
| 新建 | `tests/unit/skills/bundledRoot.test.ts` | 源码/dist bundled root 解析、注入和缺失分类测试 |
| 新建 | `tests/unit/skills/SkillWatcher.test.ts` | hot reload/debounce/dispose 测试 |
| 新建 | `tests/unit/skills/SkillPromptRenderer.test.ts` | disclosure/durable/binding/budget 测试 |
| 新建 | `tests/unit/skills/SkillSessionRuntime.test.ts` | activation/reconcile/archive 测试 |
| 新建 | `tests/unit/skills/skillControlHandlers.test.ts` | shared/resource/isolated control handler wire、错误与屏障测试 |
| 新建 | `tests/unit/skills/SkillHistoryBuilder.test.ts` | none/recent/summary/tool pair 测试 |
| 新建 | `tests/unit/skills/SkillModelResolver.test.ts` | provider/model/context-window preflight 测试 |
| 修改 | `tests/unit/context/contextWindow.test.ts` | strict known/unknown prefix 与 legacy default lookup 测试 |
| 新建 | `tests/unit/skills/SkillRunController.test.ts` | isolated child/model/stop/summary 测试 |
| 新建 | `tests/unit/skills/SkillRunArchive.test.ts` | child archive/interrupt/path 测试 |
| 新建 | `tests/unit/skills/RunSkillSnapshot.test.ts` | run-level package/resource pinning 测试 |
| 新建 | `tests/unit/tools/scopedRegistry.test.ts` | ordinary declaration/get/MCP promotion 测试 |
| 新建 | `tests/unit/agent/ControlToolRegistry.test.ts` | capability 不可伪造与 batch barrier 测试 |
| 新建 | `tests/unit/commands/skillRegistry.test.ts` | dynamic command/core conflict/generation 测试 |
| 修改 | `tests/unit/agent/AgentLoop.test.ts` | dynamic environment/control barrier/child events |
| 修改 | `tests/unit/agent/ToolScheduler.test.ts` | barrier batching 回归 |
| 修改 | `tests/unit/context/contextManager.test.ts` | dynamic system estimate/compaction 无重复 |
| 修改 | `tests/unit/commands/builtins.test.ts` | `/skill`、`/skills` grammar/actions |
| 修改 | `tests/unit/commands/registry.test.ts` | composite view 回归 |
| 修改 | `tests/unit/commands/parser.test.ts` | 动态 command lookup/stale behavior |
| 修改 | `tests/unit/app-runtime/SessionQueueStore.test.ts` | Queue v2 immutable exclusive generation、三态仲裁、幂等 ID、crash/migration/size |
| 修改 | `tests/unit/app-runtime/AppSessionRuntime.test.ts` | Skill launch/Queue/Stop/Steer |
| 修改 | `tests/unit/app-runtime/AppCommandExecutor.test.ts` | Skill preflight/commit/reload |
| 修改 | `tests/unit/session/SessionArchive.test.ts` | activities/appendSkillTurn |
| 修改 | `tests/unit/session/SessionRestore.test.ts` | provenance/active fold/legacy |
| 修改 | `tests/unit/session/SessionCleaner.test.ts` | child workspace retention/orphan cleanup |
| 修改 | `tests/unit/session/ChatSessionController.test.ts` | shared/isolated/dynamic prompt/stop |
| 修改 | `tests/unit/app-runtime/StatusService.test.ts` | Skill status |
| 新建 | `tests/unit/tui/SkillPanel.test.tsx` | panel、input capture、无嵌套滚动行为 |
| 修改 | `tests/integration/tui/command-framework.test.tsx` | 短命令/help/completion/冲突 |
| 修改 | `tests/integration/bootstrapApp-resume.test.ts` | catalog 启动、session Skill 恢复、watch dispose |
| 修改 | `tests/integration/cli/cli.test.tsx` | bundled 和 Skill 调用集成 |
| 修改 | `tests/e2e/tmux/agentcode-smoke.sh` | shared/isolated/Queue/Stop/hot reload E2E |
| 修改 | `tests/e2e/tmux/run-smoke.mjs` | Skill E2E fixture/env 和断言 |

## 兼容性与迁移

- 旧 session JSONL 没有 Skill activity 时恢复为空 active set；现有 message、Steer 和 Review activity parser 保持兼容。
- `ProviderTextMessage.provenance` 扩展但 provider adapters 不发送内部字段；现有 OpenAI/Anthropic wire request 快照测试必须证明无泄漏。
- Queue v1 在内存迁移为 generation 0 的 prompt payload，首次确定 `committed` 的 immutable v2 generation 后才清理 legacy；不批量重写未激活 session 文件。任何 `queue_io_uncertain` 恢复为可写前都必须先按 mutationId 仲裁，不能用缓存状态覆盖磁盘。
- 没有用户/项目 Skill 根或全部用户 Skill 无效时，bundled catalog 仍加载，普通 AgentCode 工具、命令、Review、Queue 和 TUI 行为与 task10 相同；bundled root 缺失继续是明确 startup fatal。
- 现有 `/review` 优先于 `review` Skill short command；没有 core 冲突的 Skill 才获得自动短命令。
- Plan mode 继续由 risk filter 强制只读；Skill whitelist 只能进一步缩小，不能扩大。
- MCP 默认 hidden/search 行为保持；只有 Skill 精确选择的当前工具得到临时 declaration，不改变全局 registry。进程级 MCP tool names 在启动后固定，连接修复通过重启生效。
- `ContextManager` 不把 active SOP 固化进 Provider messages；旧测试中的空 Skill recovery 行为可以删除或保持 no-op，但不能保留可能产生陈旧正文的双重来源。
- npm 源码开发和 dist 运行都读取根 `skills/`；缺失 bundled root 是可分类启动错误，不降级为无样板。
- 不读取 `.claude/skills` 或 `.codex/skills`，避免隐式执行客户端私有扩展；跨客户端共享使用 `.agents/skills`。

## 验证策略

### 单元验证

- `npm test -- tests/unit/skills/parseSkill.test.ts`
- `npm test -- tests/unit/skills/SkillPackageReader.test.ts`
- `npm test -- tests/unit/skills/SkillPrivateStore.test.ts tests/unit/skills/RunSkillSnapshot.test.ts`
- `npm test -- tests/unit/skills/skillControlHandlers.test.ts tests/unit/shared/windowsAcl.test.ts`
- `npm test -- tests/unit/skills/SkillCatalog.test.ts`
- `npm test -- tests/unit/skills/bundledRoot.test.ts`
- `npm test -- tests/unit/skills/SkillWatcher.test.ts`
- `npm test -- tests/unit/skills/SkillPromptRenderer.test.ts`
- `npm test -- tests/unit/skills/SkillSessionRuntime.test.ts`
- `npm test -- tests/unit/skills/SkillHistoryBuilder.test.ts`
- `npm test -- tests/unit/skills/SkillModelResolver.test.ts`
- `npm test -- tests/unit/skills/SkillRunController.test.ts`
- `npm test -- tests/unit/skills/SkillRunArchive.test.ts`
- `npm test -- tests/unit/tools/scopedRegistry.test.ts`
- `npm test -- tests/unit/agent/ControlToolRegistry.test.ts`
- `npm test -- tests/unit/commands/skillRegistry.test.ts`
- `npm test -- tests/unit/agent/AgentLoop.test.ts tests/unit/agent/ToolScheduler.test.ts`
- `npm test -- tests/unit/session/SessionArchive.test.ts tests/unit/session/SessionRestore.test.ts tests/unit/session/SessionCleaner.test.ts tests/unit/session/ChatSessionController.test.ts`
- `npm test -- tests/unit/app-runtime/SessionQueueStore.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts tests/unit/app-runtime/AppCommandExecutor.test.ts`

所有文件系统测试使用临时 project/home/bundled 根。软链接、硬链接、held-handle 替换和 package drift 均覆盖；Windows 下不能创建 symlink 时使用注入 safe-fs adapter 验证同一拒绝分支，但 hardlink、owner/DACL read-back 和 materialized path 必须有真实 Windows 平台证据，不能用 POSIX mode 代替。双主体 ACL smoke 使用 `tests/platform/windows/acl-smoke.ps1` 与只读 `acl-probe.mjs`，runner 前提和缺失时的 blocked 状态按第 11 节执行。

### 集成验证

- `npm test -- tests/integration/bootstrapApp-resume.test.ts`
- `npm test -- tests/integration/tui/command-framework.test.tsx`
- `npm test -- tests/integration/cli/cli.test.tsx`
- FakeProvider 捕获每次 request 的 system、tools、model、messages，验证渐进披露、顶层 run packageHash 固定、迭代 activation、参数 role、model resolver 和 child summary。
- fake MCP manager 同时提供 exposed 与 hidden definitions，验证 Skill-selected promotion 不改变其他 session/global registry。
- 文件工具集成 fixture 直接猜测项目 Skill 源路径，验证读到的内容只标记为 live ordinary output，不能改变 pinned SOP、伪装 resource tool 响应或获得 package/resource provenance。
- archive/Queue 故障注入覆盖创建或完整写入后 fsync/close/read-back 报错但不重启的仲裁；断言 stable ID、`committed/not_committed/uncertain`、uncertain 冻结与同 ID 幂等重试。archive fixture 还保留完整未知未来 record 的原始 bytes。
- `npm pack --dry-run --json` 解析 tarball file list，验证三个 bundled packages。

### 端到端验证

- 扩展 `npm run e2e:tmux`：使用隔离 HOME 和 project Skill fixture，避免读取开发者真实 Skill。
- shared 流程：目录披露 -> `/commit` -> 第二 shared Skill -> `/status` -> restart/resume -> `/clear`。
- isolated 流程：`/skill test` -> child streaming -> Steer -> approval -> summary -> Queue -> Stop -> explicit resume。
- hot reload 流程：在同一多迭代 run 中更新正文与资源，断言当前 run 固定 packageHash/变更资源返回 stale、下一顶层 run 更新；再验证非法 YAML 隔离、原地修复、丢弃候选修改事件与新包创建事件，分别由 candidate 与 root/nearest-parent polling-only 恢复。
- 布局检查：长 transcript、Skill panel、permission modal 和 composer 同时出现时没有第二个独立滚动区域，文本不重叠。

### 全量回归

- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run build`
- `npm run e2e:tmux`
- `npm pack --dry-run --json`

## 风险与回滚

| 风险 | 影响 | 缓解 | 回滚 |
|------|------|------|------|
| 动态 system 与 ContextManager token 估算不一致 | 激活大 Skill 后压缩过晚或请求超窗 | 每请求设置 system 估算；FakeProvider token 回归；拒绝超预算激活 | 禁用 Skill catalog 组装，恢复静态 system path |
| activation 与普通工具同批执行 | 白名单生效前执行宽工具 | control handler iteration barrier；为所有 call 生成配对 result | 移除模型隐式激活，仅保留显式 `/skill` 直到修复 |
| scoped registry 只隐藏 declaration 未限制 get | 可猜名调用隐藏 MCP | selected map 同时实现 declaration/get；unknown tool 安全测试 | 禁止 MCP direct promotion，只暴露基础系统工具 |
| system capability 被外部工具伪造 | 绕过 PermissionManager | control declaration/handler 保存在无公开 register 的 opaque registry；同名 ordinary definition 启动失败；伪造字段无语义 | 禁用模型 control tools，仅保留显式 `/skill` controller path |
| 用户参数被提升到 system | prompt injection 获得高优先级 | 模板与 binding 分离；provider/TUI/archive 字段分离测试 | 暂停占位符替换，仅传普通原始用户消息 |
| hot reload 半快照或同 run 混用版本 | SOP/资源/工具策略漂移 | full package hash + atomic publish + run-start snapshot + next-run reconcile | 停止 watcher，要求 `/skills reload` 后在新 run 显式重激活 |
| project Skill 覆盖熟悉名称 | 用户误调用不同 SOP | deterministic source、visible label、core command 不可覆盖、sourceId Queue 对账 | 禁用项目 native root，仅保留 `.agents` 或用户级 |
| isolated child 藏在父工具等待 | UI 卡住、Steer/Stop 错路由 | async control handler 逐事件 yield；single activeChild sink | 禁用模型触发 isolated，只保留显式 controller path |
| archive 写/fsync 结果不确定或 repair 删除未来记录 | 重复 turn、丢 activation 或静默删兼容数据 | 稳定 record/transaction ID、三态 reconcile、uncertain 全局冻结；framing 只按最后换行修复并 byte-preserve 未知完整 record | 停止 Skill archive 写入和后续执行，只读导出完整行后人工恢复 |
| child archive 最后一次 operation 用尽终态空间 | 已发生副作用但无法写 terminal | 64 KiB terminal reserve、256 KiB record cap、512 KiB operation allowance、Provider/tool 启动前 admission | 禁止 isolated tool 执行，仅允许无工具、可界定输出的 child |
| Queue 提交后错误使磁盘/内存 generation 分叉 | phantom drain、重复项、覆盖 deny/暂停状态 | 稳定 mutation/item ID、exclusive 最终文件、generation 永不复用、三态 reconcile、uncertain 冻结、保留前一有效 generation | 停止 Queue mutation/drain，只读仲裁唯一最大有效 generation |
| command hot reload 与 dispatch 竞态 | 调用已删除/换来源 Skill | generated command 只存 name/sourceId；preflight 对账 | 关闭短命令 hot update，稳定 `/skill` 入口继续可用 |
| `fs.watch` 跨平台事件差异或 handle 超限 | 漏更新或重复 reload | root/最近父目录/全部候选有界 watch set + 150 ms debounce + 2 s root-entry 与全候选 fingerprint polling + full rescan + 真实平台测试 | watcher degraded，保留静态启动 snapshot 并允许 manual reload |
| 同一 owner 修改 materialized 副本 | 复制时 hash 被误当成执行时完整性 | 每次新 materializationId、不复用路径、明确 `mutableBySessionOwner`、审计不声明 executed hash | 禁用 materialize，仅保留有界文本读取 |
| 多候选耗尽 64 MiB rescan 预算 | 扫描结果依赖枚举顺序或遗漏 Skill | metadata prepass、bundled 预算保留、scope/path 稳定整包分配、overflow quarantine 与缩小恢复测试 | 降低候选上限并要求用户清理超限包，不发布半 candidate |
| Windows child/materialized 文件 ACL 过宽 | 隐藏 transcript、参数或脚本泄漏 | 私有根关闭外部继承并设置 inheritable owner/SYSTEM ACE；子项仅允许来自该根的继承；逐项 read-back 与双主体 smoke | Windows 禁用 isolated/materialize，shared 文本 Skill 仍可用 |
| 普通工具猜中项目 Skill 源路径 | 模型把实时 bytes 误当固定 package 内容 | loader 不披露绝对路径；ordinary 结果明确为 live output；provenance 与 resource tool 通道隔离 | 禁用项目 native root 或由现有 workspace/mode policy 收窄普通文件工具 |
| 预算在组件间漂移 | 实现行为不可复现或请求超窗 | 单一 SkillLimits 模块；byte/token 单位分离；每个阈值的 N-1/N/N+1 测试 | 降低全局常量并拒绝新激活，不截断已批准 SOP |
| bundled Markdown 未发布 | 安装后缺少样板或 fatal | package files + pack JSON test + bundled startup fatal | 回滚 package.json/skills 发布改动，暂时不宣称 bundled 可用 |
| TUI 新 panel 抢占 composer | Stop/Steer/Queue 不可用或双滚动 | 复用 panel capture/runtime control；InputPane 始终渲染；布局 E2E | `/skills` 改成现有 CommandOutput，无专用 panel |
| 修改 Provider provenance 影响 wire | 内部 metadata 泄漏上游 | adapters 显式选择字段；wire snapshot tests | main archive 改存 typed activity，不扩 Provider message type |

整体回滚以模块边界执行：删除 bootstrap 的 SkillCatalog/SkillWatcher/组合 registry 注入，恢复 AgentLoop 静态 environment，保留向后兼容的 Queue v2 reader 和 archive parser。已经写入的 Skill activity、Queue v2 和 child archive 必须继续可读或安全忽略，不能通过删除用户文件回滚。
