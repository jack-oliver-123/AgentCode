# 渐进式 Skill 能力包与隔离执行 Tasks

## 绑定输入

- `docs/task11/spec.md`: `e799f86ffaee643211f34a5c5e314ee987cb09fb`
- `docs/task11/plan.md`: `a146fd490eafcddf53f4ffa095a9da9c93207b10`

## 文件清单

| 操作 | 路径 | 任务 |
|------|------|------|
| 新建 | `src/app/skills/types.ts`, `limits.ts`, `parseSkill.ts`, `index.ts` | T1 |
| 新建 | `src/app/skills/SkillPackageReader.ts`, `SkillPrivateStore.ts`, `src/shared/windowsAcl.ts` | T2 |
| 新建 | `src/app/skills/SkillCatalog.ts` | T3 |
| 新建 | `src/app/skills/SkillWatcher.ts` | T4 |
| 新建 | `src/tools/scopedRegistry.ts`, `src/agent/ControlToolRegistry.ts` | T5 |
| 修改 | `src/tools/registry.ts` | T5 |
| 新建 | `src/app/skills/SkillPromptRenderer.ts` | T6 |
| 修改 | `src/system-prompt/builder.ts`, `types.ts`, `registry.ts`, `src/context/ContextManager.ts`, `compaction.ts`, `index.ts` | T6 |
| 新建 | `src/app/skills/RunSkillSnapshot.ts` | T7 |
| 修改 | `src/agent/types.ts`, `AgentLoop.ts`, `ToolScheduler.ts` | T7 |
| 修改 | `src/providers/types.ts`, `src/session/archiveSchema.ts`, `SessionArchive.ts`, `SessionRestore.ts`, `types.ts` | T8 |
| 新建 | `src/app/skills/SkillSessionRuntime.ts`, `src/app/skills/skillControlHandlers.ts` | T9 |
| 修改 | `src/session/ChatSessionController.ts` | T9 |
| 新建 | `src/app/skills/SkillHistoryBuilder.ts`, `SkillModelResolver.ts`, `SkillRunArchive.ts` | T10 |
| 修改 | `src/context/contextWindow.ts`, `src/session/SessionCleaner.ts` | T10 |
| 新建 | `src/app/skills/SkillRunController.ts`；修改 `src/app/skills/skillControlHandlers.ts` | T11 |
| 修改 | `src/agent/types.ts`, `src/session/ChatSessionController.ts` | T11 |
| 修改 | `src/app/session/SessionQueueStore.ts`, `SessionWorkspace.ts`, `src/app/runtime/AppSessionRuntime.ts` | T12 |
| 新建 | `src/commands/skillRegistry.ts` | T13 |
| 修改 | `src/commands/types.ts`, `context.ts`, `dispatcher.ts`, `completion.ts`, `builtins/metadata.ts`, `operations.ts`, `handlers.ts`, `index.ts` | T13 |
| 修改 | `src/app/runtime/AppCommandExecutor.ts` | T13 |
| 新建 | `src/tui/components/SkillPanel.tsx` | T14 |
| 修改 | `src/app/runtime/AppRuntime.ts`, `types.ts`, `src/app/status/StatusService.ts`, `src/tui/App.tsx`, `TranscriptPane.tsx`, `StatusBar.tsx`, `StatusPanel.tsx` | T14 |
| 新建 | `skills/commit/SKILL.md`, `skills/review/SKILL.md`, `skills/test/SKILL.md` | T15 |
| 修改 | `package.json` | T15 |
| 新建 | `src/app/skills/bundledRoot.ts`；修改 `src/app/bootstrapApp.tsx`, `src/app/runtime/InputRouter.ts` | T16 |
| 新建 | `tests/unit/skills/*.test.ts`, `tests/unit/shared/windowsAcl.test.ts`, `tests/unit/agent/ControlToolRegistry.test.ts`, `tests/unit/tools/scopedRegistry.test.ts`, `tests/unit/commands/skillRegistry.test.ts`, `tests/unit/tui/SkillPanel.test.tsx` | T1-T16 |
| 新建 | `tests/platform/windows/acl-smoke.ps1`, `tests/platform/windows/acl-probe.mjs` | T2 |
| 修改 | 相关现有 `tests/unit/**` | T5-T16 |
| 修改 | `tests/integration/bootstrapApp-resume.test.ts`, `tests/integration/tui/command-framework.test.tsx`, `tests/integration/cli/cli.test.tsx` | T17 |
| 修改 | `tests/e2e/tmux/agentcode-smoke.sh`, `tests/e2e/tmux/run-smoke.mjs` | T18 |

## T1：Skill 类型、严格 frontmatter 与占位符解析

**目标：** 建立不依赖文件系统和运行时的纯解析层与唯一预算常量模块，严格接受 Agent Skills 标准字段及 AgentCode 扁平字符串扩展，拒绝所有歧义组合。

**文件：** `src/app/skills/types.ts`, `src/app/skills/limits.ts`, `src/app/skills/parseSkill.ts`, `src/app/skills/index.ts`, `tests/unit/skills/parseSkill.test.ts`

**依赖：** 无。

**测试先行：**

1. 添加 table-driven 测试，覆盖合法 minimal/shared/isolated、description 换行/control char、metadata 非字符串、嵌套扩展、history/model ID 字符与长度、空工具表、重复工具、未知字段、`allowed-tools` 非授权语义和 `$ARGUMENTS/$0..$9/$$`；逐项断言 spec 中 count/byte/token/watch、64 KiB terminal reserve、256 KiB nonterminal record 与 512 KiB operation allowance 常量及 N-1/N/N+1 预算函数。
2. 运行 `npm test -- tests/unit/skills/parseSkill.test.ts`，预期先看到模块不存在或 schema 行为未实现的失败。
3. 实现纯函数 parser、typed diagnostics、占位符扫描、深冻结输出和单一 `SkillLimits`；byte/token 单位分离，不读取环境变量、不访问磁盘、不执行模板替换。
4. 重跑同一命令，预期所有合法 fixture 得到稳定 definition draft，非法 fixture 得到精确 field/code。

