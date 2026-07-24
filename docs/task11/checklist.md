# 渐进式 Skill 能力包与隔离执行 Checklist

## 绑定输入

- `docs/task11/spec.md`: `e799f86ffaee643211f34a5c5e314ee987cb09fb`
- `docs/task11/plan.md`: `a146fd490eafcddf53f4ffa095a9da9c93207b10`
- `docs/task11/tasks.md`: `951b7c3505cbd718ec8a6a3216d698f0666499f6`

## 规划阶段状态

- [ ] 四份文档的当前 hash 已由要求数量的独立只读 reviewer 按 rubric 评审通过。（验证：核对外部版本与批准状态表；预期：每份文档 3 个 reviewer 均 `total >= 80`、分项和等于 total、blockers 为空）
- [ ] spec、plan、tasks、checklist 已分别获得用户对当前 hash 的明确批准。（验证：核对外部状态表中的用户原话与 hash；预期：不存在以“继续”或实现授权代替文档批准的记录）
- [ ] 实现代码修改已在四份文档获批后单独取得授权。（验证：核对授权原话；预期：明确列出允许修改的实现、测试、配置、bundled Skill 与 package 文件）

## 需求行为

- [ ] AC1：严格 schema 接受标准 Agent Skills 和扁平字符串扩展，拒绝 description control char、嵌套/类型混淆和非法 model ID，`allowed-tools` 不授权；规范预算只有一个常量来源。（验证：`npm test -- tests/unit/skills/parseSkill.test.ts`；预期：合法/非法 table cases 与每个 N-1/N/N+1 阈值全通过，权限规则没有新增）
- [ ] AC2：五级 scope、稳定优先级、shadow、重复候选、全部扫描上限和目录安全结果不依赖创建顺序、Windows 大小写或 project/home 绝对路径；跨包 64 MiB 的 N-1/N/N+1、bundled 预算保留、稳定 overflow quarantine 与缩小恢复均确定。（验证：`npm test -- tests/unit/skills/SkillCatalog.test.ts tests/unit/skills/SkillPackageReader.test.ts`；预期：乱序/移动根 fixture 得到相同 effective snapshot/sourceId/diagnostics，预算外候选读取 0 bytes）
- [ ] AC3：未激活时 Provider 只看到 name、description 和激活方式，不看到正文、资源内容或绝对路径。（验证：`npm test -- tests/unit/skills/SkillPromptRenderer.test.ts`；预期：captured system/catalog 通过泄漏断言，空 catalog 不注册 activate tool）
- [ ] AC4：shared 正文在下一 Provider 请求 durable 注入，重复激活去重、多 Skill 顺序稳定；同一顶层 run 固定 run-start package snapshot，停用和 `/clear` 清除。（验证：`npm test -- tests/unit/skills/SkillSessionRuntime.test.ts tests/unit/skills/RunSkillSnapshot.test.ts tests/unit/session/ChatSessionController.test.ts`；预期：run/iteration generation、预算拒绝和 active set 断言全通过）
- [ ] AC5：全部 digest/checksum wire 值恰为 64 位 ASCII 小写 hex，packageHash 通过跨平台 golden vector 覆盖完整 typed manifest；`read_skill_resource` 的 `{name,path,mode}` 与 content/materialized union 明确，拒绝绝对路径、盘符、UNC、`..`、控制字符、目录、软/硬链接、超限、替换竞态和 snapshot drift；materialize 每次返回新的 owner-private 副本并标记 owner 可写。（验证：`npm test -- tests/unit/skills/SkillPackageReader.test.ts tests/unit/skills/SkillPrivateStore.test.ts tests/unit/skills/skillControlHandlers.test.ts`；预期：loader/control 不披露原包路径，stale 不返回新 bytes，同用户篡改旧副本不污染下一副本；普通工具即使猜中项目 Skill 源路径，也只产生 live ordinary output，不能替换 SOP/resource result、取得 package provenance或伪造实际执行 hash）
- [ ] AC6：ordinary registry 正确处理无 active、白名单并集、Plan 交集、交集为空仍可激活、isolated exact、MCP promotion 和猜名拒绝；两个系统工具只通过 opaque control port 分派。（验证：`npm test -- tests/unit/tools/scopedRegistry.test.ts tests/unit/agent/ControlToolRegistry.test.ts tests/unit/mcp/CompositeRegistry.test.ts`；预期：ordinary declarations/get 一致，mode 移除工具不被误判为缺失依赖，未选工具 unknown，伪造 ToolDefinition 字段或保留名称不能获得 control capability）
- [ ] AC7：bundled 无效阻止启动，用户/项目无效只隔离，MCP 初始化后才校验；quarantined Skill 原地修复、无 rename 且丢失 fs event 时仅由 polling reload 恢复，MCP 工具修复必须重启。（验证：`npm test -- tests/unit/skills/SkillCatalog.test.ts tests/unit/skills/SkillWatcher.test.ts tests/integration/bootstrapApp-resume.test.ts`；预期：固定工具目录、fatal/recoverable 分类与 catalog generation 符合 spec）
- [ ] AC8：显式 shared 调用先持久化、隐式激活不增加 turn，参数 raw/argv/escaping/超限/provenance 正确且不进入 system。（验证：`npm test -- tests/unit/skills/SkillSessionRuntime.test.ts tests/unit/skills/SkillPromptRenderer.test.ts tests/unit/session/SessionArchive.test.ts`；预期：archive-before-success 和 role separation 断言全通过）
- [ ] AC9：isolated none/recent/summary、规范 token 边界、同 Provider strict model/context resolver 和连续无复用调用正确，主历史只有 invocation/summary。（验证：`npm test -- tests/unit/skills/SkillHistoryBuilder.test.ts tests/unit/skills/SkillModelResolver.test.ts tests/unit/context/contextWindow.test.ts tests/unit/skills/SkillRunController.test.ts`；预期：父 messages 未修改、tool pairs 完整、未知显式 model 在 Provider 前拒绝、child IDs 不同）
- [ ] AC10：child 正常/失败/摘要 fallback/Stop/崩溃/archive limit/副作用路径都有 typed 终态；32 MiB archive 固定 64 KiB terminal reserve、256 KiB 单条非终态上限和 512 KiB Provider/tool operation allowance。普通 append 满足 `current + record + reserve <= total`，每次 operation 前满足 `current + allowance + reserve <= total`。Stop 覆盖全部阶段和未开始 sibling并暂停 Queue。（验证：`npm test -- tests/unit/skills/SkillRunController.test.ts tests/unit/skills/SkillRunArchive.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts`；预期：容量不足时普通 event 不越过 reserve、Provider/tool 未启动且工具副作用计数为 0；获准启动后 bounded result 与唯一终态均可 fsync，已完成副作用不声称回滚）
- [ ] AC11：顶层 run 固定 package/resource/tool snapshot；activate+ordinary 不执行普通工具，多个 shared 顺序稳定，mixed shared/isolated 与多个 isolated 整批拒绝，下一迭代只应用同 run activation。（验证：`npm test -- tests/unit/skills/RunSkillSnapshot.test.ts tests/unit/agent/AgentLoop.test.ts tests/unit/agent/ToolScheduler.test.ts`；预期：多迭代 packageHash 不漂移且所有 tool calls 有配对结果）
- [ ] AC12：核心 registry 仍 sealed，动态 lookup/list/suggest/help/completion 同 generation，核心冲突不覆盖，stale command 安全拒绝。（验证：`npm test -- tests/unit/commands/skillRegistry.test.ts tests/unit/commands/registry.test.ts tests/unit/commands/parser.test.ts tests/unit/commands/builtins.test.ts`；预期：`/review` 为 core、`/skill review` 为 Skill）
- [ ] AC13：Queue v2 使用稳定 mutationId/queueItemId、queued/running 状态、64 位小写 hex checksum、direct exclusive-create 且永不覆盖的 `<generation>-<mutationId>.json`；generation 大于所有已出现文件名序号并永不复用。覆盖 v1 migration、write-side 大小上限、每个 byte offset torn/bad checksum、exclusive target 冲突、write/file-fsync/close/POSIX-directory-fsync/read-back failure，以及 final file 已创建后不重启的 reconcile。（验证：`npm test -- tests/unit/app-runtime/SessionQueueStore.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts tests/unit/app-runtime/SessionWorkspace.test.ts`；预期：结果仅为 committed/not_committed/uncertain；uncertain 禁止全部 Queue mutation/startNext/drain，相同 ID 重试幂等，同代冲突 fail closed；running committed 前不启动 Provider，complete/fail 未确定前不启动下一项，restart/resume 非空 Queue 一律 paused且 running 转 queued；Skill source/mode/Stop pause 只有 durable committed 才更新内存）
- [ ] AC14：watcher 的 150 ms 防抖、2 秒 polling、1,024 handle cap、全部 root/不存在 root 的最近父目录/effective/shadowed/quarantined 候选 fingerprint、分段写/rename/删除/根后创建/error/manual reload/dispose 只发布完整 candidate，并有真实 Windows/Linux Node backend 证据。（验证：`npm test -- tests/unit/skills/SkillWatcher.test.ts` 加平台测试；预期：分别丢弃新 root/package 创建事件与隔离候选修改事件后，root/parent 目录项 fingerprint 和 candidate fingerprint 均可 polling-only 恢复；8 MiB 且 rescan<=350 ms fixture 在 2.5 秒内可见；generation 单调、超 cap degraded、last-good 保留、dispose 后零 pending handles）
- [ ] AC15：archive/restore 为 shared activity/单记录 `skill-turn` envelope 使用稳定 recordId/transactionId，覆盖每个偏移 torn write与 write/fsync 的 committed/not_committed/uncertain 仲裁；uncertain 冻结后续 append/Provider/tool/Queue，相同 ID 重试幂等。framing repair 只截最后 newline 后 bytes，完整未知未来 record 必须 byte-for-byte 保留，再 append/restart 仍恢复新行。（验证：`npm test -- tests/unit/session/SessionArchive.test.ts tests/unit/session/SessionRestore.test.ts tests/unit/session/SessionCleaner.test.ts tests/unit/skills/SkillPrivateStore.test.ts tests/unit/shared/windowsAcl.test.ts tests/integration/bootstrapApp-resume.test.ts`；预期：复合 turn 全有或全无、未知完整行不被 schema-based repair 删除；POSIX uid/mode、Windows 私有根关闭外部继承并设置 inheritable owner/SYSTEM ACE、child 只继承该根、父 session 联动和 24h orphan 均通过）
- [ ] AC16：child active 时 Enter/Steer 路由 child，`/status` 可用，审批期间 composer 保留，Stop 等待 stopped 归档且不启动下一 Queue。（验证：`npm test -- tests/unit/session/ChatSessionController.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts tests/unit/tui/commandInput.test.tsx`；预期：路由 sink、状态顺序和 composer mount 断言全通过）
- [ ] AC17：三个 bundled 包通过同一 parser，精确工具表分别为 commit/read+glob+search+run、review/read+glob+search、test/read+glob+search+run，模式/history 最小化，命令冲突正确，并进入 npm tarball。（验证：`npm test -- tests/unit/skills/SkillCatalog.test.ts tests/integration/cli/cli.test.tsx` 与 `npm pack --dry-run --json`；预期：工具名逐项相等，JSON file list 含 `skills/commit/SKILL.md`、`skills/review/SKILL.md`、`skills/test/SKILL.md`）
- [ ] AC18：`/skills`、`/status`、transcript/notice 安全显示全部 Skill 状态，不泄漏 SOP/binding/child transcript/secret，布局无双滚动。（验证：`npm test -- tests/unit/tui/SkillPanel.test.tsx tests/unit/app-runtime/StatusService.test.ts tests/unit/tui/commandInput.test.tsx` 加 tmux 长布局场景；预期：安全文本断言和单列布局检查通过）
- [ ] AC19：项目 Skill 不能提权、control capability 不能伪造、工具猜名不能绕过、ordinary live-path output 不能冒充 package provenance、资源读取拒绝 hardlink/TOCTOU/package drift；catalog 只在完整校验后原子发布内存 generation。Queue/session activity/envelope 使用稳定 ID、不可覆盖记录和 committed/not_committed/uncertain 仲裁，uncertain 时零后续调度，同 ID 自动重试不重复。（验证：`npm test -- tests/unit/skills tests/unit/agent/ControlToolRegistry.test.ts tests/unit/tools/scopedRegistry.test.ts tests/unit/tools/executor.test.ts tests/unit/app-runtime/SessionQueueStore.test.ts tests/unit/session/SessionArchive.test.ts tests/unit/session/SessionRestore.test.ts`；预期：所有 deny/failure/uncertain path 不产生虚假成功、半 turn、重复 Queue item或越界副作用，不存在 catalog fsync 的虚假断言）
- [ ] AC20：新增测试与现有单元、集成、Review、Permission、Context、MCP、session、command、TUI 回归全部通过。（验证：`npm test`；预期：Vitest exit 0，无 skipped/flaky 被当作通过）
- [ ] AC21：shared 真实流程完成目录披露、`/commit`、第二 Skill 并集、restart/resume 和 `/clear`。（验证：`npm run e2e:tmux` 的 shared Skill 场景；预期：请求工具列表、active 状态和重启前后 packageHash 证据一致，clear 后 active=0）
- [ ] AC22：isolated 真实流程完成 child streaming、Steer、审批、摘要、Skill Queue、Stop 和显式恢复。（验证：`npm run e2e:tmux` 的 isolated Skill 场景；预期：主 transcript 无 child 完整轨迹，Stop 后 Queue paused，恢复按实际 hash 完成）
- [ ] AC23：多迭代顶层 run 中同时更新正文和资源，整个 current run 固定旧 packageHash/变更资源 stale，下一顶层 run 才更新；非法 YAML 隔离后原地修复并丢弃候选事件时由 candidate poll 恢复，新 package 创建事件丢失时由 root/nearest-parent poll 发现。（验证：`npm run e2e:tmux` 的 Skill reload 场景；预期：观察到旧/新 packageHash 顶层 run 边界、应用不中断、两类 polling-only fixture 在各自 2.5 秒条件下恢复短命令）
- [ ] AC24：规划阶段仅变更四份 task11 文档，实现阶段有单独授权和稳定 change-set 证据。（验证：规划阶段运行 `git status --short`；预期：只有 `docs/task11/` 四个文件。实现阶段运行 code-spec change-set hash 命令并核对授权范围）

