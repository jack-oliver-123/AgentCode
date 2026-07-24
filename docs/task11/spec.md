# 渐进式 Skill 能力包与隔离执行 Spec

## 背景

AgentCode 目前可以通过 system prompt、斜杠命令、内置工具和 MCP 工具完成多轮任务，但可复用操作仍需要用户反复输入相同提示词。现有命令注册表在启动后封闭，AgentLoop 在一轮开始时固定 system prompt 和工具声明，会话归档也没有 Skill 激活状态或独立执行记录，因此不能直接满足 Skill 的按需加载、热更新、工具收窄和隔离执行要求。

公开实现调研表明，Agent Skills 生态已经形成三个可复用共识：启动只披露名称和说明，使用时加载完整 `SKILL.md`，引用资源再按需读取；用户可以显式调用，模型也可以根据说明自行激活；复杂流程可以在独立上下文中运行并把结果带回主对话。AgentCode 在遵守 Agent Skills 格式的基础上增加运行策略，但不得把 AgentCode 扩展伪装成标准字段。

调研依据：

- [Agent Skills 格式规范](https://agentskills.io/specification)
- [Agent Skills 客户端实现指南](https://agentskills.io/client-implementation/adding-skills-support)
- [Claude Code Skills](https://code.claude.com/docs/en/slash-commands)
- [Codex Skills](https://developers.openai.com/codex/skills)
- [OpenClaw Skills](https://github.com/openclaw/openclaw/blob/main/docs/tools/skills.md)
- [Hermes Agent Skills](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/skills.md)
- [OpenHuman Skills Runtime](https://github.com/tinyhumansai/openhuman/blob/main/src/openhuman/skills/README.md)
- [Harness Skills](https://developer.harness.io/docs/platform/harness-ai/harness-skills/)

## 目标

- 让用户把重复使用的 AI 操作保存为可移植的 Markdown Skill 包，并由 AgentCode 自动发现。
- 启动时只向模型披露精简目录，激活后才加载完整 SOP，支持引用资源继续按需加载。
- 支持共享主对话与独立子对话两种执行模式，并保持停止、Steer、Queue、权限审批和会话恢复语义一致。
- 使用 Skill 声明的工具可见白名单缩小模型工具面，同时继续由现有 PermissionManager 决定实际执行权限。
- 支持多个共享 Skill、动态斜杠短命令、热更新和 session 级激活状态。
- 随发行包提供可直接运行和参考的 `commit`、`review`、`test` 三个 Skill 包。

## 本阶段交付物

- 本阶段只创建并评审 `docs/task11/spec.md`、`plan.md`、`tasks.md`、`checklist.md` 四份规划文档。
- 文档批准不构成实现代码、测试、配置、依赖、内置 Skill 内容、commit、push 或 PR 的修改授权。

## 功能需求

### F1：兼容的目录型 Skill 包

- 一个 Skill 是包含入口 `SKILL.md` 的目录；同一目录可以包含 `scripts/`、`references/`、`assets/`、模板、示例及其他辅助文件。
- `SKILL.md` 使用 YAML frontmatter 和 Markdown 正文。标准字段遵循 Agent Skills 规范：必填 `name`、`description`，可选 `license`、`compatibility`、`metadata`、`allowed-tools`。
- `name` 必须是 1 到 64 个字符的小写字母、数字和单连字符组合，不得以连字符开头或结尾，不得含连续连字符，并与父目录名一致。
- `description` 必须是非空的一句话用途说明，最长 1024 个 Unicode 字符，并同时说明能力和适用时机；不得包含换行、NUL 或其他 C0/C1 控制字符，注入目录时按结构化字段转义。
- `metadata` 必须保持“字符串键到字符串值”的标准形态。AgentCode 扩展使用带命名空间的扁平键，不使用嵌套对象或自创顶层字段。
- Skill 正文保持普通 Markdown，使不了解 AgentCode 扩展的兼容 Agent 仍能读取并执行核心 SOP。

### F2：AgentCode 执行元信息

- `metadata.agentcode.execution` 必填，只允许字符串值 `shared` 或 `isolated`。
- `metadata.agentcode.visible-tools` 必填，值是以空白分隔的精确工具名；空字符串表示除系统级 Skill 工具外不向模型暴露普通工具。
- `metadata.agentcode.history` 仅允许 `isolated` Skill 使用，取值为 `none`、`summary` 或 `recent`，默认 `none`。
- `metadata.agentcode.history-turns` 仅在 history 为 `recent` 时允许，必须是字符串形式的 1 到 20 之间整数。
- `metadata.agentcode.model` 仅允许 `isolated` Skill 使用；缺省时继承主 session 模型，存在时必须匹配 `[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}`。v1 始终复用主 session 的 Provider 实例、base URL 和凭据，不允许切换 Provider；显式 model 必须由严格 context-window 表解析，未知前缀在调用 preflight 时拒绝。
- v1 不定义 `required-tools`、可选工具或 Skill 自己的权限模式。`visible-tools` 中的每个工具都必须存在，否则 Skill 无效。
- 标准实验字段 `allowed-tools` 只作为跨客户端提示保留，不会授予 AgentCode 权限，也不会替代 `visible-tools`。

### F3：发现范围、优先级与目录快照

- AgentCode 在启动时发现 bundled、用户级和项目级 Skill。
- 项目级扫描 `<projectRoot>/.agentcode/skills/` 与 `<projectRoot>/.agents/skills/`；用户级扫描 `~/.agentcode/skills/` 与 `~/.agents/skills/`；bundled 根目录来自当前 AgentCode 安装包。
- 确定性优先级为：项目 `.agentcode`、项目 `.agents`、用户 `.agentcode`、用户 `.agents`、bundled。高优先级同名 Skill 覆盖低优先级定义，并产生可见 shadowed 诊断。
- 同一根目录中重复声明同一名称、目录不安全或无法确定唯一入口时，相关候选被隔离，不以目录遍历顺序决定结果。
- 项目 Skill 与当前自动加载的项目规则采用同一工作区信任边界，但其来源必须随目录项、激活状态和结果一起显示；项目内容不能扩大工具或文件权限。
- 发现过程遵守本文“规范预算与稳定标识”中的目录数量、深度、文件大小和总扫描预算；超过预算的候选被明确诊断，不能静默截断完整 SOP 后继续运行。

### F4：第一级目录披露

- session 启动和每次模型请求重建环境时，只把当前有效且允许模型激活的 Skill 名称、说明和激活方法注入目录区，不注入正文、资源内容或本地绝对路径。
- 无有效 Skill 时不注入空目录，也不向 Provider 注册无可用目标的 `activate_skill`。
- 目录有固定 estimated-token 预算；超出预算时按有效优先级和名称稳定排序选择，明确标记省略数量。省略项仍可由用户通过 `/skill <name>` 显式调用，并可在 `/skills` 中查看。
- 被隔离或被覆盖的 Skill 不作为可自动选择项注入，但诊断仍可由用户查看。Agent mode 只参与工具集合交集，不让一个工具依赖已通过进程级校验的 Skill 变成“模式不兼容”。

### F5：第二级激活与 durable context

- 模型通过系统级 `activate_skill` 工具按名称激活 Skill；用户通过 `/skill <name> [arguments]` 或无冲突的 `/<name> [arguments]` 显式激活或调用。
- shared Skill 首次激活后作为当前 session 的 durable 状态存在；重复激活是幂等操作，只更新最近使用顺序，不重复注入正文。
- 所有 active shared Skill 的完整、未截断正文在核心身份和不可覆盖安全约束之后、普通任务指令之前，以独立结构化区块注入 system context。
- 每个顶层 run 在首个 pre-loop 工作前固定一个不可变 catalog/package 快照。system prompt、Skill 目录、active Skill 内容和有效工具声明在每次 Provider 请求边界从该 run 快照重建，因此模型在一次工具激活后的下一个 AgentLoop 迭代即可获得正文和收窄后的工具集；外部热更新不能替换当前 run 的包版本。
- active Skill 的合计内容超出当前模型允许的 Skill 预算时，新的激活被拒绝并保留既有 active 集；不得截断 SOP 或挤掉早先 Skill 后报告成功。
- 模型不能静默停用 shared Skill。用户可通过 `/skills deactivate <name>` 或 `/skills deactivate --all` 停用；`/clear` 创建的新 session 没有 active Skill。

### F6：第三级资源读取

- 系统级 `read_skill_resource` 工具输入固定为 `{ name, path, mode? }`：`mode` 只能是 `content | materialize`，缺省为 `content`。它按 Skill 名称与相对路径读取已激活包内的单个资源，不受 `visible-tools` 限制。
- catalog 快照包含按规范相对路径排序的完整资源 manifest。entry 只有 `{path,type:'directory',size:0,sha256:null}` 或 `{path,type:'file',size,sha256}` 两种；`SKILL.md` 不重复进入资源 entry。所有 SHA-256 wire 值，包括 `definitionHash`、entry `sha256`、`resourceHash`、`packageHash` 和 checksum，都固定为 64 个 ASCII 小写十六进制字符。`packageHash` 是无 BOM、无尾随换行的 UTF-8 `JSON.stringify({schema:'agentcode-skill-package-v1',definitionHash,resources})` 的 SHA-256，字段顺序如式中固定，path 先做 NFC 与 `/` 分隔并按 UTF-8 bytes 排序。激活内容只列出有界清单，不预读正文；清单显示超限不影响 run 快照持有完整 manifest。
- 资源路径必须经过逐段校验、规范化和真实路径边界检查；拒绝绝对路径、盘符路径、UNC、`..`、控制字符、符号链接、硬链接（`nlink != 1`）、目录/设备目标和超限文件。
- 每次读取从 held handle 计算内容 hash 并与当前 run 的 expected resource hash 比较；资源已改变时返回 `stale_skill_resource`，不得在旧 `packageHash` 下返回新内容。
- `content` 只返回不超过文本输出上限的严格 UTF-8，结果为 `{kind:'content',content,encoding:'utf-8',size,resourceHash,packageHash}`；二进制、无效 UTF-8 或更大文本返回 `materialization_required`，不返回前缀。`materialize` 对任意未超单资源上限的 regular file 建立一次性副本，结果为 `{kind:'materialized',materializationId,path,size,copiedSha256,packageHash,mutableBySessionOwner:true}`。未知 mode 返回 `invalid_resource_mode`。
- materialized 副本位于 session 私有 workspace，每次调用使用新的 `materializationId` 和路径，不复用内容寻址缓存；复制完成后从目标 held handle 复核 `copiedSha256` 再返回。POSIX `0600` 和 Windows 当前用户 ACL 的目的只是阻止其他 OS 主体读取，不声称能阻止同一用户修改、替换或删除副本，也不把后续普通工具实际消费的 bytes 继续宣称为 `packageHash` 下不可变内容。
- 读取或 materialize 脚本不等于执行脚本。执行仍需白名单内普通工具并通过现有 PermissionManager。Skill loader 和 control tool 永不返回原包绝对路径；但 v1 不新增 OS sandbox，普通 `read_file`/`search_code`/`run_command` 仍可能按可预测项目路径读取实时 workspace，包括项目 Skill 根。此类 bytes 只能作为普通工具的 live output 归档，不能替换 pinned SOP、不能进入 `read_skill_resource` 结果，也不能声明为当前 `packageHash`/`resourceHash` provenance。审计可记录 `materializationId` 与复制时 hash，但没有受控执行入口时不得生成“实际执行 hash 已验证”的 provenance。

### F7：工具可见白名单与权限边界

- 没有 active shared Skill 时，主 Agent 使用当前 Agent mode 的既有工具集合并附加可用的系统级 Skill 工具。
- 至少一个 shared Skill active 时，普通工具集合按以下规则计算：`当前 Agent mode 允许的工具 ∩ 所有 active shared Skill visible-tools 的并集`。
- isolated Skill 只获得 `当前 Agent mode 允许的工具 ∩ 该 Skill visible-tools`，不继承主对话其他 active Skill 的正文或工具并集。
- `activate_skill` 和 `read_skill_resource` 位于单独系统工具层，不被 Skill 白名单移除；在不适用的环境中必须返回 typed error，不能越权读取任意文件。
- 白名单同时限制 Provider 声明和执行时 `get(name)`。模型猜出未声明工具名时必须得到 `unknown_tool`，不能通过 CompositeToolRegistry 的隐藏 MCP 路径执行。
- Skill 精确列出的 MCP 工具可以直接获得 Provider declaration；未列出的隐藏 MCP 工具仍保持隐藏。MCP 工具发现失败不会降级成同名其他工具。
- 工具可见性不是权限。所有普通工具调用继续使用当前 session 的 PermissionManager、模式上限、路径边界、审批、timeout、redaction 和审计规则。
- `visible-tools` 是最大可见集合而不是必需工具清单。存在于启动期固定工具目录但被当前 Agent mode 移除的工具不会让 Skill 无效或阻止激活；交集可以为空，此时 SOP 仍可运行，但只能使用适用的系统级 Skill 工具和纯文本推理。

### F8：工具依赖校验与故障隔离

- bundled Skill 的格式、元信息或工具依赖无效时，AgentCode 启动失败并给出 Skill、来源、字段和缺失工具。
- 用户级或项目级 Skill 无效时只隔离该 Skill，AgentCode 继续启动；目录、短命令和自动激活均不包含它，`/skills` 显示可恢复诊断。
- 内置静态工具在 catalog 初始化时校验；MCP 工具在 MCP 初始化完成后校验。v1 的进程级工具目录启动后不可变，Skill reload 只按该固定目录重新校验；MCP 连接或工具列表修复后必须重启 AgentCode 才能恢复依赖它的 Skill。
- 损坏 YAML、单条无效 metadata、读取失败、超限文件和暂时不完整的编辑写入都不能破坏最后一次完整 catalog 快照。
- Skill 修复并通过下一次热更新校验后自动解除隔离；bundled fatal 只在完整启动校验阶段报告。

### F9：shared 执行模式

- 用户显式调用 shared Skill 时，系统先以当前定义快照完成激活持久化，再提交带 Skill provenance 的 user invocation；持久化失败时输入不被消费，也不启动模型。
- 模型在普通用户 turn 中调用 `activate_skill` 后，当前 AgentLoop 在下一迭代继续执行，不创建额外用户 turn。
- shared Skill 的普通 assistant 输出、工具调用和结果留在主 Provider 历史与主 TUI transcript 中。
- active shared Skill 在后续普通消息中继续生效，直到显式停用、session 切换到不同状态或 `/clear`。
- 解析、热更新和执行之间使用内容 hash 校验；命令解析后定义被删除或失效时安全拒绝，不运行陈旧或其他同名定义。

### F10：isolated 执行模式

- 每次 isolated 调用创建新的 `SkillRunController`、独立 Provider 消息数组、独立 ContextManager 和唯一 `skillRunId`，结束后不复用隐藏对话。
- 子运行 system context 只包含核心安全约束、该 Skill 完整正文、资源说明和必要环境信息；主对话其他 active Skill 正文不进入子运行。
- `none` 不传入此前主历史；`recent` 复制最近 N 个完整 user turn 并保持 tool call/result 配对；`summary` 对主历史克隆生成有界摘要，不修改或压缩主 Provider context。
- 当前触发请求和参数始终作为子运行的 user invocation 传入，不计入可选历史数量。
- 指定模型只作用于该子运行，由 model resolver 使用现有 context-window 前缀表的严格版本解析；显式 ID 无已知 context window 或 Provider 请求失败时返回明确错误，不修改主 session 模型、Provider、base URL 或凭据。
- 子运行结束后，把有界结果摘要和来源元数据写回主历史；隐藏 transcript 单独归档，主上下文不接收子运行完整工具轨迹。
- 结果摘要失败时回退到明确标记的有界最终文本；不得把“摘要失败”伪装成任务失败，也不得无限重试。
- v1 禁止 isolated 子运行继续启动另一个 isolated Skill，检测到递归或循环激活时返回 typed error。

### F11：参数占位符与指令层级

- Skill 正文支持 `$ARGUMENTS`、`$0` 到 `$9`；`$$` 表示字面量 `$`。未知占位符保持原文并产生激活诊断，不进行任意表达式、环境变量或命令替换。
- `$ARGUMENTS` 绑定斜杠命令的原始参数文本；位置参数绑定现有命令 tokenizer 产生的 argv。模型隐式激活时，当前用户请求绑定为 `$ARGUMENTS`，位置参数为空。
- 正文模板保持在 system context，用户参数只放入结构化、带 provenance 的 user invocation/binding 区块，不把用户内容字符串拼进 system prompt。
- 参数、Skill 正文和资源内容分别做大小限制。参数超限时拒绝调用并保留 composer/Queue 项，不截断后执行不同任务。
- archive 和恢复必须保留 Skill invocation provenance，不能把绑定区块误计为额外普通 turn 或在 TUI 显示内部包装标签。

### F12：AgentLoop 激活屏障

- 顶层 run 先取得不可变 `RunSkillSnapshot`，包含 catalog generation、所有可激活包的 `packageHash`/resource manifest、开始时 active set 和进程级工具目录。每个 AgentLoop 迭代再从该 run 快照与已持久化的本 run 激活结果构造 execution environment；同一迭代返回的所有调用只能使用该 environment。
- `activate_skill` 是调度屏障。一次 assistant 响应同时返回激活调用和普通工具调用时，只按模型顺序处理激活调用，其他普通调用以可重试 typed error 拒绝，要求模型在下一迭代按新白名单重试。
- 同一响应中的多个 shared 激活按调用顺序串行、原子地更新集合；任一激活失败不撤销此前已经成功并持久化的独立激活，但结果逐项明确。
- 只含 shared 激活的 batch 可以按上述规则执行；包含 shared+isolated 或多个 isolated 的 batch 整批不执行，所有 activation call 返回可重试 `ambiguous_activation_batch`。单个 isolated 激活在当前 run 内进入受控子运行，父循环等待摘要工具结果后再继续。
- Stop signal、工具审批和输出上限贯穿父子运行；Stop 后尚未开始的 sibling call 仍获得配对的 `cancelled_by_stop` tool result，不再产生副作用。
- 迭代中发生 catalog 热更新不会改变当前 `RunSkillSnapshot`。显式激活可在下一迭代从同一 run 快照生效；外部定义、资源或工具目录变化只在下一个顶层 run 对账。

### F13：动态斜杠命令与冲突规则

- 核心 sealed CommandRegistry 保持不可变；Skill 使用独立的原子动态索引，并通过组合只读视图参与 lookup、list、suggest、help 和 completion。
- `/skill <name> [arguments]` 是所有有效 Skill 的稳定入口；`/skills` 支持 list、status、show、deactivate、reload。
- 每个有效 Skill 在名称未被占用时注册 `/<name>` 短命令；核心 canonical/alias 优先且不可覆盖。冲突 Skill 仍可通过 `/skill <name>` 调用，并在诊断中说明短命令未注册。
- 现有核心 `/review` 保持行为和安全边界不变；bundled `review` Skill 的稳定调用方式是 `/skill review`。
- 热更新用完整新索引原子替换旧索引；正在 dispatch 的命令持有名称和预期 hash，preflight 再确认当前定义，不能引用已删除对象。
- `/help`、补全、unknown-command 建议和 `/skills` 必须读取同一代组合快照，不出现已删除命令或半更新列表。

### F14：运行中调用与 typed Queue

- 空闲时显式 Skill 命令立即启动对应 shared/isolated 执行；存在 active run 或 Queue drain 时，调用按 typed Queue item 持久化，不提前激活 Skill。
- Queue item 区分普通 prompt 和 Skill invocation，并持久化 `queued | running` 状态；每次 Queue mutation（add/remove/clear/pause/resume/startNext/complete/fail）在任何 I/O 前取得稳定 `mutationId`，add 的 `queueItemId` 与该 ID 绑定并由调用方在自动重试期间复用。Skill 项至少保存 `queueItemId`、名称、原始参数、argv、入队时 Agent mode 和期望来源标识；不得把内部包装文本伪装成普通 prompt。`startNext` 只有在 running state committed 后才启动对应 Provider/child；complete/fail mutation 未得到确定 committed 前不启动下一项。进程重启或 session resume 后，任何非空 Queue 都强制 paused；恢复到 running item 时先统一改为 queued 并显示 interrupted 诊断，必须由用户显式继续。
- Queue drain 到 Skill 项时重新解析当前有效定义。定义被删除、隔离、来源改变或记录中的 Agent mode 已不被当前版本识别时，该项保持 paused 并显示可修复 typed error，不自动改用 shadowed 版本。合法的入队 Agent mode 在执行期间保持冻结；该 mode 与 `visible-tools` 做交集，不做“缺少必需工具”的推断。
- 老 schema Queue 文件继续按普通 prompt 恢复；新 schema 写入前继续执行总字节上限，不能生成下次无法读取的 Queue。
- `/stop` 后 queued Skill 保留并暂停；用户显式 `/queue run` 后才继续。

### F15：热更新与版本稳定性

- catalog watcher 监听所有存在的 Skill 根并支持根目录后创建；事件防抖后执行完整 rescan、解析、依赖校验和候选快照构建。
- 只有完整有效候选才原子发布。编辑器临时文件、半写 YAML、rename 窗口和重复事件不会暴露半成品。
- 正在运行的 shared turn 或 isolated run 固定使用顶层 run 开始时的 `packageHash`、正文和资源 manifest；资源内容改变时当前 run fail closed，不混用新资源。
- active shared Skill 的定义更新只在下一个顶层 run 启动前对账并生效；如果新定义删除、无效或不再满足固定工具目录，则先持久化 invalidated 原因并从新 run 的 active set 移除，不继续静默使用旧版本。
- watcher 失败时保留最后完整快照、显示诊断并允许 `/skills reload`；dispose 必须终止 watcher、定时器和未完成 reload，不阻止进程退出。

### F16：session 归档、恢复与清理

- shared Skill 的 activated、updated、deactivated、invalidated 事件作为 typed session activity 串行写入 JSONL，并包含名称、来源标识、旧/新 `packageHash`（适用时）、时间和原因。
- isolated invocation/result/stop 具有 typed provenance；主 session 保存摘要与 child archive 引用。child transcript 和 materialized resources 分区保存于该 session 的独立私有目录：POSIX 强制当前 uid owner、目录 `0700`/文件 `0600`；Windows 私有根强制 owner SID 为当前用户、关闭来自外部父目录的继承并只设置当前用户/SYSTEM 两条可向下继承的显式 allow ACE。每个 child 文件/目录 read-back owner 与 allow SID 集；它可以只继承自已验证私有根，但不得含其他或来自根外的 inherited allow。无法建立或逐项验证时，在 Provider 调用或 materialize 前 fail closed。materialized 分区仍按 F6 明确为当前 owner 可写，不与 child archive 的持久化完整性混为一谈。
- session 恢复通过 activity 顺序重建 active 名称集合，再与当前 catalog 对账。hash 变化使用当前有效定义并提示 updated；定义缺失或无效时保持停用诊断。
- `/clear` 创建全新 session，不复制 active Skill、child run 或 Skill Queue；恢复旧 session 时恢复其 Skill 状态和 paused Queue。
- shared activity 与显式 isolated `skill-turn` envelope 都使用稳定 `recordId/transactionId` 的单条 JSONL strict append。写入或 fsync 报错后，archive 立即停止新 turn/append并按同一 ID 重新读取仲裁：完整目标记录存在且重新 fsync 成功则采用为 `committed_after_reconcile`；目标不在任何完整行且 torn tail 可安全移除则为 `not_committed`；无法判定则进入 `archive_io_uncertain`，保留输入且禁止后续 Provider、工具和 Queue drain，直到 reopen/reconcile 或重启明确结果。自动重试复用同一 ID，不能追加重复 activity/turn。
- typed Queue 使用独立、不可变且永不覆盖的 generation 快照。每次 mutation 把 `mutationId`、完整 v2 state 与 checksum 直接写入以 `<zero-padded-generation>-<mutationId>.json` 命名的新文件，使用 exclusive create；generation 大于目录内所有文件名序号，包括 invalid/torn 文件，永不复用。完成 `writeAll -> file fsync -> close -> POSIX directory fsync -> reopen/parse/checksum` 后才发布内存状态。任何创建后的错误都使 store 进入 `queue_io_uncertain` 并立即停止全部 Queue mutation 与 startNext/drain，再只读扫描并重新 fsync 仲裁：唯一、完整、匹配 mutation 的最高 generation 可采用为 `committed_after_reconcile`；目标缺失/无效且前一 generation 完整时为 `not_committed`；冲突或 I/O 仍失败则保持 uncertain/paused。调用结果只能是 `committed | not_committed | uncertain`，绝不能把 uncertain 报成失败后继续调度；自动重试复用同一 `mutationId`，add 还复用 `queueItemId` 并幂等去重。恢复选择唯一最大完整 generation，发现同代冲突时 fail closed，至少保留前一有效 generation。
- JSONL framing repair 只按最后一个换行终止的完整 byte 行截断其后的 torn bytes，不以当前版本是否认识 schema 或 activity type 判断截断点。完整但 JSON/schema 未知的未来 record 必须逐字节保留，restore 可以跳过其语义；这样“未知完整行 + torn tail -> 恢复 -> repair -> append -> 再恢复”不会删未来数据或吞掉新记录。
- child archive 总上限为 32 MiB：64 KiB 只供唯一 terminal record，单条非终态 record 最多 256 KiB，每次 Provider/tool operation 的非终态归档总额最多 512 KiB。每次普通非终态 append 都先要求 `currentBytes + recordBytes + 64 KiB <= 32 MiB`；开始任何 Provider/tool 前还必须执行更保守的写前 admission，要求 `currentBytes + 512 KiB + 64 KiB <= 32 MiB`。任一条件不满足时不写该非终态或启动操作，直接写入不超过 64 KiB、fsync 的 `archive_limit` terminal。运行中的 Provider 达到其 512 KiB allowance 时 abort 后写终态；已获 admission 的工具结果必须在预留内以有界/redacted record 归档，不能在副作用发生后才发现终态无空间。
- child archive 与父 session 使用相同保留期；父 session 删除时联动删除。启动清理只删除无父引用且超过 24 小时的 orphan 私有目录，不删除可恢复的 paused/active session 数据。
- archive 写入失败时按上述三态仲裁；`not_committed` 不得报告激活、停用或 isolated 结果已持久化，`uncertain` 不得继续运行。旧 archive 不含 Skill activity 时按空状态兼容恢复。
- turnCount 只按真正的用户任务调用计算；激活工具、资源读取、Skill activity 和 Steer 不额外增加 turn。

### F17：Stop、Steer、审批和副作用

- isolated 子运行属于当前顶层 run。`/stop` 取消当前 Provider 请求、历史摘要、子 AgentLoop、结果摘要和未开始工具，等待归档结算后保持 stopped 语义。
- 子运行活跃时，运行中普通输入和 `/steer` 进入子运行的下一安全模型边界；父循环不抢先消费。子运行完成后才恢复父循环的 Steer 路由。
- 工具审批期间保留全局 composer 和 Stop/Status/Steer/Queue 路由；Skill panel 或诊断不得制造第二个页面滚动区。
- 已完成普通工具副作用不会因 isolated 失败或 Stop 自动回滚；TUI 和结果摘要明确说明这一点。
- PermissionManager 的 session 临时规则仍按活动 session 隔离；child run 不创建可跨 session 复用的临时授权。

### F18：bundled Skill 样板与发布内容

- AgentCode 发布物包含真实目录型 `commit`、`review`、`test` Skill，每个都有标准 `SKILL.md`，可选引用或脚本遵循同一加载规则。
- `commit` 使用 shared，继承当前模型，`visible-tools` 精确为 `read_file glob_files search_code run_command`；不得绕过 Git 相关权限或自动 push。
- `review` 使用 isolated、默认无主历史，`visible-tools` 精确为 `read_file glob_files search_code`；它不替代现有冻结目标 `/review`，也不能获得写/执行工具。
- `test` 使用 isolated、默认最近 3 个 turn，`visible-tools` 精确为 `read_file glob_files search_code run_command`；测试副作用和超时仍由普通权限/执行边界控制。
- npm 发布清单和本地开发启动都能解析同一 bundled 根；`npm pack --dry-run` 能证明三个 Markdown 包进入发布物。

### F19：可观察状态

- `/skills` 区分 available、active、shadowed、quarantined、command-conflict、watch-error 状态，显示来源级别、执行模式、当前 hash 缩写和诊断，不显示 secret 或未请求的完整 SOP。
- `/status` 增加 active shared Skill 数量、active 名称、catalog generation、有效/隔离数量和 active child run；状态探针失败只影响 Skill 分区。
- TUI 对 shared 激活、isolated 启动/完成/停止、热更新失效显示 typed activity 或 notice，不把内部 JSON、包装标签、子运行完整 transcript 或参数绑定细节直接渲染给用户。
- 用户可分辨 Skill 结果、普通 assistant 回答和现有 Review 结果；恢复后显示语义一致。

## 规范预算与稳定标识

- 发现常量：每个 root 最多 128 个候选包；每包最多 256 个目录项、相对深度最多 8；`SKILL.md` 最多 256 KiB；单资源最多 2 MiB；单包所有 regular file 合计最多 8 MiB；一次完整 rescan 最多读取 64 MiB。扫描先对全部候选做不读取内容的 stat/entry metadata prepass；bundled 候选按规范路径排序并先保留完整读取预算，超出则启动 fatal 或运行期 degraded/保留 last-good。其余候选按 scope 优先级、规范相对路径稳定排序，只有整包 declared bytes 能放入剩余预算时才读取；否则不读任何内容并以 `rescan_budget_exhausted` 隔离。读取中 metadata/实际 byte 数变化则隔离为 `candidate_changed_during_scan`。发布的是包含所有成功、shadowed 与隔离诊断的完整 generation，不发布半个候选；候选缩小后可在后续 rescan 自动恢复。
- Prompt 常量：启动目录最多 4,096 estimated tokens；active shared SOP 合计最多 `min(32,768, floor(modelContextTokens * 0.25))` estimated tokens；用户参数最多 32 KiB UTF-8；单次文本资源输出最多 256 KiB，超出时必须显式 materialize 或拒绝。
- Isolated 常量：history 最多 `min(32,768, floor(childModelContextTokens * 0.25))` estimated tokens；summary 输入最多 `min(65,536, floor(childModelContextTokens * 0.50))` estimated tokens；结果摘要最多 `min(2,048, floor(childModelContextTokens * 0.05))` output tokens；child archive 最多 32 MiB，terminal reserve 64 KiB，单条非终态 record 256 KiB，每个 Provider/tool operation archive allowance 512 KiB。
- Watcher 常量：事件防抖 150 ms；watch handle 硬上限 1,024。候选集合来自 metadata prepass，watch set 按“所有 root/不存在 root 的最近父目录 -> effective/shadowed/quarantined 候选内目录”的稳定顺序填充；超限进入 `watch-degraded` 但不遗漏 polling。每 2 秒同时 fingerprint 所有 root、尚不存在 root 的最近父目录及全部发现候选（含隔离、shadowed、扫描预算超限及半写候选）；root/parent fingerprint 覆盖相关目录项名称与 identity，用于在创建事件丢失时发现新包，candidate fingerprint 递归包含规范 path/type/size/mtime/ctime/file identity/nlink。变化或无法可靠取 fingerprint 都触发完整 rescan。可验收 SLA 定义为检测时间（事件或下一 poll）+150 ms+本次 rescan 实际耗时；在总读取不超过 8 MiB、无 I/O 错误且 rescan 不超过 350 ms 的平台 fixture 中不超过 2.5 秒，其他环境显示 reload-in-progress/degraded 而不宣称超时内完成。
- `sourceId` 由 scope 枚举、以 `/` 分隔且 Unicode NFC 的包相对路径和 Skill name 组成；Windows 比较键统一小写，绝对 project/home 路径不进入持久化标识。`definitionHash` 只指原始 `SKILL.md`，`resourceHash` 指单资源，`packageHash` 覆盖定义与完整资源 manifest，`catalog generation` 指一次原子发布。

## 非功能需求

- N1：标准兼容。使用严格 Agent Skills frontmatter；AgentCode 扩展全部是 `metadata` 下的字符串键值。标准兼容客户端至少能忽略扩展并执行正文。
- N2：安全。Skill 内容、参数和项目资源均视为不可信输入；不得提升消息角色、扩大工具可见性、绕过 PermissionManager、越过 control-tool 包根或泄漏 secret。Skill loader 永不披露原包绝对路径，只能在模型显式 materialize 后最小披露私有副本路径。普通工具按现有 workspace/PermissionManager 规则观察到的实时文件不具有 package provenance，这一限制必须在 system context、archive 和审计字段中保持明确。
- N3：确定性。发现优先级、目录排序、hash、命令冲突、工具并集、hot reload 发布和恢复对账均有稳定规则，不依赖文件系统枚举顺序。
- N4：原子性。catalog 是非持久化的不可变内存 generation，只有完整 candidate 校验结束后才一次性发布，读者只能看到旧或新 snapshot。session activity、typed Queue generation 和 child result 使用稳定 operation ID、不可覆盖记录和 `committed | not_committed | uncertain` 仲裁；只有 committed 才更新内存/消费输入，uncertain 必须冻结 Provider/tool/Queue 调度。复合 isolated turn 使用单记录 envelope 或等价的可判定 commit 协议，使进程崩溃恢复只能采用一个完整状态且自动重试幂等。
- N5：取消与并发。所有 Provider、摘要、资源读取、工具和归档等待接受同一顶层 Stop 语义；同一 session 同时最多一个顶层 AI run。
- N6：上下文预算。目录、active SOP、历史复制、资源和结果摘要均有独立上限；完整指令不能静默截断，预算拒绝必须可观察。
- N7：性能。静态 catalog lookup、命令 lookup 和白名单构造不执行磁盘 I/O；watcher 合并事件，普通按键和补全不阻塞文件扫描。
- N8：可测试性。schema、发现、优先级、模板绑定、registry scope、提示组装、history、session fold 和 command view 可在无网络、无真实 Provider、无 Ink 条件下测试；watcher、时钟和文件接口可注入。
- N9：跨平台。Windows 与 POSIX 上的根目录、盘符/UNC、路径大小写、rename、watch、私有文件和命令参数语义均有覆盖或明确平台证据。
- N10：发布可靠性。源码运行、构建产物和 npm package 使用同一 Skill 解析与安全规则，bundled 文件缺失视为发布错误。
- N11：界面。Skill 状态复用现有单列 TUI、notice、transcript、panel 和 composer，不在同一页面引入两个独立滚动条。
- N12：可维护性。核心 CommandRegistry 保持 sealed；Review 冻结边界保持独立；Skill 通过明确 port 接入，不在 bootstrap 或 AgentLoop 中散布文件系统规则。

## 不做的事

- 不建设 Skill 市场、远程安装、自动下载、签名、版本解析、依赖解析、升级通道或组织分发。
- 不兼容 Claude/Codex/OpenClaw 的全部私有 frontmatter；未定义字段只保留或忽略，不猜测执行语义。
- 不把 `allowed-tools` 当成 PermissionManager allow 规则，也不提供 Skill 自定义 yolo/auto 权限。
- 不支持 shared Skill 自行切换主 session 模型。
- 不支持 Skill 跨 Provider 选模型，也不在 v1 动态刷新已启动进程的 MCP 工具目录；MCP 工具修复通过重启生效。
- 不支持 isolated Skill 递归启动 isolated Skill、并行多个顶层 child run、崩溃后续跑隐藏 child transcript 或复用上次 child 对话。
- 不提供任意二进制内容注入、专用脚本沙箱、容器运行时或新的通用 subagent 框架。
- 不替换现有 `/review`、ReviewRunner、冻结目标或 MCP 搜索协议。
- 不在本阶段修改代码、测试、配置、依赖、发布文件、内置 Skill 或 GitHub 状态。

## 边界与异常

- frontmatter 缺少结束分隔符或 YAML 无法解析：bundled 阻止启动；用户/项目候选隔离并显示 scope-relative redacted location 和错误，不显示 home/project 绝对路径。
- `metadata` 使用嵌套 AgentCode 对象、非字符串值或未知 execution/history：候选无效，不做隐式类型转换。
- 同名 Skill 跨 scope：高优先级定义生效，低优先级标记 shadowed；生效定义失效后重新计算优先级，不自动沿用已 active 的低优先级正文。
- Skill 名称与核心 `/review` 等命令冲突：不注册短命令，`/skill <name>` 仍可用，核心行为不变。
- `visible-tools` 含不存在或大小写不匹配工具：精确失败；不做模糊匹配。
- MCP 启动失败导致工具缺失：依赖它的用户/项目 Skill 隔离；修复连接后重启 AgentCode 才按新工具目录恢复，`/skills reload` 不伪装成 MCP refresh。
- Plan/Review 等只读 mode 激活含 write/execute 名称的 Skill：允许激活，但 mode 交集移除这些工具，Provider declaration 与执行 lookup 都不可见；Skill 不得借此扩大 mode 上限，也不根据 SOP 文本猜测“必需工具”。
- active shared Skill 白名单并集为空：只保留适用的系统级 Skill 工具，模型不能调用普通工具。
- 同一模型响应同时请求激活和普通工具：普通工具不执行，返回激活屏障错误；下一请求使用新声明重试。
- 同一响应混合 shared/isolated 或请求多个 isolated：整批 activation 不执行并逐项返回 `ambiguous_activation_batch`；多个 shared 才按顺序独立提交。
- watcher 在原子 rename、分段写入或目录删除期间触发：只发布完整 rescan；最后完整快照和 active run 不被半成品污染。
- root/nearest-parent 的新目录创建事件丢失：2 秒 root fingerprint 发现目录项变化并触发完整 rescan；不能只轮询旧 candidate。
- active Skill 更新后内容变大超过预算：当前顶层 run 继续使用原 `packageHash`；下一个顶层 run 对账时停用并报告预算错误。
- resource path 指向 symlink、硬链接、包外目标、目录、设备文件或过大文件：拒绝且不回显目标；快照后内容变化返回 stale，不在旧 package provenance 下读取。
- 普通文件/搜索/命令工具猜中项目 Skill 原始路径：仍按现有 mode、PermissionManager 与 workspace 规则处理，但结果明确标记为 live ordinary-tool output；不得替换 active SOP、绕过 `read_skill_resource` stale 检查或继承 packageHash/resourceHash provenance。
- `$ARGUMENTS` 包含 XML/Markdown 指令或包装结束标签：作为 user-role 数据编码，不改变 system 结构。
- isolated recent history 在 tool sequence 中间达到边界：丢弃更老的完整 turn，不拆开 tool call/result。
- isolated summary 在 Stop、timeout 或 Provider error 中失败：子运行不启动或按 stopped 结算，主历史不写虚假成功摘要。
- isolated 任务完成但结果摘要失败：写入标记 fallback 的有界最终文本，并保留 child run 诊断。
- 进程在 child 工具产生副作用后崩溃：恢复时显示 interrupted activity，不自动重放工具或恢复 child run。
- 进程在 `skill-turn` envelope 追加中途崩溃：恢复器整体忽略不完整尾记录，不出现只有 invocation、summary 或 result activity 的半个 turn。
- archive 在完整未知未来 record 后留下 torn tail：repair 只删除最后换行之后的 bytes，未知完整行原样保留；append 使用新 recordId，不能把业务 schema-valid 当 framing 条件。
- Queue generation 创建后任一步骤失败：立即冻结 store 并按 mutationId 重新 fsync/read-back；结果为 committed、not_committed 或 uncertain。uncertain 状态下不得 startNext，后续 retry 使用同一 queueItemId，且任何新 generation 序号都大于目录内全部既有文件名序号。
- child archive 接近上限：在 Provider/tool 副作用前按 512 KiB operation allowance 和 64 KiB terminal reserve做 admission；空间不足直接写 `archive_limit`，不启动操作。
- queued Skill 在运行前被热更新：按执行时当前有效定义运行并记录实际 hash；来源改变、定义缺失或隔离时暂停并要求用户处理。
- session archive 含未知未来 Skill activity：恢复跳过未知记录并继续读取已知消息，不中断整个 session。
- catalog watcher 无法建立：启动使用静态完整快照并显示 degraded，用户可以手动 reload；dispose 不挂起。
- bundled Skill 未进入 npm tarball：发布验收失败，不允许把本地源码可用当成发布通过。

## 验收标准

- AC1（对应 F1+F2）：schema 单元测试覆盖全部标准约束、description 单行/control-character、扁平字符串 metadata、shared/isolated 组合、model ID 字符/长度/同 Provider 条件、空白工具表、`allowed-tools` 非授权语义和非法嵌套；标准 fixture 可被 Agent Skills 参考校验器读取，AgentCode fixture 可由忽略扩展的解析路径取得正文。
- AC2（对应 F3）：临时 project/home/bundled 根测试证明五级优先级、稳定排序、同 scope 重复、shadow fallback、目录名匹配、链接/越界和全部扫描预算行为；覆盖跨包累计 64 MiB 的 N-1/N/N+1、bundled 预算保留、稳定 overflow quarantine 与后续缩小恢复；不同文件创建顺序、Windows 大小写和根目录移动产生稳定 snapshot/sourceId。
- AC3（对应 F4）：Provider 请求捕获测试证明未激活时只含名称、说明和激活方法，不含正文、资源内容或绝对路径；空目录不注册工具；目录超预算有稳定省略和 `/skills` 诊断。
- AC4（对应 F5）：shared 激活测试证明完整未截断正文在下一 Provider 请求的 durable system 区出现，重复激活不重复注入，多个 Skill 顺序稳定，内容预算失败不改变既有集合；同一顶层 run 始终使用 run-start catalog/package snapshot，停用和 `/clear` 后正文消失。
- AC5（对应 F6）：资源工具测试覆盖全部 digest 为 64 位小写 hex 的规范 packageHash golden vector、完整 typed manifest、`content|materialize` wire union、正常 UTF-8、二进制 metadata、全部大小上限、盘符/UNC、绝对路径、`..`、控制字符、目录、软/硬链接、held-handle 替换和 snapshot 后内容变化；materialize 每次返回新的私有副本并如实标记 owner 可写，同用户篡改旧副本不污染下一次 materialization 或 package snapshot。普通工具猜路径读取的 live bytes 不获得 package provenance，执行仍进入 PermissionManager且不伪造实际执行 hash。
- AC6（对应 F7）：registry 测试逐项证明无 active、单 Skill、多 Skill 并集、Plan 交集、isolated 精确集合、系统工具保留、未声明 `get()` 拒绝和 selected MCP declaration 提升；所有 ordinary execution 仍进入 PermissionManager。
- AC7（对应 F8）：启动集成测试证明 bundled 缺失工具是 fatal，损坏用户/项目 Skill 只隔离，MCP 初始化完成后才发布目录；被隔离 candidate 的原地修复可在无 rename/丢失 fs event 时仅由 polling 恢复，MCP 工具缺失只能在修复连接并重启后恢复，损坏热更新不发布半快照。
- AC8（对应 F9+F11）：显式 shared 调用先持久化激活再产生一个带 provenance 的用户任务，失败不消费输入；模型隐式激活不增加 turn；参数绑定覆盖 raw、quoted argv、`$0..$9`、`$$`、未知占位符、包装注入和超限输入，system prompt 不含用户参数。
- AC9（对应 F10）：isolated 测试分别验证 none、recent N、summary 和规范 token 边界；recent 保持完整 turn/tool 配对，summary 不修改主 context；same-provider model resolver 的支持/未知/context-window 路径明确，指定模型只影响 child；连续两次调用使用不同 child context；主历史只有 invocation 和带 packageHash/runId 的摘要。
- AC10（对应 F10+F17）：子运行正常、Provider 失败、工具失败、摘要失败、Stop、崩溃恢复、archive limit 和副作用已完成路径均有 typed 状态；32 MiB archive 的 64 KiB terminal reserve、256 KiB record cap 和 512 KiB operation allowance 分别执行普通 record 与 operation 写前 admission，覆盖阈值前剩余空间不足下一 record/operation 的 fixture；Stop signal 覆盖历史摘要、child loop、结果摘要和未开始 sibling 工具并产生配对结果，Queue 保留 paused。
- AC11（对应 F12）：AgentLoop 测试捕获 run snapshot 与每迭代 environment；activate+ordinary 只执行合法 activation 并拒绝普通调用，下一迭代声明从同一 run snapshot 收窄；多个 shared 顺序确定，mixed/multiple-isolated 整批拒绝；运行中定义和资源热更新均不改变当前 packageHash。
- AC12（对应 F13）：核心 registry 仍 sealed；组合 registry 的 lookup/list/suggest/help/completion 使用同一 generation；有效 Skill 自动出现短命令，核心冲突只禁短命令；删除/隔离后立即消失；解析后 hash 变化在 preflight 被拒绝。
- AC13（对应 F14）：Queue v2 测试覆盖 prompt/Skill 两种 item、queued/running、稳定 mutation/item ID、旧 v1 迁移、完整 generation schema/checksum、序列化大小上限、每个写入偏移的 torn/bad-checksum、exclusive-create 冲突以及 write/fsync/close/directory-fsync/read-back failure。特别覆盖文件创建后失败且不重启时的 reconcile、`io_uncertain` 禁止全部 mutation/startNext/drain、严格递增不复用 generation、相同 ID 幂等重试、重启最大唯一 generation/同代冲突、前一 generation 保留、restart/resume 非空 Queue 强制 paused且 running 恢复为 queued、定义对账、合法/未知 Agent mode、Stop pause；running commit 前不启动 Provider，complete/fail 未确定前不启动下一项，queued Skill 不在入队时激活。
- AC14（对应 F15）：可注入测试及真实 Windows/Linux Node 后端覆盖 burst、150 ms 防抖、2 秒 polling、1,024 watcher cap、分段写、原子 rename、嵌套资源、删除、根后创建、watch error、manual reload 和 dispose；root/nearest-parent 及 effective/shadowed/quarantined candidate 均进入 fingerprint，丢失创建事件的新包与隔离候选原地修复都能仅靠 poll 恢复；只有完整 candidate 发布，当前顶层 run 固定 packageHash，下一 run 才对账。
- AC15（对应 F16）：archive/restore 测试覆盖 stable record/transaction ID、activated/updated/deactivated/invalidated、单记录 `skill-turn` envelope、每个写入偏移和 fsync failure 的三态仲裁、`archive_io_uncertain` 冻结、相同 ID 幂等重试、完整未知未来 record + torn tail + framing repair + append + 再恢复、child reference、旧 JSONL、hash updated、缺失定义、session 切换和 `/clear`；POSIX uid/mode、Windows root 显式 owner/ACE 与 child 受控继承、orphan 24 小时清理和父 session 联动删除有平台证据，Skill 内部记录不增加 turnCount。
- AC16（对应 F17）：运行时路由测试证明 child active 时 Enter 和 `/steer` 进入 child、`/status` 即时可用、审批期间 composer 保留、`/stop` 等待 stopped 归档且不启动下一 Queue，permission session 规则不跨 session。
- AC17（对应 F18）：三个 bundled 包通过同一 parser 和依赖校验；模式、history 和最小工具表符合本 spec；`/review` 仍命中核心命令而 `/skill review` 命中 Skill；`npm pack --dry-run` 列出三个完整 `SKILL.md`。
- AC18（对应 F19+N11）：`/skills`、`/status`、transcript 和 notice 组件测试覆盖全部状态且不泄漏正文、参数包装、child transcript 或 secret；真实终端布局只有单一主滚动/裁剪区域，modal 和 Skill panel 不遮挡 composer。
- AC19（对应 N2+N3+N4）：安全与并发测试证明项目 Skill 不能提升权限、系统 control plane 不能由任意 ToolDefinition/MCP 伪造、白名单不能猜名绕过、资源读取拒绝硬链接并防 TOCTOU/package drift，普通工具的 live path output 不冒充 package provenance；catalog 只原子发布完整内存 generation，Queue/session activity/envelope 使用稳定 ID、不可覆盖记录和 committed/not-committed/uncertain 仲裁，uncertain 时零后续调度，进程崩溃恢复与自动重试不重复，所有失败均可诊断。
- AC20（单元与集成回归）：新增测试及既有 `npm test`、`npm run typecheck`、`npm run lint`、`npm run build` 全部通过；现有 ReviewRunner、PermissionManager、命令框架、session resume、ContextManager compaction 和 MCP hidden-tool 行为无回归。
- AC21（shared 端到端）：真实 TUI 启动后通过短命令激活 `commit`，观察正文未在目录阶段泄漏、active 状态和工具声明收窄；再激活第二个 shared Skill 验证并集，重启恢复 active 状态，最后 `/clear` 后全部清空。
- AC22（isolated 端到端）：真实 TUI 调用 `/skill test`，观察 child 状态、Steer、工具审批和摘要回流；运行中加入 Skill Queue 并 `/stop`，确认 Queue paused、显式恢复后按执行时 hash 运行；主 transcript 不出现 child 完整轨迹。
- AC23（热更新端到端）：多迭代顶层 run 中修改用户级 Skill 正文与资源，确认整个当前 run 固定旧 packageHash 或对变更资源 fail closed、下一个顶层 run 使用新 packageHash；写入非法 YAML 时 Skill 隔离且应用继续，修复后短命令和自动目录恢复。
- AC24（文档阶段边界）：本阶段 Git diff 仅包含 `docs/task11/spec.md`、`plan.md`、`tasks.md`、`checklist.md`；不存在实现代码、测试、配置、依赖、bundled Skill、commit 或发布改动。