**回归验证：** 运行 `npm test -- tests/unit/config/loadConfig.test.ts tests/unit/config/mcpSchema.test.ts`，预期现有 YAML/config 解析无变化。

**任务后审查：** 高风险，使用 3 个独立只读 reviewer；重点审查标准兼容、类型混淆、隐式转换和参数提权。评分、完整性校验和 hash 绑定遵循 review rubric，任何审查后修改都重跑验证和完整 diff 审查。

## T2：安全 package snapshot、资源访问与私有 materialization

**目标：** 从受控根目录建立覆盖正文和全部资源的 immutable package snapshot，并安全读取或生成一次性私有 materialization，抵抗原包路径逃逸、链接、验证后替换和 run 内版本混用，同时如实暴露同一 owner 可修改副本的边界。

**文件：** `src/app/skills/SkillPackageReader.ts`, `src/app/skills/SkillPrivateStore.ts`, `src/shared/windowsAcl.ts`, `tests/unit/skills/SkillPackageReader.test.ts`, `tests/unit/skills/SkillPrivateStore.test.ts`, `tests/unit/shared/windowsAcl.test.ts`, `tests/platform/windows/acl-smoke.ps1`, `tests/platform/windows/acl-probe.mjs`, `tests/unit/tools/file-test-helpers.ts`（仅在复用 helper 确有需要时修改）

**依赖：** T1。

**测试先行：**

1. 在临时根添加正常文本/二进制、完整 typed manifest、固定 canonical JSON packageHash golden vector、全部 digest 恰为 64 位 ASCII 小写 hex、盘符、UNC、绝对路径、`..`、控制字符、目录、所有规范上限、软链接、`nlink != 1`、held-handle 替换、snapshot 后资源更新、Unicode NFC 和 loader 路径泄漏测试；对 `{name,path,mode}` 及 content/materialized 响应 union 做 table-driven wire 测试，覆盖 unknown mode、invalid UTF-8、binary 和 `materialization_required`。另用 ordinary 文件/搜索/命令工具直接猜中项目 Skill 路径，断言结果只具 live ordinary provenance，不能替换 pinned SOP、进入 resource tool 响应或继承 package/resource hash。
2. 为 materialize 添加每次新 ID/新路径、copy held-handle rehash、`mutableBySessionOwner:true` 和同用户修改/rename/delete 旧副本后再次 materialize 不受污染的测试；断言系统不把复制时 hash 记录为实际执行 hash，普通执行仍进入 PermissionManager。
3. 添加 POSIX 当前 uid 与 `0700/0600` read-back；Windows `whoami`、`icacls /setowner`、DACL 和静态 PowerShell ACL JSON 参数数组测试。私有根测试要求关闭外部父继承并只有可向下继承的当前用户/SYSTEM 显式 allow；child 测试允许只从该已验证根继承，但拒绝其他 SID 和来自根外的 inherited allow。覆盖 owner SID 不匹配、owner/read-back/setowner 失败、额外 allow ACE 和 fail closed。真实 Windows 发布 runner 必须用预置非管理员 probe account 启动读取 helper，记录 owner/probe SID 与 access-denied 证据；缺少双主体 runner 时标记 blocked，不用 mock 冒充平台通过。
4. 运行 `npm test -- tests/unit/skills/SkillPackageReader.test.ts tests/unit/skills/SkillPrivateStore.test.ts tests/unit/shared/windowsAcl.test.ts`，预期先因 reader/private store 不存在而失败。
5. 使用现有 `shared/safeFs` 模式实现 bounded held-handle read、containment、regular-file/单链接检查、规范 manifest/package hash、expected hash 比较和一次性私有 materialization；Windows ACL 只用 `execFile` 参数数组与静态 read-back 脚本，不拼用户输入。loader/control result 不披露原包绝对路径；普通工具仍按现有 workspace/mode/PermissionManager 读取实时路径，并与 package provenance 明确隔离。
6. 重跑同一命令，预期允许路径返回确定 package/resource hash，资源漂移返回 `stale_skill_resource`，拒绝路径读取字节数为 0，owner/DACL 无法证明安全时 isolated/materialize fail closed，且没有不可实现的“同 owner 不可变”断言。

**回归验证：** 运行 `npm test -- tests/unit/tools/read-file.test.ts tests/unit/tools/permissions/pathSandbox.test.ts tests/unit/shared/errors.test.ts`，预期 workspace 文件安全边界无回归。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查 Windows 路径、TOCTOU、symlink/hardlink、文件大小和错误信息泄漏。

## T3：多 scope SkillCatalog 与工具依赖校验

**目标：** 发现 bundled/user/project Skill，按固定优先级产生 effective/shadowed/quarantined 快照，并在 base/MCP registry 可用后校验全部 visible-tools。

**文件：** `src/app/skills/SkillCatalog.ts`, `src/app/skills/types.ts`, `src/app/skills/index.ts`, `tests/unit/skills/SkillCatalog.test.ts`

**依赖：** T1、T2。

**测试先行：**

1. 构造五级临时根和启动期固定 fake ToolRegistry，覆盖创建顺序无关、跨 scope shadow、同 root 重复、全部扫描/说明预算、跨包 64 MiB 的 N-1/N/N+1、bundled 先保留预算、稳定 overflow quarantine/缩小恢复、metadata-read race、bundled fatal、用户隔离、MCP 缺失、Skill 文件修复 reload、MCP 修复仅重启恢复、空 catalog、Windows 大小写/根移动 sourceId 稳定性和 packageHash resource drift。
2. 运行 `npm test -- tests/unit/skills/SkillCatalog.test.ts`，预期先看到 catalog API 缺失或快照不符合断言。
3. 实现 metadata prepass -> 稳定整包预算分配 -> candidate read/validate -> immutable publish；启动与 runtime reload 错误分类分离，catalog 不持有可变 definition 引用。catalog 只做内存 generation swap，不引入虚构的 catalog fsync。
4. 重跑同一命令，预期不同枚举顺序生成相同 effective names/sourceIds/diagnostics，用户错误不阻断，bundled 错误精确 fatal。