## 集成与回归

- [ ] 现有 core `/review`、冻结目标和 ReviewRunner snapshot tools 完全不接入 Skill registry。（验证：`npm test -- tests/unit/review/ReviewRunner.test.ts tests/unit/review/targetFreeze.test.ts tests/unit/commands/builtins.test.ts`；预期：既有 Review AC 全通过且 `/review` source=core）
- [ ] Plan 和 Review 的只读上限不能被 shared/isolated Skill、system tool或 selected MCP 扩大。（验证：`npm test -- tests/unit/tools/scopedRegistry.test.ts tests/unit/tools/permissions/modePolicy.test.ts tests/unit/app-runtime/PermissionManager.test.ts`；预期：write/execute 在只读模式不可见且不可 get）
- [ ] PermissionManager session 临时规则不跨 session，child 复用当前 session 而不创建全局 grant。（验证：`npm test -- tests/unit/app-runtime/PermissionManager.test.ts tests/integration/bootstrapApp-resume.test.ts`；预期：session A allow_session 在 B 不生效）
- [ ] ContextManager 自动/手动/emergency compaction 不重复或保留已停用 SOP，动态 system 成本计入水位。（验证：`npm test -- tests/unit/context/contextManager.test.ts tests/unit/context/compaction.test.ts`；预期：compacted Provider messages 不含 durable Skill body）
- [ ] OpenAI/Anthropic wire payload 不包含 provenance、uiText、sourceId、local path 或 child archive metadata。（验证：`npm test -- tests/integration/streaming/openai.test.ts tests/integration/streaming/anthropic.test.ts`；预期：捕获 JSON 只含协议字段）
- [ ] MCP 默认 hidden/search 行为对无 active Skill 保持，只有 exact selected ordinary tool 在当前 environment 暂时声明；进程内工具目录固定，MCP 修复不被 `/skills reload` 伪装为生效。（验证：`npm test -- tests/unit/mcp/CompositeRegistry.test.ts tests/unit/mcp/mcpSearchTools.test.ts tests/unit/tools/scopedRegistry.test.ts tests/integration/bootstrapApp-resume.test.ts`；预期：global registry declaration 未变化，只有 restart fixture 得到新工具）
- [ ] 旧 session、Queue v1、未知未来 activity/record 和没有任何用户/项目 Skill 目录的启动路径继续工作。（验证：`npm test -- tests/unit/session/SessionRestore.test.ts tests/unit/app-runtime/SessionQueueStore.test.ts tests/integration/bootstrapApp-resume.test.ts tests/integration/cli/cli.test.tsx`；预期：legacy fixtures 无迁移错误，完整未知 record 在 torn-tail repair 前后 bytes 相同）
- [ ] Help、completion、unknown command 建议和 dynamic Skill short commands 始终读取同一 generation。（验证：`npm test -- tests/unit/commands/skillRegistry.test.ts tests/integration/tui/command-framework.test.tsx`；预期：reload 前后不存在混合候选）