**回归验证：** 运行 `npm test -- tests/unit/mcp/CompositeRegistry.test.ts tests/unit/mcp/McpManager.test.ts tests/unit/tools/registry.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查优先级、项目来源、故障隔离、不可变发布和 MCP 初始化时序。

## T4：跨平台 SkillWatcher、原子 reload 与 dispose

**目标：** 将跨平台文件事件降级成“使快照失效”的提示，防抖后串行执行完整 reload，只发布完整 candidate，并可手动恢复和干净退出。

**文件：** `src/app/skills/SkillWatcher.ts`, `src/app/skills/SkillCatalog.ts`, `src/app/skills/types.ts`, `tests/unit/skills/SkillWatcher.test.ts`

**依赖：** T3。

**测试先行：**

1. 使用注入 watcher/clock 测试 burst、150 ms 防抖、2 秒 polling、1,024 handle N-1/N/N+1、并发 reload、分段写、rename、嵌套资源、删除、根后创建、watch error、manual reload、candidate fatal、watch-set 重建和 dispose 等待；必须覆盖 root、尚不存在 root 的最近父目录及 effective/shadowed/quarantined/over-budget 候选。分别丢弃“新 root/package 创建”与“隔离 Skill 原地修改”事件，断言 root/parent 目录项 fingerprint 与 candidate fingerprint 都能仅靠 polling 触发完整 rescan。另加真实 Node backend 的 Windows/Linux 临时目录集成测试。
2. 运行 `npm test -- tests/unit/skills/SkillWatcher.test.ts`，预期先因 watcher 不存在失败。
3. 实现 nearest-parent/root/all-candidate bounded watch set、root/parent 相关目录项名称+identity fingerprint、全候选递归 metadata fingerprint poller、单一 pending reload chain、AbortSignal 和 snapshot subscriber；事件不携带局部内容，reload 总是全量扫描并原子替换 watch set，超 cap 明确 degraded 而 poll 不漏新包或旧候选。
4. 重跑同一命令，预期 generation 单调；8 MiB、rescan<=350 ms 的 fixture 从事件或下一 poll 到发布不超过 2.5 秒；半成品不发布、watch degraded 保留 last-good snapshot、dispose 后无 watcher/timer/reload。

**回归验证：** 运行 `npm test -- tests/unit/config/loadConfig.test.ts tests/unit/session/SessionCleaner.test.ts`，预期现有启动/清理句柄不泄漏。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查发布原子性、事件风暴、关闭竞态和 Windows/POSIX 行为。

## T5：ScopedToolRegistry 与不可伪造 control plane

**目标：** 同时收窄 ordinary declaration/execution lookup、支持 selected hidden MCP declaration，并建立只能由 bootstrap 注入 handler 的独立 control plane 骨架，不给结构化 ToolDefinition 增加可伪造免权限字段。本任务不实现依赖 package/run/session 的具体 handler。

**文件：** `src/tools/scopedRegistry.ts`, `src/agent/ControlToolRegistry.ts`, `src/app/skills/skillControlHandlers.ts`, `src/tools/registry.ts`, `tests/unit/tools/scopedRegistry.test.ts`, `tests/unit/agent/ControlToolRegistry.test.ts`, `tests/unit/tools/executor.test.ts`, `tests/unit/mcp/CompositeRegistry.test.ts`, `tests/unit/tools/registry.test.ts`

**依赖：** T1。

**测试先行：**

1. 添加无 active、单/多白名单、Plan 交集、空名单、hidden MCP promotion、猜名 get、重复名、ordinary/MCP 同名保留工具和伪造 `permissionPolicy/scheduling` 字段测试；断言 control registry 无公开 register/constructor capability，并用 fake injected handler 验证 declaration/dispatch wire，不要求真实 package/session。
2. 运行 `npm test -- tests/unit/tools/scopedRegistry.test.ts tests/unit/agent/ControlToolRegistry.test.ts tests/unit/tools/executor.test.ts tests/unit/mcp/CompositeRegistry.test.ts`，预期先看到 scoped/control API 缺失。
3. 实现 standalone ordinary scoped wrapper和模块私有 control declaration+injected-handler 闭包；AgentLoop control port 与普通 executor 分路，启动拒绝 ordinary/MCP 保留名称，`executeToolCall()` 不识别任何免权限 metadata。真实 shared/resource/isolated handler 分别在 T9/T11 接入。
4. 重跑同一命令，预期 ordinary declaration/get 集合一致、未选工具 unknown、普通工具仍逐次调用 PermissionManager、伪造字段无效，系统 control 只能执行 package/run 限定操作。

**回归验证：** 运行 `npm test -- tests/unit/tools tests/unit/mcp/CompositeRegistry.test.ts tests/unit/mcp/mcpSearchTools.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查权限绕过、hidden registry 穿透、Plan 上限和 tool name collision。

## T6：SkillPromptRenderer、动态 system 与上下文预算

**目标：** 只披露目录 metadata，从顶层 run package snapshot 按请求注入完整 active SOP 和有界资源索引，分离 user bindings，并按唯一预算函数让 ContextManager 正确估算动态 system token。

**文件：** `src/app/skills/SkillPromptRenderer.ts`, `src/system-prompt/builder.ts`, `src/system-prompt/types.ts`, `src/system-prompt/registry.ts`, `src/context/ContextManager.ts`, `src/context/compaction.ts`, `src/context/index.ts`, `tests/unit/skills/SkillPromptRenderer.test.ts`, `tests/unit/system-prompt/builder.test.ts`, `tests/unit/context/contextManager.test.ts`, `tests/unit/context/compaction.test.ts`

**依赖：** T1、T3、T5。

**测试先行：**

1. 捕获 system/目录/binding 输出，断言未激活不含 body/path、description 结构化转义、active packageHash 顺序、核心约束顺序、所有 prompt 预算 N-1/N/N+1、多 Skill 拒绝、user wrapper escaping、unknown placeholder、目录省略和 compaction 后无重复/陈旧 body。
2. 运行 `npm test -- tests/unit/skills/SkillPromptRenderer.test.ts tests/unit/system-prompt/builder.test.ts tests/unit/context/contextManager.test.ts tests/unit/context/compaction.test.ts`，预期动态模块/估算测试失败。
3. 实现 renderer、固定 module order、system estimate 更新；移除或保持空的 dormant Skill recovery body 路径，确保 active SOP 只有 system 一个权威来源。
4. 重跑同一命令，预期 Provider system 每次可重建、参数只在 user binding、压缩水位包含新 system 成本且停用后无陈旧正文。

**回归验证：** 运行 `npm test -- tests/unit/system-prompt tests/unit/context`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查消息角色、核心约束优先级、prompt injection、预算和 compaction 一致性。

## T7：RunSkillSnapshot、动态 environment 与激活屏障

**目标：** 顶层 run 固定完整 package/tool snapshot，每次 Provider 请求只从该快照和本 run activation 构造 environment，并通过可流式 control handler 防止同响应普通工具在收窄前执行。

**文件：** `src/app/skills/RunSkillSnapshot.ts`, `src/agent/types.ts`, `src/agent/AgentLoop.ts`, `src/agent/ToolScheduler.ts`, `tests/unit/skills/RunSkillSnapshot.test.ts`, `tests/unit/agent/AgentLoop.test.ts`, `tests/unit/agent/ToolScheduler.test.ts`, `tests/helpers/FakeProvider.ts`

**依赖：** T5、T6。

**测试先行：**

1. 添加顶层 run capture、正文/资源热替换、多迭代 packageHash 固定、single/multiple shared、shared+isolated、multiple isolated、activate+ordinary、control streaming/error、Stop 后 sibling 和 tool-result pair 完整性测试。
2. 运行 `npm test -- tests/unit/skills/RunSkillSnapshot.test.ts tests/unit/agent/AgentLoop.test.ts tests/unit/agent/ToolScheduler.test.ts`，预期旧 loop 没有 run snapshot/control batch 语义而失败。
3. 引入 `RunSkillSnapshot`、`resolveEnvironment()` 和 opaque `AgentControlToolHandler`；在 batching 前先验证整个 activation batch，仅多个 shared 可串行，mixed/multiple-isolated 整批拒绝，ordinary 与 Stop 后 sibling 都生成配对 typed result。
4. 重跑同一命令，预期同 run 外部热更新不改变 SOP/manifest/declarations，显式 activation 仅在下一 iteration 从同一 package snapshot 生效，所有 tool call 均有结果、child events 可观察。

**回归验证：** 运行 `npm test -- tests/unit/agent tests/integration/streaming`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查工具调度、协议配对、取消、重试和环境竞态。

## T8：Skill provenance、session activity 与可仲裁 Skill turn

**目标：** 扩展归档 schema 保存 Skill invocation/result 和 active/run activities，以稳定 ID 的单记录 `skill-turn` envelope 和三态提交仲裁提供可判定的崩溃语义，保持未知未来完整记录、旧 JSONL 和 turnCount 兼容。

**文件：** `src/providers/types.ts`, `src/session/archiveSchema.ts`, `src/session/SessionArchive.ts`, `src/session/SessionRestore.ts`, `src/session/types.ts`, `tests/unit/session/SessionArchive.test.ts`, `tests/unit/session/SessionRestore.test.ts`, `tests/integration/streaming/openai.test.ts`, `tests/integration/streaming/anthropic.test.ts`

**依赖：** T1。

**测试先行：**

1. 添加全部 skill activity、unknown activity、old archive、uiText/provenance、wire stripping、稳定 `recordId/transactionId`、`skill-turn` schema、每个 byte offset 的 partial/torn write，以及 write/fsync 返回错误时目标实际 absent/完整/无法读取三种故障。断言结果只能为 `committed/not_committed/uncertain`，uncertain 立即冻结新的 archive append、Provider、ordinary tool 与 Queue drain，相同 ID 重试不会重复 activity/turn。
2. 增加 byte-level fixture：`完整已知行 + 完整未知未来 JSON 行 + torn tail -> restart -> framing repair -> append 新完整行 -> restart`；repair 只能截断最后换行之后的 bytes，未知未来行必须 byte-for-byte 相同，语义 restore 可跳过它，新行仍可恢复。另覆盖完整 envelope 全有或全无和 turnCount。
3. 运行 `npm test -- tests/unit/session/SessionArchive.test.ts tests/unit/session/SessionRestore.test.ts tests/integration/streaming/openai.test.ts tests/integration/streaming/anthropic.test.ts`，预期 parser/API/wire 断言失败。
4. 扩展 typed schema、strict append port 和 `appendSkillTurnEnvelope()`；错误后用同一 ID 重新读取/重新 fsync 仲裁并维持 archive fault state。writer 在 restart 后首次 append 前只按最后一个 newline byte offset 截掉 torn tail，绝不按当前 schema 识别度决定 framing；provider adapters 显式只发送 wire fields，restore 只展开完整已知 envelope 并正确构造 UI/provider messages。
5. 重跑同一命令，预期三态、冻结、同 ID 幂等、未知完整行 byte 保留、完整 envelope 恢复、旧行兼容和 wire stripping 全部通过；Skill invocation 计一个 turn，activity/Steer 不计 turn。

**回归验证：** 运行 `npm test -- tests/unit/session tests/integration/streaming`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查稳定 ID、三态持久化仲裁、schema 兼容、内部字段泄漏和恢复顺序。

## T9：SkillSessionRuntime 与 shared 生命周期

**目标：** 为每个 session 管理 active shared 集、先持久化后提交、幂等激活、热更新对账、停用和模型/用户 invocation binding。

**文件：** `src/app/skills/SkillSessionRuntime.ts`, `src/app/skills/skillControlHandlers.ts`, `src/app/skills/types.ts`, `src/session/ChatSessionController.ts`, `tests/unit/skills/SkillSessionRuntime.test.ts`, `tests/unit/skills/skillControlHandlers.test.ts`, `tests/unit/session/ChatSessionController.test.ts`

**依赖：** T3、T6、T7、T8。

**测试先行：**