## 构建与测试

- [ ] 类型检查通过。（验证：`npm run typecheck`；预期：exit 0，所有 ToolRegistry/Provider/Session mock 已同步）
- [ ] lint 通过且未使用写入式 formatter 代替检查。（验证：`npm run lint`；预期：exit 0）
- [ ] 全量单元与集成测试通过。（验证：`npm test`；预期：exit 0，无未解释失败）
- [ ] 构建通过。（验证：`npm run build`；预期：exit 0，dist CLI 可加载 bundled root）
- [ ] code-spec helper 自测通过。（验证：`npm run test:skills`；预期：exit 0）
- [ ] npm 发布清单通过。（验证：`npm pack --dry-run --json`；预期：输出是可解析 JSON，三个 bundled `SKILL.md` 均存在且没有 secret/临时 child archive）
- [ ] 当前实现变更集 hash 已生成并覆盖完整实现/测试范围且不自引用规划文档。（验证：从仓库根运行 `node .claude/skills/code-spec/scripts/change-set-hash.mjs -- src/app/skills src/tools src/agent src/context src/system-prompt src/commands src/providers/types.ts src/session src/app/session src/app/runtime src/app/status src/app/bootstrapApp.tsx src/shared/windowsAcl.ts src/tui skills package.json tests`；预期：输出 schema 为 `code-spec-change-set-v1`，hash 记入外部状态表，生成证据前后四份 task11 文档 hash 不变）