1. 添加显式/模型激活、重复激活、多 Skill order、archive `committed/not_committed/uncertain`、相同 recordId 重试、uncertain fault freeze、budget failure、packageHash updated/invalidated、source change、deactivate all、restore fold、model binding、顶层 run 前 reconcile、同 run 热更新不对账和 `/clear` 新 runtime 测试；为 shared activation 与 `read_skill_resource` concrete handler 添加完整 wire/result/error table，覆盖 mode 交集为空仍允许激活。
2. 运行 `npm test -- tests/unit/skills/SkillSessionRuntime.test.ts tests/unit/session/ChatSessionController.test.ts`，预期 session runtime 接口缺失。
3. 实现串行 state transition、稳定 recordId、activity strict persistence 与 fault state；只在 archive 返回 committed 后发布 active 变化，not_committed 保留输入/旧状态，uncertain 冻结新的 run/tool/Queue 并等待 T8 reconcile。catalog reconcile 只在顶层 run capture 前执行；实现 shared/resource concrete handler 并注入 T5 opaque port，controller 只通过 runtime port 获取 active/context/control handler。
4. 重跑同一命令，预期每个成功状态都有唯一匹配 activity，not_committed 不漂移、uncertain 不继续运行，当前 run 固定 packageHash，下一顶层 run 使用对账后的 packageHash 和 whitelist union。

**回归验证：** 运行 `npm test -- tests/unit/session/ChatSessionController.test.ts tests/unit/app-runtime/PermissionManager.test.ts tests/integration/bootstrapApp-resume.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查 session 隔离、archive-before-success、hot reload fail-closed 和 PermissionManager 交互。

## T10：history/model resolver、私有 child archive 与清理

**目标：** 生成不修改主上下文的 none/recent/summary history，严格解析同 Provider model/context window，并在跨平台私有 workspace 持久化、限制和清理 child transcript。

**文件：** `src/app/skills/SkillHistoryBuilder.ts`, `src/app/skills/SkillModelResolver.ts`, `src/app/skills/SkillRunArchive.ts`, `src/app/skills/types.ts`, `src/context/contextWindow.ts`, `src/session/SessionCleaner.ts`, `tests/unit/skills/SkillHistoryBuilder.test.ts`, `tests/unit/skills/SkillModelResolver.test.ts`, `tests/unit/skills/SkillRunArchive.test.ts`, `tests/unit/context/contextWindow.test.ts`, `tests/unit/session/SessionCleaner.test.ts`

**依赖：** T2、T8。

**测试先行：**

1. 添加 none、recent 1/20、tool pair、Steer、incomplete tail、history/summary/result 预算边界、summary Stop/error；添加 model ID allowlist、strict known/unknown context prefix、同 Provider 实例；添加 child owner/ACL/mode、32 MiB 总量、64 KiB terminal reserve、256 KiB 单条非终态上限、512 KiB Provider/tool operation allowance，以及 `current + record + reserve` 和 `current + allowance + reserve` 两组 N-1/N/N+1 admission 测试。证明普通 event 或 operation 空间不足时不写/不启动且直接落 `archive_limit`，Provider 达 allowance 会 abort，已获 admission 的 tool result 在预留内归档；另覆盖 interrupted、父 session 联动删除、24h orphan 与 paused session 保留。
2. 运行 `npm test -- tests/unit/skills/SkillHistoryBuilder.test.ts tests/unit/skills/SkillModelResolver.test.ts tests/unit/skills/SkillRunArchive.test.ts tests/unit/context/contextWindow.test.ts tests/unit/session/SessionCleaner.test.ts`，预期模块/API 不存在或新断言失败。
3. 复用 complete-turn 边界，实现 no-tools summary、strict resolver 和私有 append-only child archive；在每个 Provider/tool operation 前执行保守 admission，按 operation allowance 截断/abort 非终态输出，并永久保留 terminal reserve。复用 T2 的 `SkillPrivateStore`，不调用主 ContextManager.compact，并把 cleanup 接入现有 SessionCleaner。
4. 重跑同一命令，预期父 messages 字节级不变、recent 不拆 tool pair、未知显式 model 在 Provider 前拒绝、Stop 可取消 summary、ACL 不安全 fail closed、无终态 child 可识别 interrupted、清理不删可恢复数据。

**回归验证：** 运行 `npm test -- tests/unit/context/compaction.test.ts tests/unit/session/SessionRestore.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查历史隐私、tool pair、取消、路径和 child/main 一致性。

## T11：SkillRunController isolated 执行与结果回流

**目标：** 使用独立 model/context/registry 运行 child loop，实时上送事件和 Steer，生成有界 summary，并支持显式与模型触发两条入口。

**文件：** `src/app/skills/SkillRunController.ts`, `src/app/skills/SkillSessionRuntime.ts`, `src/app/skills/skillControlHandlers.ts`, `src/agent/types.ts`, `src/session/ChatSessionController.ts`, `src/session/types.ts`, `tests/unit/skills/SkillRunController.test.ts`, `tests/unit/skills/skillControlHandlers.test.ts`, `tests/unit/session/ChatSessionController.test.ts`

**依赖：** T5、T7、T9、T10。

**测试先行：**

1. 添加默认/指定/未知模型、独立 context、exact tools、run packageHash/resourceHash、资源热替换 stale、materialized script 仍审批且不声明执行 hash、连续调用无复用、event streaming、child Steer sink、nested rejection、Stop 各阶段与 sibling pairing、archive pre-operation admission/allowance/terminal reserve、tool failure、finalText/summary/fallback、显式 main envelope 的三态提交/同 transactionId 重试和模型 tool result 测试。副作用计数 fixture 必须证明容量不足时工具调用次数仍为 0，已获 admission 后发生的副作用有空间写 bounded result 与唯一终态。
2. 运行 `npm test -- tests/unit/skills/SkillRunController.test.ts tests/unit/session/ChatSessionController.test.ts`，预期 isolated API 和事件断言失败。
3. 实现 child lifecycle、顶层 signal 组合、扩展 concrete control handler 的 isolated 分支、model/context resolver、run package snapshot、summary bound 和稳定 transactionId 的单 envelope main turn commit；只有 archive committed 才发布主 turn，not_committed 保留调用，uncertain 冻结后续执行；任何终态只结算一次。
4. 重跑同一命令，预期 TUI 可逐事件观察、Steer 只进 active child、主 context 无 child tool trace、失败/Stop/not_committed 不写成功结果，uncertain 后无新 Provider/tool/Queue。

**回归验证：** 运行 `npm test -- tests/unit/agent/AgentLoop.test.ts tests/unit/session/ChatSessionController.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查嵌套 AgentLoop、Stop/Steer 竞态、模型覆盖、摘要真实性和副作用说明。

## T12：Queue v2 与 AppSessionRuntime Skill 调度

**目标：** 以不可覆盖 generation、稳定 mutation/item ID 和三态提交仲裁持久化 typed prompt/Skill Queue，迁移 v1，空闲或 drain 时选择正确 launch path，并保持 Stop 后 paused 语义。

**文件：** `src/app/session/SessionQueueStore.ts`, `src/app/session/SessionWorkspace.ts`, `src/app/runtime/AppSessionRuntime.ts`, `tests/unit/app-runtime/SessionQueueStore.test.ts`, `tests/unit/app-runtime/AppSessionRuntime.test.ts`, `tests/unit/app-runtime/SessionWorkspace.test.ts`

**依赖：** T8、T9、T11。

**测试先行：**

1. 添加 v1 migrate/v2 generation roundtrip、全部 checksum 恰为 64 位 ASCII 小写 hex、稳定 mutationId/queueItemId、持久化 queued/running、Skill sourceId/raw/argv、write-side size cap、每个 byte offset 的直接 final-file torn write、坏 checksum、exclusive-create 冲突，以及 write/file-fsync/close/POSIX-directory-fsync/read-back failure。覆盖“final file 已创建或完整落盘但 API 报错，且进程不重启”的每个阶段，断言只返回 `committed/not_committed/uncertain`，uncertain 同步禁止全部 Queue mutation 与 startNext/drain。
2. 添加目录含 invalid/torn 高 generation、同 generation 不同 mutation 文件、最大唯一完整 generation/前一 generation、Windows/POSIX final target 已存在、严格递增且永不复用编号、相同 mutation/item ID 自动重试与幂等去重、reopen/reconcile 后解除冻结的测试。断言 startNext running mutation committed 前 Provider 调用为 0，complete/fail mutation 未确定前下一项调用为 0；重启/session resume 的任何非空 Queue 都 paused，running 还转 queued 并显示 interrupted。再覆盖 package updated/source changed/missing、合法 mode freeze/unknown mode pause、failure pause、Stop/final envelope fsync race 和 `/clear` 不复制。
3. 运行 `npm test -- tests/unit/app-runtime/SessionQueueStore.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts tests/unit/app-runtime/SessionWorkspace.test.ts`，预期旧 text-only schema 与 launch path 失败。
4. 实现 discriminated payload、直接 exclusive-create `<generation>-<mutationId>.json` 的 immutable generation、strict checksum parser、故障状态/reconcile 和 `launchSkillInvocation()`；generation 大于所有已出现文件名序号，目标永不覆盖。queued Skill 只在 drain 时激活/执行，source mismatch/unknown Agent mode 的 pause mutation 只有 committed 才更新内存，not_committed 保留原项，uncertain 冻结。legacy 只在首个确定 committed 的 v2 state 后清理，最新两个有效 generation 不被清理。
5. 重跑同一命令，预期旧 Queue 正常恢复、新 Queue 不超限，post-create 错误不会产生磁盘/内存幽灵状态或继续 drain，同 ID 重试不重复 item，任意崩溃点只得到旧/新完整 state或显式 fail-closed conflict，Stop 不启动下一项、显式 resume 才继续。

**回归验证：** 运行 `npm test -- tests/unit/app-runtime tests/integration/bootstrapApp-resume.test.ts`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查持久化迁移、Stop/Queue 竞态、source substitution 和 session 切换。

## T13：动态 Skill 命令、稳定 `/skill` 与 dispatcher 接入

**目标：** 保持核心 registry sealed，通过组合快照提供动态短命令、帮助、补全、诊断、停用、reload 和 stale preflight。

**文件：** `src/commands/skillRegistry.ts`, `src/commands/types.ts`, `src/commands/context.ts`, `src/commands/dispatcher.ts`, `src/commands/completion.ts`, `src/commands/builtins/metadata.ts`, `src/commands/builtins/operations.ts`, `src/commands/builtins/handlers.ts`, `src/commands/builtins/index.ts`, `src/app/runtime/AppCommandExecutor.ts`, `tests/unit/commands/skillRegistry.test.ts`, `tests/unit/commands/builtins.test.ts`, `tests/unit/commands/registry.test.ts`, `tests/unit/commands/parser.test.ts`, `tests/unit/commands/dispatcher.test.ts`, `tests/unit/app-runtime/AppCommandExecutor.test.ts`

**依赖：** T3、T9、T12。

**测试先行：**

1. 添加 core precedence、short command、`/review` conflict、`/skill` raw args、`/skills` subcommands、help/list/suggest/completion generation、hot delete、stale packageHash/source、active-run typed Queue 和 failure input retention 测试。
2. 运行 `npm test -- tests/unit/commands tests/unit/app-runtime/AppCommandExecutor.test.ts`，预期 `/skill` 未知、动态 list 缺失或 action 未实现。
3. 实现 dynamic/composite registry view、核心 metadata/grammar/actions、executor preflight/commit 和 completion refresh；不 unseal 核心 registry。
4. 重跑同一命令，预期所有入口引用同一 generation，冲突只禁短命令，运行中调用形成 Skill Queue item而不提前激活。

**回归验证：** 运行 `npm test -- tests/unit/commands tests/unit/app-runtime/InputRouter.test.ts tests/integration/tui/command-framework.test.tsx`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查动态索引竞态、核心命令覆盖、输入消费和 Queue action 原子性。

## T14：AppRuntime、Status 与单列 Skill TUI

**目标：** 安全显示 catalog/active/child 状态和 typed activity，提供 SkillPanel，同时保证 composer、审批和单滚动布局不回归。

**文件：** `src/app/runtime/AppRuntime.ts`, `src/app/runtime/types.ts`, `src/app/status/StatusService.ts`, `src/tui/App.tsx`, `src/tui/components/SkillPanel.tsx`, `src/tui/components/TranscriptPane.tsx`, `src/tui/components/StatusBar.tsx`, `src/tui/components/StatusPanel.tsx`, `tests/unit/app-runtime/AppRuntime.test.ts`, `tests/unit/app-runtime/StatusService.test.ts`, `tests/unit/tui/SkillPanel.test.tsx`, `tests/unit/tui/commandInput.test.tsx`

**依赖：** T9、T11、T13。

**测试先行：**

1. 添加 available/active/shadowed/quarantined/watch-error/child 状态、secret/SOP/binding 隐藏、panel input capture、Escape、modal+composer、long content clipping 和 typed transcript activity 测试。
2. 运行 `npm test -- tests/unit/app-runtime/AppRuntime.test.ts tests/unit/app-runtime/StatusService.test.ts tests/unit/tui/SkillPanel.test.tsx tests/unit/tui/commandInput.test.tsx`，预期 snapshot/panel/activity 断言失败。
3. 扩展安全摘要 events/status，新增单列 SkillPanel 并复用现有 InputPane runtime controls；不渲染原始 JSON 或 child transcript。
4. 重跑同一命令，预期状态可区分且无数据泄漏，modal/panel 不卸载 composer，不产生第二滚动区域。

**回归验证：** 运行 `npm test -- tests/unit/tui tests/unit/app-runtime/StatusService.test.ts tests/integration/tui/command-framework.test.tsx`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查运行时控制可达性、信息泄漏、布局和状态一致性。

## T15：bundled commit/review/test 与 npm 发布清单

**目标：** 提供三个真实标准 Skill 包，模式/工具/history 符合 spec，并确保源码与 npm tarball 使用同一文件。

**文件：** `skills/commit/SKILL.md`, `skills/review/SKILL.md`, `skills/test/SKILL.md`, `package.json`, `tests/unit/skills/SkillCatalog.test.ts`, `tests/unit/commands/skillRegistry.test.ts`

**依赖：** T3、T13。

**测试先行：**

1. 直接把 repo `skills/` 作为注入 bundled root，添加同一 parser/依赖断言、T13 command view 的 `/review` core collision 与 `/skill review`、commit 无 push、review 无 write/execute、test recent=3，并精确断言 `commit=[read_file,glob_files,search_code,run_command]`、`review=[read_file,glob_files,search_code]`、`test=[read_file,glob_files,search_code,run_command]`，以及 tarball JSON file list 测试/检查。本任务不启动 bootstrap，也不要求 T16 resolver 已存在。
2. 运行 `npm test -- tests/unit/skills/SkillCatalog.test.ts tests/unit/commands/skillRegistry.test.ts`，预期 bundled 文件不存在；运行 `npm pack --dry-run --json`，预期结果不含三个 `SKILL.md`。
3. 编写最小 SOP 和 metadata，修改 `package.json.files`；不新增版本系统、安装器、脚本依赖或自动发布行为。
4. 重跑测试与 `npm pack --dry-run --json`，预期三个包通过同一 parser 且进入 tarball，现有 `/review` 仍是核心命令。

**回归验证：** 运行 parser、command registry 和 package JSON 相关测试；`tsx src`、`node dist/cli/main.js` 的 bundled root 等价性在依赖本任务的 T16/T17 验证。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查样板副作用、权限最小化、命令冲突和发布缺失。

## T16：bootstrap、session wiring、MCP 时序与 lifecycle

**目标：** 在真实应用装配固定 MCP 工具目录、catalog/watcher、control port、组合命令、private store 和 session runtime，确保启动时序、resume、completion refresh、ACL failure 与 dispose 无句柄泄漏。

**文件：** `src/app/skills/bundledRoot.ts`, `src/app/bootstrapApp.tsx`, `src/app/runtime/InputRouter.ts`, `src/app/session/SessionWorkspace.ts`, `tests/unit/skills/bundledRoot.test.ts`, `tests/integration/bootstrapApp-resume.test.ts`, `tests/unit/app-runtime/InputRouter.test.ts`, `tests/unit/app-runtime/SessionWorkspace.test.ts`

**依赖：** T3、T4、T5、T9、T11、T13、T14、T15。

**测试先行：**

1. 添加无用户/项目 Skill、真实 repo bundled root、注入 invalid/missing bundled root fatal、`tsx src`/`node dist` root 等价、用户隔离、MCP success/failure、MCP 修复必须重启而 Skill 文件修复可 reload、保留 control 名冲突、private store fail-closed、多个 session active 隔离、resume packageHash reconcile、watch publish、completion reset、clear 和 dispose 等待测试。真实 bundled 文件由已完成的 T15 提供；fatal fixture 使用独立注入根，不修改样板。
2. 运行 `npm test -- tests/integration/bootstrapApp-resume.test.ts tests/unit/app-runtime/InputRouter.test.ts tests/unit/app-runtime/SessionWorkspace.test.ts`，预期依赖未装配或生命周期断言失败。
3. 实现从当前 module URL 向上寻找同一 package `package.json + skills` 的 `resolveBundledSkillRoot()` 和测试注入；调整 bootstrap 顺序，base/MCP ready 后固定 ordinary tool universe 并打开 catalog，构造唯一 opaque control port/private store，为每个 controller 创建 runtime，统一 dispose watcher/poller/child/MCP/session。
4. 重跑同一命令，预期启动错误分类正确、session 不共享 active 状态、恢复/clear 语义正确、测试进程无悬挂句柄。

**回归验证：** 运行 `npm test -- tests/integration/bootstrapApp-resume.test.ts tests/integration/cli/cli.test.tsx`。

**任务后审查：** 高风险，3 个独立只读 reviewer；重点审查启动顺序、共享单例/session 状态、fatal 隔离和 dispose。

## T17：跨模块集成、全量回归与稳定 hash 审查

**目标：** 验证 schema -> catalog -> prompt -> AgentLoop -> session/Queue -> command/TUI 的完整链路，并消除公共接口改动造成的 mock、provider 和 Review 回归。

**文件：** `tests/integration/bootstrapApp-resume.test.ts`, `tests/integration/tui/command-framework.test.tsx`, `tests/integration/cli/cli.test.tsx`, 所有因公共类型扩展需要同步的现有测试 mock；仅在失败证明必要时修改对应实现文件。

**依赖：** T1-T16。

**测试先行：**

1. 添加 shared/isolated、run-level package/resource pinning、ordinary 工具猜中项目 Skill 路径但只产生 live/no-package provenance、opaque control spoof 拒绝、stable-ID archive 三态仲裁、完整未知未来行+torn tail+repair+continue-append、Windows 私有根/子项 ACL port failure、root/nearest-parent polling 发现丢失创建事件、typed Queue post-create 三态/uncertain 冻结/同 ID retry，以及 MCP-selected ordinary tool 的 FakeProvider 集成场景，并先运行确认缺少 wiring 时失败。
2. 运行 `npm test -- tests/integration/bootstrapApp-resume.test.ts tests/integration/tui/command-framework.test.tsx tests/integration/cli/cli.test.tsx`，预期新增集成断言先失败。
3. 只修复集成暴露的边界，不新增未在 spec/plan 中定义的兼容层；随后依次运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`。
4. 预期所有命令 exit 0；任何 flaky/环境失败必须单独复现和分类，不能忽略或改写为通过。