## 安全、权限与回滚

- [ ] `visible-tools` 只改变可见性，不创建 permission rules，不采纳 `allowed-tools` 为授权。（验证：运行 parser/scoped registry/PermissionManager 测试并检查临时权限文件；预期：无 Skill 导致的新增 allow rule）
- [ ] `activate_skill`/`read_skill_resource` 只存在于无公开 register 的 opaque control port；任意 ordinary/MCP ToolDefinition 的同名或 `permissionPolicy/scheduling` 字段均不能分派 control handler。（验证：`npm test -- tests/unit/agent/ControlToolRegistry.test.ts tests/unit/tools/executor.test.ts tests/unit/tools/scopedRegistry.test.ts tests/unit/mcp/McpToolAdapter.test.ts`；预期：保留名冲突启动失败，伪造字段无语义，ordinary execution 始终进入 PermissionManager）
- [ ] user arguments、Skill body 和 resource content 的消息角色、预算和 redaction 分离。（验证：`npm test -- tests/unit/skills/SkillPromptRenderer.test.ts tests/unit/session/SessionArchive.test.ts tests/integration/streaming/openai.test.ts tests/integration/streaming/anthropic.test.ts`；预期：system 无 user binding，wire 无 internal metadata）
- [ ] package root、hardlink、resource 文件替换与 run snapshot drift 均 fail closed；materialized 副本的同 owner 可写边界被显式标记且不污染原包 provenance，普通工具猜中的 live source bytes 也不能取得该 provenance。（验证：`npm test -- tests/unit/skills/SkillPackageReader.test.ts tests/unit/skills/SkillPrivateStore.test.ts tests/unit/skills/RunSkillSnapshot.test.ts`；预期：nlink/fingerprint/resourceHash 不匹配时不返回替换内容，packageHash 不漂移，旧副本 mutation 不影响新 materialization）
- [ ] child/materialized workspace 的 POSIX owner/mode 与 Windows owner SID/DACL 只允许 owner/SYSTEM；Windows 私有根关闭外部继承并设置可向下继承的显式 ACE，child 可继承但来源只能是该已验证根。父 session 删除联动清理，24h orphan 规则不删除 paused/recoverable session。（验证：`npm test -- tests/unit/skills/SkillPrivateStore.test.ts tests/unit/shared/windowsAcl.test.ts tests/unit/session/SessionCleaner.test.ts` 加真实双主体 Windows ACL smoke；预期：owner 不符、额外 SID、根外 inherited allow 或 read-back 失败时在 Provider 前拒绝；probe SID 读取为 access denied。缺少双主体 runner 时记录 blocked，不得用 mock 标记通过）
- [ ] bundled fatal、用户 quarantine、watch degraded 和 active invalidation 不会被静默降级。（验证：`npm test -- tests/unit/skills/SkillCatalog.test.ts tests/unit/skills/SkillWatcher.test.ts tests/unit/skills/SkillSessionRuntime.test.ts`；预期：每个状态都有稳定 diagnostic/activity）
- [ ] Stop 或 archive/Queue `io_uncertain` 后没有 Provider/summary/child/tool/Queue 继续启动，已完成副作用明确不回滚。（验证：`npm test -- tests/unit/skills/SkillRunController.test.ts tests/unit/app-runtime/AppSessionRuntime.test.ts tests/unit/session/ChatSessionController.test.ts tests/unit/app-runtime/SessionQueueStore.test.ts`；预期：abort/fault 后 call count 不增加、Queue paused/frozen）
- [ ] 回滚不删除用户 Skill、Queue、session activity 或 child archive。（验证：检查回滚方案和 legacy reader tests；预期：移除 bootstrap feature wiring 后旧应用可安全忽略新 records，Queue v2 reader 仍保留）
- [ ] 无 Skill fixture 与 watcher degraded fixture 均可启动和完成普通 Agent turn。（验证：`npm test -- tests/integration/cli/cli.test.tsx tests/integration/bootstrapApp-resume.test.ts`；预期：普通工具、Review、Queue 行为保持）