**回归验证：** `npm test` 全量必须覆盖 ReviewRunner、PermissionManager、ContextManager、MCP、session restore、命令和 TUI；`npm pack --dry-run --json` 必须通过结构化清单检查。

**任务后审查：** 高风险，3 个独立只读 reviewer 对当前完整 diff 审查；重点检查跨模块状态图、公共接口、测试遗漏、安全/权限和发布内容。任何审查后修改都使全量命令与审查失效并重跑。

## T18：tmux E2E、热更新实测与外部验收证据

**目标：** 在真实 CLI/TUI 中验证 shared、isolated、Stop/Steer/Queue、restart、run-level hot reload 和单滚动布局，并在不修改已批准规划文档的外部状态表记录稳定 change-set hash 与实际证据。

**文件：** `tests/e2e/tmux/agentcode-smoke.sh`, `tests/e2e/tmux/run-smoke.mjs`；`docs/task11/checklist.md` 在实现阶段保持只读，实际结果只进入 code-spec 外部结构化状态表。

**依赖：** T17。

**测试先行：**

1. 在隔离 HOME/project fixture 中添加三个 E2E 场景，先对未实现行为运行 `npm run e2e:tmux`，预期出现明确缺少 Skill 目录/命令/状态的失败。
2. 完成 E2E 驱动和必要的最小实现修正；覆盖 `/commit` 多 Skill union、`/skill test` child Steer/approval/summary、Skill Queue+Stop、restart/clear、多迭代 run 中正文/资源更新固定或 stale、下一 run 更新、非法 YAML 后原地修复且丢失候选事件时 polling-only 恢复、新 package 创建事件丢失时 root/nearest-parent polling-only 发现，以及长布局。
3. 运行 `npm run e2e:tmux`，预期全部场景通过；若 psmux/tmux 不可用，记录环境阻塞并不得宣称 E2E 通过。
4. 重新运行 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`、`npm pack --dry-run --json`，再从仓库根运行以下确定性变更集命令；命令只覆盖实现/测试目标，不包含四份已批准规划文档，输出与实际结果写入外部状态表：

   ```powershell
   node .claude/skills/code-spec/scripts/change-set-hash.mjs -- src/app/skills src/tools src/agent src/context src/system-prompt src/commands src/providers/types.ts src/session src/app/session src/app/runtime src/app/status src/app/bootstrapApp.tsx src/shared/windowsAcl.ts src/tui skills package.json tests
   ```

**回归验证：** 完整执行 `docs/task11/checklist.md` 并把结果记入外部状态表；所有失败返还对应 T1-T17，按测试先行和稳定 hash 流程重新打开任务，不在验收阶段直接顺手修改或写回 checklist。

**任务后审查：** 高风险，3 个独立只读 reviewer 审查 E2E 和最终完整变更集；必须绑定当前 change-set hash，确认没有以等待文本、假 fixture 或跳过分支伪造用户可观察行为。

## 执行顺序

```text
T1 -> T2 -> T3 -> T4
 |     +----------> T10 -> T11 ----> T12
 +----> T5 -> T6 -> T7 ----+          |
 +----> T8 -> T9 -----------+----------+-> T13 -> T14
                                      |       |      |
                                      +------> T15 --+-> T16
T1-T16 ------------------------------------------------> T17 -> T18
```

更精确的依赖集合：

- T1 无依赖。
- T2 依赖 T1；T3 依赖 T1、T2；T4 依赖 T3。
- T5 依赖 T1；T6 依赖 T1、T3、T5；T7 依赖 T5、T6。
- T8 依赖 T1；T9 依赖 T3、T6、T7、T8。
- T10 依赖 T2、T8；T11 依赖 T5、T7、T9、T10。
- T12 依赖 T8、T9、T11；T13 依赖 T3、T9、T12；T14 依赖 T9、T11、T13。
- T15 依赖 T3、T13，只创建并直接解析 bundled package，不启动 bootstrap；T16 依赖 T3、T4、T5、T9、T11、T13、T14、T15，再接入真实 resolver。因此任务编号与执行顺序一致，也不存在中间状态下的 fatal bundled 缺失。
- T17 依赖 T1-T16；T18 依赖 T17。

同一时间只实现一个会改变共享 runtime 状态图的任务。即使文件依赖允许，也不并行修改 `AgentLoop`、`ChatSessionController`、`AppSessionRuntime`、`SessionArchive` 或 `bootstrapApp`，避免测试和审查绑定到混合中间态。

## 任务证据与 must_fix 追踪

每个任务完成时在外部结构化状态中记录：目标文件 hash、change-set hash、先失败命令及摘要、通过命令及摘要、3 个 reviewer 结论、blocker、must_fix、用户风险决定和状态。文档正文不预填虚假通过记录。

任何 reviewer `must_fix` 必须映射到具体后续 task 或 checklist 条目；用户明确推迟时记录原话和影响。存在 blocker、hash 漂移、测试失败、未提供平台级只读 reviewer 或无法创建获批的隔离评审副本时，任务不能标记 complete。