## 端到端

- [ ] shared Skill：启动 -> 查看精简目录 -> `/commit` -> 第二 shared Skill -> 工具并集 -> restart/resume -> `/clear`。（验证：`npm run e2e:tmux` shared 场景；预期：每阶段状态、hash、tools 和 transcript 符合 AC21）
- [ ] isolated Skill：`/skill test` -> child streaming -> Steer -> permission approval -> summary -> Skill Queue -> Stop -> `/queue run`。（验证：`npm run e2e:tmux` isolated 场景；预期：composer 始终可用、主历史无 child trace、Queue 语义符合 AC22）
- [ ] hot reload：多迭代 run 中编辑正文/资源 -> 当前 run 固定 packageHash 或 stale -> 下一 run 更新 -> 非法 YAML 隔离 -> 原地修复且丢失候选事件 -> candidate polling-only 恢复 -> 新 package 创建事件丢失 -> root/nearest-parent polling-only 发现短命令。（验证：`npm run e2e:tmux` reload 场景；预期：顶层 run/packageHash 边界和诊断符合 AC23）
- [ ] 单列布局：长 transcript + Skill panel + modal + composer 在终端中不重叠且没有第二个滚动区域。（验证：tmux 截屏文本/布局断言与 `tests/unit/tui/SkillPanel.test.tsx`；预期：只有 transcript 主裁剪区，InputPane 保持可见）
- [ ] psmux/tmux 不可用时记录为环境阻塞，不把未运行写成通过。（验证：检查 E2E 命令实际 exit/output；预期：证据明确为通过或阻塞，无空白结果）

## 验收记录

本 checklist 在当前四份文档 hash 获得用户明确批准并进入实现阶段后，才成为保持只读的批准输入。下表只描述证据槽位，不写回实际 hash、输出或勾选状态；所有实际结果、命令输出、OS/Node/Provider/文件系统类型、Windows owner/probe SID、change-set hash 和 reviewer 结论保存在 code-spec 外部结构化状态表，避免修改本文使文档批准或实现 hash 自失效。

| 条目 | 当前变更集 hash | 实际结果 | 证据 | 状态 |
|------|-----------------|----------|------|------|
| schema、catalog 与资源安全 | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| prompt、工具白名单与 AgentLoop 屏障 | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| shared、isolated 与 session archive | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| Queue、命令、TUI 与 hot reload | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| bundled package 与 npm tarball | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| typecheck、lint、test、build | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| tmux shared/isolated/reload E2E | 未生成（实现未授权） | 未执行 | 规划阶段无运行证据 | 未执行 |
| 最终 3-reviewer 完整 diff 审查 | 未生成（实现未授权） | 未执行 | 规划阶段无评审证据 | 未执行 |
