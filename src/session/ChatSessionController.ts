import { join } from 'node:path';
import { runAgentLoop } from '../agent/AgentLoop.js';
import type {
  AgentLoopConfig,
  AgentLoopDeps,
  AgentLoopEvent,
  AgentLoopInput,
  AgentLoopMode,
  PlanStep,
  SkillRunCommittedActivity,
  SteerGuidance,
} from '../agent/types.js';
import { DEFAULT_AGENT_LOOP_CONFIG } from '../agent/types.js';
import type { PermissionManager } from '../app/permissions/PermissionManager.js';
import type { AgentMode } from '../app/runtime/types.js';
import type {
  SkillRunControllerPort,
  SkillRunControllerResult,
  SkillRunResourceResult,
} from '../app/skills/SkillRunController.js';
import type { SkillSessionRuntimePort } from '../app/skills/SkillSessionRuntime.js';
import type { SkillCatalogSnapshot, SkillDefinition, SkillInvocation } from '../app/skills/types.js';
import type { AgentConfig } from '../config/schema.js';
import { ContextManager } from '../context/ContextManager.js';
import { lookupContextWindow } from '../context/contextWindow.js';
import type { AutoNoteWriterPort } from '../notes/AutoNoteWriter.js';
import type {
  ChatModelProvider,
  ChatMessage as ProviderChatMessage,
  ProviderTextMessage,
  ProviderTextProvenance,
} from '../providers/types.js';
import { type PublicError, toPublicError } from '../shared/errors.js';
import { type IdGenerator, createId } from '../shared/ids.js';
import { getGitContext } from '../system-prompt/getGitContext.js';
import { buildSystemPrompt } from '../system-prompt/index.js';
import type { EnvContext, SystemPromptBuilder, SystemPromptModule } from '../system-prompt/types.js';
import { createPermissionChecker } from '../tools/permissions/checker.js';
import { loadPermissionRules } from '../tools/permissions/config.js';
import type { AskPermissionFn, PermissionChecker, PermissionMode } from '../tools/permissions/types.js';
import { summarizeToolResult } from '../tools/summarize.js';
import type { ToolExecutionContext, ToolRegistry } from '../tools/types.js';
import type {
  ArchiveCommitResult,
  ArchiveCommitStatus,
  SessionArchiveActivity,
  SessionArchivePort,
  SkillTurnEnvelopeInput,
} from './SessionArchive.js';
import { ArchiveIoUncertainError } from './SessionArchive.js';
import { cloneProviderMessage } from './archiveSchema.js';
import type {
  ChatMessage,
  ChatSessionActivity,
  ChatSessionDraft,
  ChatSessionEvent,
  ChatSessionState,
  MessagePart,
  MessageRole,
} from './types.js';

export interface ChatSessionControllerOptions {
  provider: ChatModelProvider;
  config: AgentConfig;
  createId?: IdGenerator;
  now?: () => number;
  toolRegistry?: ToolRegistry;
  cwd?: string;
  toolTimeoutMs?: number;
  maxToolOutputBytes?: number;
  toolSecrets?: readonly string[];
  agentLoopConfig?: Partial<AgentLoopConfig>;
  /** 依赖注入：系统提示构建器，便于测试 mock */
  buildSystemPrompt?: SystemPromptBuilder;
  /** 自定义系统提示模块注册表（含动态加载内容） */
  systemPromptRegistry?: SystemPromptModule[];
  /** 权限模式覆盖（默认从 config 读取，fallback 'normal'） */
  permissionMode?: PermissionMode;
  /** 与权限模式独立的持久 Agent 模式。 */
  agentMode?: AgentMode;
  /** 热更新权限管理器；存在时每次工具 preflight 都读取最新 generation。 */
  permissionManager?: PermissionManager;
  /** 权限弹窗回调（TUI 层注入） */
  askPermission?: AskPermissionFn;
  /** 用户 home 目录（用于加载全局权限配置） */
  homeDir?: string;
  /** 依赖注入：ContextManager 实例（用于测试） */
  contextManager?: ContextManager;
  /** 恢复后的 Provider 历史上下文 */
  initialProviderContext?: readonly ProviderChatMessage[];
  /** 恢复后的 TUI 历史消息 */
  initialMessages?: readonly ChatMessage[];
  /** Restored typed activities that are intentionally outside provider/TUI message turns. */
  initialActivities?: readonly SessionArchiveActivity[];
  /** 会话归档端口（可注入，便于测试） */
  sessionArchive?: SessionArchivePort;
  /** 自动笔记端口（可注入，便于测试） */
  autoNoteWriter?: AutoNoteWriterPort;
  /** Stop 时使当前 run 的待决工具审批过期。 */
  expireApprovals?: (runId: string) => void | Promise<void>;
  /** Session-scoped shared Skill state and pinned run environment. */
  skillSessionRuntime?: SkillSessionRuntimePort;
  /** Isolated child runner used by explicit Skill invocations. */
  skillRunController?: SkillRunControllerPort;
  /** Pinned resource service used by explicit isolated child runs. */
  readSkillResource?: (
    definition: SkillDefinition,
    input: {
      readonly path: string;
      readonly mode: 'content' | 'materialize';
      readonly assertCanExecute?: () => void;
    },
  ) => Promise<SkillRunResourceResult>;
}

export interface SubmitUserTextOptions {
  signal?: AbortSignal;
  uiText?: string;
  provenance?: ProviderTextProvenance;
  skillCatalog?: SkillCatalogSnapshot;
  resumeSkillRun?: boolean;
}

export type SkillInvocationSubmissionResult =
  | { readonly status: 'committed'; readonly result: SkillRunControllerResult }
  | { readonly status: 'not_committed' | 'uncertain'; readonly result: SkillRunControllerResult }
  | { readonly status: 'rejected'; readonly message: string };

interface PendingSkillTurn {
  readonly invocation: SkillInvocation;
  readonly definitionSourceId: string;
  readonly definitionPackageHash: string;
  readonly envelope: SkillTurnEnvelopeInput;
  readonly userMessage: ChatMessage;
  readonly assistantMessage: ChatMessage;
  readonly providerMessages: readonly ProviderChatMessage[];
  readonly result: SkillRunControllerResult;
}

export type SessionControlAcceptance =
  | { accepted: true }
  | { accepted: false; reason: 'no_active_run' | 'run_ended' | 'persistence_failed' | 'empty' };

export type RecordedSteerAcceptance =
  | { accepted: true; guidance: SteerGuidance }
  | { accepted: false; reason: 'persistence_failed' | 'empty' };

const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
const SKILL_SIDE_EFFECTS_NOTICE = 'Completed tool side effects are not rolled back.';

export class ChatSessionController {
  private readonly provider: ChatModelProvider;
  private readonly config: AgentConfig;
  private readonly createIdFn: IdGenerator;
  private readonly now: () => number;
  private readonly toolRegistry: ToolRegistry | undefined;
  private readonly cwd: string;
  private readonly toolTimeoutMs: number;
  private readonly maxToolOutputBytes: number;
  private readonly toolSecrets: readonly string[];
  private readonly agentLoopConfig: AgentLoopConfig;
  private readonly messages: ChatMessage[] = [];
  private readonly contextMessages: ChatMessage[] = [];
  /** Provider 级别的上下文消息（含工具调用历史），直接作为 AgentLoop 输入 */
  private providerContext: ProviderChatMessage[] = [];
  private draft: ChatSessionDraft | undefined;
  private status: ChatSessionState['status'] = 'idle';
  private lastError: PublicError | undefined;
  private executionFault: PublicError | undefined;
  private currentMode: AgentLoopMode;
  private storedPlan: PlanStep[] | undefined;
  /** 当前 turn 内累积的工具调用摘要 */
  private toolActivities: MessagePart[] = [];
  /** 瞬态系统提示，下次 state 事件后清除 */
  private notice: string | undefined;
  /** 当前 turn 索引（每轮 +1） */
  private turnIndex = 0;
  /** 运行环境上下文（每轮刷新 git 信息） */
  private envContext: EnvContext;
  /** 会话级系统提示（构造时计算一次） */
  private readonly systemPrompt: string;
  /** 系统提示构建器（可注入） */
  private readonly buildSystemPromptFn: SystemPromptBuilder;
  /** 系统提示模块注册表（可注入） */
  private readonly systemPromptRegistry: SystemPromptModule[] | undefined;
  /** 权限检查器（可选） */
  private readonly permissionChecker: PermissionChecker | undefined;
  /** default 模式下的权限策略；旧 plan 配置仅迁移为 Agent mode。 */
  private readonly defaultPermissionMode: Exclude<PermissionMode, 'plan'>;
  private readonly permissionManager: PermissionManager | undefined;
  /** F1/F2/F3：上下文管理器 */
  private readonly contextManager: ContextManager;
  private readonly sessionArchive: SessionArchivePort | undefined;
  private readonly autoNoteWriter: AutoNoteWriterPort | undefined;
  private readonly expireApprovals: ((runId: string) => void | Promise<void>) | undefined;
  private readonly skillSessionRuntime: SkillSessionRuntimePort | undefined;
  private readonly skillRunController: SkillRunControllerPort | undefined;
  private readonly readSkillResource: ChatSessionControllerOptions['readSkillResource'];
  private readonly pendingSkillTurns = new Map<string, PendingSkillTurn>();
  private activeAbortController: AbortController | undefined;
  private activeRunId: string | undefined;
  private acceptingSteers = false;
  private pendingSteers: SteerGuidance[] = [];
  private turnSteers: SteerGuidance[] = [];
  private readonly activities: ChatSessionActivity[] = [];
  /** 当前 turn 内累计的 completion token 数 */
  private _turnCompletionTokens = 0;

  constructor(options: ChatSessionControllerOptions) {
    this.provider = options.provider;
    this.config = options.config;
    this.createIdFn = options.createId ?? createId;
    this.now = options.now ?? Date.now;
    this.toolRegistry = options.toolRegistry;
    this.cwd = options.cwd ?? process.cwd();
    this.toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.maxToolOutputBytes = options.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES;
    this.toolSecrets = options.toolSecrets ?? [];
    this.agentLoopConfig = {
      ...DEFAULT_AGENT_LOOP_CONFIG,
      ...options.agentLoopConfig,
    };
    this.sessionArchive = options.sessionArchive;
    this.autoNoteWriter = options.autoNoteWriter;
    this.expireApprovals = options.expireApprovals;
    this.skillSessionRuntime = options.skillSessionRuntime;
    this.skillRunController = options.skillRunController;
    this.readSkillResource = options.readSkillResource;
    this.permissionManager = options.permissionManager;

    const configuredPermissionMode = options.permissionMode ?? this.config.permissionMode;
    this.defaultPermissionMode = configuredPermissionMode === 'plan' ? 'normal' : configuredPermissionMode;
    this.currentMode = options.agentMode ?? (configuredPermissionMode === 'plan' ? 'plan' : 'default');

    // 系统提示初始化
    this.buildSystemPromptFn = options.buildSystemPrompt ?? buildSystemPrompt;
    this.systemPromptRegistry = options.systemPromptRegistry;
    this.envContext = {
      os: process.platform,
      shell: process.env.SHELL ?? (process.platform === 'win32' ? 'powershell' : 'bash'),
      cwd: this.cwd,
      date: new Date().toISOString().slice(0, 10),
    };
    const { system } = this.buildSystemPromptFn(
      {
        mode: this.currentMode,
        turnIndex: 0,
        env: this.envContext,
      },
      this.systemPromptRegistry,
    );
    this.systemPrompt = system;

    // 权限系统初始化
    const homeDir = options.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? '';
    const ruleConfig = loadPermissionRules(this.cwd, homeDir);
    this.permissionChecker = createPermissionChecker({
      mode: this.resolvePermissionMode(this.currentMode),
      ruleConfig,
      cwd: this.cwd,
      ...(options.askPermission !== undefined ? { askFn: options.askPermission } : {}),
    });

    // 上下文管理器初始化（可注入，用于测试）
    this.contextManager =
      options.contextManager ??
      new ContextManager(this.provider, this.config.model, {
        contextWindow: lookupContextWindow(this.config.model),
        offloadThresholdBytes: 8192,
        turnOffloadThresholdBytes: 32768,
        cacheDir: join(this.cwd, '.agentcode', 'context-cache'),
        timeoutMs: this.config.request.timeoutMs,
      });

    const initialProviderContext = (options.initialProviderContext ?? []).map(cloneProviderMessage);
    const initialMessages = (options.initialMessages ?? []).map(cloneMessage);
    this.providerContext = initialProviderContext;
    this.messages.push(...initialMessages.map(cloneMessage));
    this.contextMessages.push(...initialMessages.map(cloneMessage));
    this.activities.push(...(options.initialActivities ?? []).map(toChatSessionActivity));
    if (initialProviderContext.length > 0) {
      this.contextManager.onMessagesAppended(initialProviderContext);
    }
    this.turnIndex = initialMessages.filter((message) => message.role === 'user').length;
  }

  getState(): ChatSessionState {
    return this.snapshotState();
  }

  /** 切换运行模式（default ↔ plan），返回切换后的状态事件 */
  toggleMode(): ChatSessionEvent {
    const nextMode = this.currentMode === 'default' ? 'plan' : 'default';
    this.setLoopMode(nextMode);
    const label = nextMode === 'plan' ? 'plan' : 'default';
    this.notice = `Switched to ${label} mode`;
    return this.createStateChangedEvent();
  }

  setAgentMode(mode: AgentMode): ChatSessionEvent {
    this.setLoopMode(mode);
    this.notice = `Switched to ${mode} mode`;
    return this.createStateChangedEvent();
  }

  getActiveRun(): { id: string; phase: 'streaming' } | undefined {
    return this.status === 'streaming' && this.activeRunId !== undefined
      ? { id: this.activeRunId, phase: 'streaming' }
      : undefined;
  }

  assertExecutionReady(): void {
    if (this.executionFault?.code === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
    try {
      this.sessionArchive?.assertReady?.();
      this.skillSessionRuntime?.assertExecutionReady();
    } catch (error) {
      const publicError = toPublicError(error);
      if (publicError.code === 'archive_io_uncertain') this.executionFault = publicError;
      throw error;
    }
  }

  getContextStatus(): { estimatedTokens: number; contextWindow: number; compaction: string } {
    return {
      estimatedTokens: this.contextManager.estimated,
      contextWindow: this.contextManager.contextWindow,
      compaction: this.contextManager.circuitOpen ? 'circuit_open' : 'ready',
    };
  }

  async persistReviewResult(reviewId: string, content: unknown): Promise<void> {
    const createdAt = this.now();
    await this.persistSessionActivity({
      type: 'review.result',
      reviewId,
      content,
      createdAt,
    });
    this.activities.push({
      id: this.createIdFn('activity'),
      type: 'review',
      reviewId,
      summary: reviewSummary(content),
      findingCount: reviewFindingCount(content),
      createdAt,
    });
  }

  async steer(text: string): Promise<SessionControlAcceptance> {
    const normalized = text.trim();
    if (normalized.length === 0) return { accepted: false, reason: 'empty' };
    const runId = this.activeRunId;
    if (this.status !== 'streaming' || runId === undefined || !this.acceptingSteers) {
      return { accepted: false, reason: 'no_active_run' };
    }
    const guidance: SteerGuidance = {
      id: this.createIdFn('steer'),
      text: normalized,
      createdAt: this.now(),
    };
    try {
      await this.persistSessionActivity({ type: 'steer', ...guidance, runId });
    } catch {
      return { accepted: false, reason: 'persistence_failed' };
    }
    if (this.status !== 'streaming' || this.activeRunId !== runId || !this.acceptingSteers) {
      return { accepted: false, reason: 'run_ended' };
    }
    this.pendingSteers.push(guidance);
    this.turnSteers.push(guidance);
    this.activities.push({ id: guidance.id, type: 'steer', text: guidance.text, createdAt: guidance.createdAt });
    return { accepted: true };
  }

  async recordExternalSteer(runId: string, text: string): Promise<RecordedSteerAcceptance> {
    const normalized = text.trim();
    if (normalized.length === 0) return { accepted: false, reason: 'empty' };
    const guidance: SteerGuidance = {
      id: this.createIdFn('steer'),
      text: normalized,
      createdAt: this.now(),
    };
    try {
      await this.persistSessionActivity({ type: 'steer', ...guidance, runId });
    } catch {
      return { accepted: false, reason: 'persistence_failed' };
    }
    this.activities.push({ id: guidance.id, type: 'steer', text: guidance.text, createdAt: guidance.createdAt });
    return { accepted: true, guidance };
  }

  async stopRun(): Promise<SessionControlAcceptance> {
    const runId = this.activeRunId;
    if (this.status !== 'streaming' || runId === undefined || this.activeAbortController === undefined) {
      return { accepted: false, reason: 'no_active_run' };
    }
    this.activeAbortController.abort();
    await this.expireApprovals?.(runId);
    const createdAt = this.now();
    try {
      await this.persistSessionActivity({ type: 'run.stopped', runId, createdAt });
    } catch (error) {
      console.warn('[SessionArchive] Stop activity persistence failed', error);
    } finally {
      this.activities.push({ id: this.createIdFn('activity'), type: 'stopped', runId, createdAt });
    }
    return { accepted: true };
  }

  async *compactContext(instructions?: string): AsyncIterable<ChatSessionEvent> {
    if (this.status === 'streaming') {
      this.lastError = {
        code: 'provider_error',
        message: 'Cannot compact while a response is streaming.',
        retryable: false,
      };
      yield this.createStateChangedEvent();
      return;
    }
    try {
      this.assertExecutionReady();
    } catch (error) {
      this.status = 'error';
      this.lastError = toPublicError(error);
      yield this.createStateChangedEvent();
      return;
    }

    const previousStatus = this.status;
    const previousLastError = this.lastError;
    let executionError: PublicError | undefined;
    this.status = 'streaming';
    try {
      yield this.createStateChangedEvent();
      try {
        await this.contextManager.offloadToolResults(this.providerContext, undefined, () =>
          this.assertExecutionReady(),
        );
        const result = await this.contextManager.compact(
          this.providerContext,
          {
            trigger: 'manual',
            originalUserMessages: this.getOriginalUserMessages(),
            ...(instructions !== undefined ? { instructions } : {}),
          },
          undefined,
          () => this.assertExecutionReady(),
        );
        if (result.outcome === 'compacted') {
          this.notice = '上下文已压缩';
        } else if (result.outcome === 'emergency_fallback') {
          this.notice = '上下文已紧急压缩，摘要失败后已使用机械兜底';
        } else if (result.outcome === 'skipped' && result.reason === 'no_history') {
          this.notice = '没有可压缩的历史';
        } else {
          this.notice = '上下文压缩失败，请稍后重试';
        }
      } catch (error) {
        const publicError = toPublicError(error);
        if (publicError.code === 'archive_io_uncertain') {
          executionError = publicError;
        } else {
          this.notice = '上下文压缩失败，请稍后重试';
        }
      }
    } finally {
      if (executionError === undefined) {
        this.status = previousStatus;
        this.lastError = previousLastError;
      } else {
        this.status = 'error';
        this.lastError = executionError;
      }
    }
    yield this.createStateChangedEvent();
  }

  async *submitSkillInvocation(
    invocation: SkillInvocation,
    definition: SkillDefinition,
    options: SubmitUserTextOptions = {},
  ): AsyncGenerator<ChatSessionEvent, SkillInvocationSubmissionResult, undefined> {
    if (this.status === 'streaming') {
      const message = 'Cannot submit a Skill while another response is streaming.';
      this.lastError = { code: 'provider_error', message, retryable: false };
      yield this.createStateChangedEvent();
      return { status: 'rejected', message };
    }
    if (
      definition.execution !== 'isolated' ||
      definition.name !== invocation.name ||
      definition.source.sourceId !== invocation.sourceId ||
      definition.packageHash !== invocation.packageHash
    ) {
      const message = 'Skill invocation does not match the pinned isolated definition.';
      this.status = 'error';
      this.lastError = { code: 'provider_error', message, retryable: false };
      yield this.createStateChangedEvent();
      return { status: 'rejected', message };
    }
    try {
      this.assertExecutionReady();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Skill execution is unavailable.';
      this.status = 'error';
      this.lastError = toPublicError(error);
      yield this.createStateChangedEvent();
      return { status: 'rejected', message };
    }

    let pending = this.pendingSkillTurns.get(invocation.skillRunId);
    if (pending !== undefined && !matchesPendingSkillTurn(pending, invocation, definition)) {
      const message = 'Skill transaction identity conflicts with a pending invocation.';
      this.status = 'error';
      this.lastError = { code: 'provider_error', message, retryable: false };
      yield this.createStateChangedEvent();
      return { status: 'rejected', message };
    }
    if (pending === undefined) {
      const matchingPending = [...this.pendingSkillTurns.values()].filter((candidate) =>
        matchesPendingSkillInvocation(candidate, invocation, definition),
      );
      if (matchingPending.length === 1) pending = matchingPending[0];
      else if (this.pendingSkillTurns.size > 0) {
        const message = 'Another Skill transaction is pending with a different invocation identity.';
        this.status = 'error';
        this.lastError = { code: 'provider_error', message, retryable: false };
        yield this.createStateChangedEvent();
        return { status: 'rejected', message };
      }
    }
    const transactionId = pending?.invocation.skillRunId ?? invocation.skillRunId;

    try {
      this.skillSessionRuntime?.beginExplicitChild({
        skillRunId: transactionId,
        name: definition.name,
        packageHash: definition.packageHash,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Isolated Skill execution is unavailable.';
      this.status = 'error';
      this.lastError = toPublicError(error);
      yield this.createStateChangedEvent();
      return { status: 'rejected', message };
    }
    let explicitChildEnded = false;
    const endExplicitChild = (): void => {
      if (explicitChildEnded) return;
      explicitChildEnded = true;
      this.skillSessionRuntime?.endExplicitChild(transactionId);
    };

    const abortController = new AbortController();
    const signal =
      options.signal === undefined ? abortController.signal : AbortSignal.any([options.signal, abortController.signal]);
    const runId = transactionId;
    this.activeRunId = runId;
    this.activeAbortController = abortController;
    this.acceptingSteers = true;
    this.pendingSteers = [];
    this.turnSteers = [];
    this.status = 'streaming';
    this.lastError = undefined;
    this.draft = {
      id: this.createIdFn('draft'),
      visibleText: '',
      thinkingText: '',
      activity: { type: 'thinking' },
    };
    yield this.createStateChangedEvent();

    try {
      if (pending === undefined) {
        const controller = this.skillRunController;
        if (controller === undefined) {
          const message = 'Isolated Skill execution is unavailable in this session.';
          this.status = 'error';
          this.lastError = { code: 'provider_error', message, retryable: false };
          this.draft = undefined;
          endExplicitChild();
          yield this.createStateChangedEvent();
          return { status: 'rejected', message };
        }

        const startedActivity: SessionArchiveActivity = {
          type: 'skill.run.started',
          recordId: `skill-run-start-${invocation.skillRunId}`,
          name: definition.name,
          sourceId: definition.source.sourceId,
          packageHash: definition.packageHash,
          skillRunId: invocation.skillRunId,
          childArchiveRef: `archive/${invocation.skillRunId}.jsonl`,
          createdAt: this.now(),
        };
        if (!this.activities.some((activity) => activity.id === startedActivity.recordId)) {
          await this.persistRequiredSessionActivity(startedActivity);
          this.activities.push(toChatSessionActivity(startedActivity));
        }

        const userMessage = createSkillUiMessage('user', invocation.skillRunId, invocation.uiText, this.now());
        const generator = controller.run({
          skillRunId: invocation.skillRunId,
          definition,
          parentMessages: this.providerContext.map(cloneProviderMessage),
          invocation: {
            role: 'user',
            content: invocation.providerContent,
            provenance: 'skill-invocation',
            uiText: invocation.uiText,
          },
          mode: this.currentMode,
          ...(options.resumeSkillRun ? { resume: true } : {}),
          signal,
          consumeSteer: () => this.pendingSteers.splice(0),
          assertCanExecute: () => this.assertExecutionReady(),
          ...(this.readSkillResource === undefined
            ? {}
            : { readSkillResource: (input) => this.readSkillResource!(definition, input) }),
        });
        let result: SkillRunControllerResult;
        while (true) {
          const next = await generator.next();
          if (next.done) {
            result = next.value;
            break;
          }
          const stateEvent = await this.applyAgentLoopEvent(next.value, userMessage);
          if (stateEvent !== undefined) yield stateEvent;
        }
        const activity = result.activity;
        if (activity === undefined) {
          const message =
            result.status === 'failed' ? result.message : 'Isolated Skill ended without a durable terminal result.';
          this.status = signal.aborted ? 'stopped' : 'error';
          this.lastError = signal.aborted
            ? undefined
            : {
                code:
                  result.status === 'failed' && result.code === 'archive_limit' ? 'archive_limit' : 'provider_error',
                message,
                retryable: false,
              };
          this.draft = undefined;
          endExplicitChild();
          yield this.createStateChangedEvent();
          return { status: 'rejected', message };
        }
        pending = createPendingSkillTurn(invocation, definition, result, activity);
        this.pendingSkillTurns.set(invocation.skillRunId, pending);
      }

      const commitStatus = await this.commitPendingSkillTurn(pending);
      if (commitStatus === 'committed') {
        this.pendingSkillTurns.delete(pending.invocation.skillRunId);
        this.publishPendingSkillTurn(pending);
        endExplicitChild();
        yield this.createStateChangedEvent();
        return { status: 'committed', result: pending.result };
      }
      if (signal.aborted && pending.result.status !== 'stopped' && commitStatus === 'not_committed') {
        this.draft = undefined;
        this.status = 'stopped';
        this.lastError = undefined;
        endExplicitChild();
        yield this.createStateChangedEvent();
        return { status: 'not_committed', result: pending.result };
      }

      this.draft = undefined;
      this.status = 'error';
      this.lastError =
        commitStatus === 'uncertain'
          ? this.latchArchiveIoUncertain()
          : {
              code: 'skill_persistence_not_committed',
              message: 'Skill turn was not committed; retry with the same invocation identity.',
              retryable: true,
            };
      endExplicitChild();
      yield this.createStateChangedEvent();
      return { status: commitStatus, result: pending.result };
    } catch (error) {
      const publicError = toPublicError(error);
      if (publicError.code === 'archive_io_uncertain') this.executionFault = publicError;
      this.draft = undefined;
      this.status = publicError.code === 'archive_io_uncertain' || !signal.aborted ? 'error' : 'stopped';
      this.lastError = publicError.code === 'archive_io_uncertain' || !signal.aborted ? publicError : undefined;
      endExplicitChild();
      yield this.createStateChangedEvent();
      return {
        status: 'rejected',
        message: error instanceof Error ? error.message : 'Isolated Skill execution failed.',
      };
    } finally {
      endExplicitChild();
      if (this.activeRunId === runId) {
        this.activeRunId = undefined;
        this.activeAbortController = undefined;
        this.acceptingSteers = false;
        this.pendingSteers = [];
      }
    }
  }

  private latchArchiveIoUncertain(): PublicError {
    const publicError = new ArchiveIoUncertainError().publicError;
    this.executionFault = publicError;
    return publicError;
  }

  async *submitUserText(text: string, options: SubmitUserTextOptions = {}): AsyncIterable<ChatSessionEvent> {
    if (this.status === 'streaming') {
      this.lastError = {
        code: 'provider_error',
        message: 'Cannot submit a new message while the previous response is still streaming.',
        retryable: false,
      };
      yield this.createStateChangedEvent();
      return;
    }
    try {
      this.assertExecutionReady();
    } catch (error) {
      this.status = 'error';
      this.lastError = toPublicError(error);
      this.draft = undefined;
      yield this.createStateChangedEvent();
      return;
    }

    // 清除上一次切换产生的瞬态通知
    this.notice = undefined;

    this._turnCompletionTokens = 0;
    this.pendingSteers = [];
    this.turnSteers = [];
    const runId = this.createIdFn('run');
    const abortController = new AbortController();
    const signal =
      options.signal === undefined ? abortController.signal : AbortSignal.any([options.signal, abortController.signal]);
    this.activeRunId = runId;
    this.activeAbortController = abortController;
    this.acceptingSteers = true;

    this.status = 'streaming';
    try {
      if (this.skillSessionRuntime !== undefined) {
        await this.skillSessionRuntime.beginTopLevelRun({
          runId,
          ...(options.skillCatalog === undefined ? {} : { catalog: options.skillCatalog }),
          mode: this.currentMode,
          ordinaryToolRegistry: this.toolRegistry ?? createEmptyRegistry(),
          modelContextTokens: this.contextManager.contextWindow,
        });
      }
      signal.throwIfAborted();
    } catch (error) {
      this.status = signal.aborted ? 'stopped' : 'error';
      this.lastError = signal.aborted ? undefined : toPublicError(error);
      this.activeRunId = undefined;
      this.activeAbortController = undefined;
      this.acceptingSteers = false;
      this.skillSessionRuntime?.endTopLevelRun(runId);
      yield this.createStateChangedEvent();
      return;
    }

    const providerUserMessage: ProviderTextMessage = {
      role: 'user',
      content: text,
      ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
      ...(options.uiText === undefined ? {} : { uiText: options.uiText }),
    };
    const userMessage = this.createMessage('user', options.uiText ?? text);
    this.messages.push(userMessage);
    this.draft = {
      id: this.createIdFn('draft'),
      visibleText: '',
      thinkingText: '',
      activity: { type: 'thinking' },
    };
    this.lastError = undefined;
    this.toolActivities = [];
    yield this.createStateChangedEvent();

    // 如果没有 toolRegistry，降级为无工具模式但仍走 AgentLoop
    const registry = this.toolRegistry;

    try {
      // 每轮刷新 git 上下文 + 日期
      const gitCtx = await getGitContext(this.cwd);
      const freshDate = new Date().toISOString().slice(0, 10);
      if (gitCtx !== undefined) {
        // 先移除旧 git 字段，再重新赋值（避免 dirty 超时时残留旧值）
        const { gitBranch: _ob, gitDirty: _od, ...base } = this.envContext;
        this.envContext = {
          ...base,
          date: freshDate,
          gitBranch: gitCtx.branch,
          ...(gitCtx.dirty !== undefined ? { gitDirty: gitCtx.dirty } : {}),
        };
      } else {
        // 不在 git 仓库中，清除旧的 git 字段
        const { gitBranch: _b, gitDirty: _d, ...rest } = this.envContext;
        this.envContext = { ...rest, date: freshDate };
      }

      // 构建当前轮 reminder
      const { reminder } = this.buildSystemPromptFn(
        {
          mode: this.currentMode,
          turnIndex: this.turnIndex,
          ...(this.storedPlan !== undefined ? { plan: this.storedPlan } : {}),
          env: this.envContext,
        },
        this.systemPromptRegistry,
      );
      this.turnIndex++;

      const resolveSkillEnvironment =
        this.skillSessionRuntime === undefined
          ? undefined
          : (iteration: number) =>
              this.skillSessionRuntime!.resolveEnvironment({
                runId,
                iteration,
                model: this.config.model,
                modelContextTokens: this.contextManager.contextWindow,
                systemPromptInput: {
                  ...(this.storedPlan === undefined ? {} : { plan: this.storedPlan }),
                  env: this.envContext,
                },
                ...(this.systemPromptRegistry === undefined ? {} : { systemPromptRegistry: this.systemPromptRegistry }),
                onSystemEstimate: (estimatedTokens) => this.contextManager.setSystemContextEstimate(estimatedTokens),
              });
      const firstSkillEnvironment = resolveSkillEnvironment?.(1);

      // 在 AgentLoop 前执行工具结果卸载，再由 ContextManager 统一判断自动压缩档位。
      // 当前 userMessage 尚未进入 contextMessages（在 completeTurn/failTurn 才写入），
      // 需显式追加到 originalUserMessages，确保本轮用户请求出现在摘要第 6 节。
      await this.contextManager.offloadToolResults(this.providerContext, signal, () => this.assertExecutionReady());
      await this.contextManager.compact(
        this.providerContext,
        {
          trigger: 'auto',
          originalUserMessages: [
            ...this.getOriginalUserMessages(),
            providerUserMessage.uiText ?? providerUserMessage.content,
          ],
        },
        signal,
        () => this.assertExecutionReady(),
      );
      signal.throwIfAborted();
      const input: AgentLoopInput = {
        contextMessages: [...this.providerContext],
        userMessage: { ...providerUserMessage },
        mode: this.currentMode,
        ...(reminder.length > 0 ? { reminder } : {}),
        signal,
        consumeSteer: () => this.pendingSteers.splice(0),
        closeSteerInput: () => {
          if (this.activeRunId === runId) this.acceptingSteers = false;
        },
      };

      const deps: AgentLoopDeps = {
        provider: this.provider,
        toolRegistry: registry ?? createEmptyRegistry(),
        createToolContext: (signal?: AbortSignal): ToolExecutionContext => {
          const permissionChecker = this.currentPermissionChecker();
          return {
            cwd: this.cwd,
            timeoutMs: this.toolTimeoutMs,
            secrets: [this.config.apiKey, ...this.toolSecrets],
            maxOutputBytes: this.maxToolOutputBytes,
            ...(signal !== undefined ? { signal } : {}),
            ...(permissionChecker !== undefined ? { permissionChecker } : {}),
            assertCanExecute: () => this.assertExecutionReady(),
          };
        },
        config: this.agentLoopConfig,
        model: this.config.model,
        thinking: this.config.thinking,
        assertCanExecute: () => this.assertExecutionReady(),
        ...(resolveSkillEnvironment === undefined
          ? this.systemPrompt === undefined
            ? {}
            : { system: this.systemPrompt }
          : {
              resolveEnvironment: ({ iteration }: { iteration: number }) =>
                iteration === 1 ? firstSkillEnvironment! : resolveSkillEnvironment(iteration),
            }),
      };

      for await (const event of runAgentLoop(input, deps)) {
        const stateEvent = await this.applyAgentLoopEvent(event, userMessage, providerUserMessage);
        if (stateEvent !== undefined) {
          yield stateEvent;
        }
      }
    } catch (error) {
      this.acceptingSteers = false;
      const publicError = toPublicError(error);
      if (publicError.code === 'archive_io_uncertain') {
        this.executionFault = publicError;
        this.failTurn(userMessage, providerUserMessage, publicError);
      } else if (signal.aborted) {
        try {
          await this.completeTurn(userMessage, providerUserMessage, '', [], 'stopped');
        } catch (completionError) {
          const completionPublicError = toPublicError(completionError);
          if (completionPublicError.code === 'archive_io_uncertain') this.executionFault = completionPublicError;
          this.failTurn(userMessage, providerUserMessage, completionPublicError);
        }
      } else {
        this.failTurn(userMessage, providerUserMessage, publicError);
      }
      yield this.createStateChangedEvent();
    } finally {
      if (this.activeRunId === runId) {
        this.activeRunId = undefined;
        this.activeAbortController = undefined;
        this.acceptingSteers = false;
        this.pendingSteers = [];
      }
      this.skillSessionRuntime?.endTopLevelRun(runId);
    }
  }

  private async applyAgentLoopEvent(
    event: AgentLoopEvent,
    userMessage: ChatMessage,
    providerUserMessage: ProviderTextMessage = toProviderUserMessage(userMessage),
  ): Promise<ChatSessionEvent | undefined> {
    switch (event.type) {
      case 'text.delta': {
        const draft = this.requireDraft();
        this.draft = { ...draft, visibleText: `${draft.visibleText}${event.delta}` };
        return this.createStateChangedEvent();
      }

      case 'thinking.delta': {
        const draft = this.requireDraft();
        this.draft = { ...draft, thinkingText: `${draft.thinkingText}${event.delta}` };
        return this.createStateChangedEvent();
      }

      case 'tool_call.start': {
        const toolName = event.knownTool ? event.call.name : 'tool';
        const draft = this.requireDraft();
        this.draft = { ...draft, activity: { type: 'tool', toolName }, visibleText: '' };
        return this.createStateChangedEvent();
      }

      case 'tool_call.result': {
        // 收集工具活动摘要（安全：未知工具名用泛化名称，避免泄露恶意名称）
        const isUnknownTool = !event.result.ok && event.result.error.code === 'unknown_tool';
        const safeToolName = isUnknownTool ? 'tool' : event.call.name;
        const summary = isUnknownTool ? 'tool ✗ unknown_tool' : summarizeToolResult(event.result);
        this.toolActivities.push({
          type: 'tool_use',
          toolName: safeToolName,
          summary,
          isError: !event.result.ok,
        });
        return undefined;
      }

      case 'iteration.start': {
        // 新一轮迭代开始：重置 draft 文本
        const draft = this.requireDraft();
        this.draft = { ...draft, visibleText: '', thinkingText: '', activity: { type: 'thinking' } };
        return this.createStateChangedEvent();
      }

      case 'plan.submitted':
        this.storedPlan = event.steps;
        return undefined;

      case 'token.usage':
        this.contextManager.onTokenUsage(event.totalPromptTokens);
        this._turnCompletionTokens += event.completionTokens ?? 0;
        return undefined;

      case 'loop.retrying': {
        const draft = this.requireDraft();
        this.draft = {
          ...draft,
          activity: {
            type: 'retry',
            attempt: event.attempt,
            maxRetries: event.maxRetries,
            delayMs: event.delayMs,
          },
        };
        return this.createStateChangedEvent();
      }

      case 'steer.consumed':
        return undefined;

      case 'skill.run.thinking': {
        const draft = this.requireDraft();
        this.draft = { ...draft, thinkingText: `${draft.thinkingText}${event.delta}` };
        return this.createStateChangedEvent();
      }

      case 'skill.run.iteration': {
        const draft = this.requireDraft();
        this.draft = { ...draft, visibleText: '', thinkingText: '', activity: { type: 'thinking' } };
        return this.createStateChangedEvent();
      }

      case 'skill.run.text': {
        const draft = this.requireDraft();
        this.draft = { ...draft, visibleText: `${draft.visibleText}${event.delta}` };
        return this.createStateChangedEvent();
      }

      case 'skill.run.tool': {
        if (event.phase === 'completed') return undefined;
        const draft = this.requireDraft();
        this.draft = { ...draft, activity: { type: 'tool', toolName: event.toolName } };
        return this.createStateChangedEvent();
      }

      case 'skill.run.retry': {
        const draft = this.requireDraft();
        this.draft = {
          ...draft,
          activity: {
            type: 'retry',
            attempt: event.attempt,
            maxRetries: event.maxRetries,
            delayMs: event.delayMs,
          },
        };
        return this.createStateChangedEvent();
      }

      case 'skill.run.history':
      case 'skill.run.token':
      case 'skill.run.summarizing':
        return undefined;

      case 'skill.run.started':
      case 'skill.run.completed':
      case 'skill.run.failed':
      case 'skill.run.stopped': {
        if (event.activity === undefined) return undefined;
        if (!this.activities.some((activity) => activity.id === event.activity!.recordId)) {
          this.activities.push(toChatSkillRunActivity(event.activity));
        }
        return this.createStateChangedEvent();
      }

      case 'loop.completed':
        this.acceptingSteers = false;
        await this.completeTurn(
          userMessage,
          providerUserMessage,
          event.finalText,
          event.turnMessages,
          event.reason === 'cancelled' ? 'stopped' : event.reason === 'max_iterations' ? 'max_iterations' : undefined,
        );
        return this.createStateChangedEvent();

      case 'loop.failed': {
        this.acceptingSteers = false;
        // code 为 provider_error 且消息明确指示输入过长时提示使用 /compact。
        // 使用与 ContextManager.classifySummaryError 一致的精确模式，避免误匹配
        // "authentication token expired"、"invalid key length" 等无关错误。
        if (event.error.code === 'provider_error' && isInputTooLongMessage(event.error.message)) {
          this.notice = '上下文过长，请使用 /compact 压缩后继续';
        }
        this.failTurn(userMessage, providerUserMessage, event.error);
        return this.createStateChangedEvent();
      }

      default: {
        // exhaustive check: 新增事件类型时编译器会报错
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  }

  private setLoopMode(mode: AgentLoopMode): void {
    this.currentMode = mode;
    this.permissionChecker?.setMode(this.resolvePermissionMode(mode));
    void this.permissionManager?.setModeCap({ agentMode: mode, reviewActive: false });
  }

  private resolvePermissionMode(mode: AgentLoopMode): PermissionMode {
    return mode === 'plan' ? 'plan' : this.defaultPermissionMode;
  }

  private currentPermissionChecker(): PermissionChecker | undefined {
    if (this.permissionManager === undefined) return this.permissionChecker;
    const manager = this.permissionManager;
    return {
      check: async (input) =>
        (
          await manager.preflight(input, {
            ...(this.activeRunId !== undefined ? { activeRunId: this.activeRunId } : {}),
          })
        ).decision,
      addSessionRule: (rule) => {
        const ruleText = rule.argPattern === undefined ? rule.toolName : `${rule.toolName}(${rule.argPattern})`;
        void manager.addSessionRule({ rule: ruleText, action: rule.action });
      },
      getMode: () => {
        const mode = manager.snapshot().effectiveMode;
        return mode === 'readonly' ? 'plan' : mode;
      },
      setMode: () => undefined,
    };
  }

  private async commitPendingSkillTurn(pending: PendingSkillTurn): Promise<ArchiveCommitStatus> {
    const archive = this.sessionArchive;
    if (archive === undefined) return 'committed';
    if (archive.appendSkillTurnEnvelope === undefined) return 'not_committed';
    try {
      archive.assertReady?.();
      const result = await archive.appendSkillTurnEnvelope(pending.envelope);
      if (!isArchiveCommitResult(result)) {
        throw new Error('Skill turn persistence returned an invalid commit result.');
      }
      if (result.status === 'committed') {
        try {
          archive.assertReady?.();
        } catch {
          return 'uncertain';
        }
      }
      return result.status;
    } catch (error) {
      if (error instanceof ArchiveIoUncertainError || archive.state === 'archive_io_uncertain') {
        return 'uncertain';
      }
      return 'not_committed';
    }
  }

  private publishPendingSkillTurn(pending: PendingSkillTurn): void {
    const providerMessages = pending.providerMessages.map(cloneProviderMessage);
    this.messages.push(cloneMessage(pending.userMessage), cloneMessage(pending.assistantMessage));
    this.contextMessages.push(cloneMessage(pending.userMessage), cloneMessage(pending.assistantMessage));
    this.providerContext.push(...providerMessages);
    this.contextManager.onMessagesAppended(providerMessages);
    this.activities.push(toChatSessionActivity(pending.envelope.result));
    this.turnIndex++;
    this.toolActivities = [];
    this.turnSteers = [];
    this.draft = undefined;
    switch (pending.result.status) {
      case 'completed':
        this.status = 'idle';
        this.lastError = undefined;
        break;
      case 'stopped':
        this.status = 'stopped';
        this.lastError = undefined;
        break;
      case 'failed':
        this.status = 'error';
        this.lastError = {
          code: pending.result.code === 'archive_limit' ? 'archive_limit' : 'provider_error',
          message: pending.result.message,
          retryable: false,
        };
        break;
    }
  }

  private async persistSessionActivity(activity: SessionArchiveActivity): Promise<void> {
    const archive = this.sessionArchive;
    if (archive?.appendActivity === undefined) return;
    archive.assertReady?.();
    const result = await archive.appendActivity(activity);
    if (result === undefined) return;
    if (!isArchiveCommitResult(result)) {
      throw new Error('Session activity persistence returned an invalid commit result.');
    }
    if (result.status !== 'committed') throw new SessionActivityCommitError(result.status);
  }

  private async persistRequiredSessionActivity(activity: SessionArchiveActivity): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.persistSessionActivity(activity);
        return;
      } catch (error) {
        if (error instanceof SessionActivityCommitError && error.status === 'not_committed' && attempt === 0) {
          continue;
        }
        if (error instanceof SessionActivityCommitError && error.status === 'uncertain') {
          throw new ArchiveIoUncertainError();
        }
        throw error;
      }
    }
  }

  private async completeTurn(
    userMessage: ChatMessage,
    providerUserMessage: ProviderTextMessage,
    finalText: string,
    turnMessages: ProviderChatMessage[],
    finishReason: string | undefined,
  ): Promise<void> {
    this.assertExecutionReady();
    const completionTokens = this._turnCompletionTokens;
    this._turnCompletionTokens = 0;
    // 构建 assistant message，包含 tool_use parts + text part
    const parts: MessagePart[] = [...this.toolActivities, { type: 'text', text: finalText }];
    const assistantMessage: ChatMessage = {
      id: this.createIdFn('assistant'),
      role: 'assistant',
      parts,
      createdAt: this.now(),
      meta: {
        model: this.config.model,
        provider: this.provider.protocol,
        ...(finishReason !== undefined ? { finishReason } : {}),
      },
    };
    const appendedMessages: ProviderChatMessage[] = [
      { ...providerUserMessage },
      ...turnMessages,
      { role: 'assistant', content: finalText },
    ];
    if (this.sessionArchive !== undefined) {
      if (finishReason === 'stopped') {
        try {
          await this.sessionArchive.append(appendedMessages);
        } catch (error) {
          const publicError = toPublicError(error);
          if (publicError.code === 'archive_io_uncertain') {
            this.executionFault = publicError;
            throw error;
          }
          console.warn('[SessionArchive] 会话存档失败', error);
          this.assertExecutionReady();
        }
        this.assertExecutionReady();
      } else {
        this.assertExecutionReady();
        await this.sessionArchive.append(appendedMessages);
        this.assertExecutionReady();
      }
    }
    this.messages.push(assistantMessage);
    this.contextMessages.push(userMessage, assistantMessage);
    this.providerContext.push(...appendedMessages);
    this.contextManager.onMessagesAppended(appendedMessages);
    if (this.autoNoteWriter !== undefined) {
      try {
        void this.autoNoteWriter
          .maybeUpdate({
            userText: formatAutoNoteInput(providerUserMessage.uiText ?? providerUserMessage.content, this.turnSteers),
            assistantText: finalText,
            completionTokens,
          })
          .catch((error) => {
            console.warn('[AutoNoteWriter] 自动笔记更新失败', error);
          });
      } catch (error) {
        console.warn('[AutoNoteWriter] 自动笔记更新启动失败', error);
      }
    }

    const stopped = finishReason === 'stopped' || this.activeAbortController?.signal.aborted === true;
    if (stopped && assistantMessage.meta !== undefined) assistantMessage.meta.finishReason = 'stopped';
    this.toolActivities = [];
    this.turnSteers = [];
    this.draft = undefined;
    this.status = stopped ? 'stopped' : 'idle';
    this.lastError = undefined;
  }

  private failTurn(userMessage: ChatMessage, providerUserMessage: ProviderTextMessage, error: PublicError): void {
    this._turnCompletionTokens = 0;
    if (!this.contextMessages.some((message) => message.id === userMessage.id)) {
      this.contextMessages.push(userMessage);
      const appendedMessages: ProviderChatMessage[] = [{ ...providerUserMessage }];
      this.providerContext.push(...appendedMessages);
      this.contextManager.onMessagesAppended(appendedMessages);
    }

    this.draft = undefined;
    this.status = 'error';
    this.lastError = error;
  }

  private getOriginalUserMessages(): string[] {
    return this.contextMessages
      .filter((message) => message.role === 'user')
      .map((message) => toProviderMessage(message).content);
  }

  private createMessage(role: MessageRole, text: string, finishReason?: string): ChatMessage {
    const message: ChatMessage = {
      id: this.createIdFn(role),
      role,
      parts: [{ type: 'text', text }],
      createdAt: this.now(),
    };

    if (role === 'assistant') {
      message.meta = {
        model: this.config.model,
        provider: this.provider.protocol,
        ...(finishReason !== undefined ? { finishReason } : {}),
      };
    }

    return message;
  }

  private requireDraft(): ChatSessionDraft {
    if (this.draft === undefined) {
      throw new Error('Chat session draft is not available.');
    }
    return this.draft;
  }

  private createStateChangedEvent(): ChatSessionEvent {
    return { type: 'state.changed', state: this.snapshotState() };
  }

  private snapshotState(): ChatSessionState {
    const state: ChatSessionState = {
      messages: this.messages.map(cloneMessage),
      status: this.status,
      mode: this.currentMode,
    };

    if (this.draft !== undefined) {
      state.draft = { ...this.draft };
    }

    if (this.lastError !== undefined) {
      state.lastError = { ...this.lastError };
    }

    if (this.notice !== undefined) {
      state.notice = this.notice;
    }

    if (this.activities.length > 0) {
      state.activities = this.activities.map((activity) => ({ ...activity }));
    }

    return state;
  }
}

function createPendingSkillTurn(
  invocation: SkillInvocation,
  definition: SkillDefinition,
  result: SkillRunControllerResult,
  activity: NonNullable<SkillRunControllerResult['activity']>,
): PendingSkillTurn {
  const summaryText = skillResultSummary(definition.name, result);
  const invocationMessage: SkillTurnEnvelopeInput['invocation'] = {
    role: 'user',
    content: invocation.providerContent,
    provenance: 'skill-invocation',
    uiText: invocation.uiText,
  };
  const summaryMessage: SkillTurnEnvelopeInput['summary'] = {
    role: 'assistant',
    content: summaryText,
    provenance: 'skill-result',
    uiText: summaryText,
  };
  const envelope: SkillTurnEnvelopeInput = {
    schemaVersion: 1,
    transactionId: invocation.skillRunId,
    invocation: invocationMessage,
    summary: summaryMessage,
    result: activity,
  };
  return {
    invocation: Object.freeze({ ...invocation, argv: Object.freeze([...invocation.argv]) }),
    definitionSourceId: definition.source.sourceId,
    definitionPackageHash: definition.packageHash,
    envelope,
    userMessage: createSkillUiMessage('user', invocation.skillRunId, invocation.uiText, activity.createdAt),
    assistantMessage: createSkillUiMessage('assistant', invocation.skillRunId, summaryText, activity.createdAt),
    providerMessages: [invocationMessage, summaryMessage],
    result,
  };
}

function skillResultSummary(name: string, result: SkillRunControllerResult): string {
  switch (result.status) {
    case 'completed':
      return result.summary;
    case 'failed':
      return `Skill ${name} failed: ${result.message} ${SKILL_SIDE_EFFECTS_NOTICE}`;
    case 'stopped':
      return `Skill ${name} stopped: ${result.reason} ${SKILL_SIDE_EFFECTS_NOTICE}`;
  }
}

function createSkillUiMessage(role: MessageRole, transactionId: string, text: string, createdAt: number): ChatMessage {
  return {
    id: `skill-${role === 'user' ? 'user' : 'assistant'}-${transactionId}`,
    role,
    parts: [{ type: 'text', text }],
    createdAt,
  };
}

function matchesPendingSkillTurn(
  pending: PendingSkillTurn,
  invocation: SkillInvocation,
  definition: SkillDefinition,
): boolean {
  return (
    pending.invocation.skillRunId === invocation.skillRunId &&
    matchesPendingSkillInvocation(pending, invocation, definition)
  );
}

function matchesPendingSkillInvocation(
  pending: PendingSkillTurn,
  invocation: SkillInvocation,
  definition: SkillDefinition,
): boolean {
  return (
    pending.invocation.name === invocation.name &&
    pending.invocation.sourceId === invocation.sourceId &&
    pending.invocation.packageHash === invocation.packageHash &&
    pending.invocation.providerContent === invocation.providerContent &&
    pending.invocation.uiText === invocation.uiText &&
    pending.invocation.rawArguments === invocation.rawArguments &&
    pending.invocation.trigger === invocation.trigger &&
    pending.invocation.parentRunId === invocation.parentRunId &&
    pending.invocation.argv.length === invocation.argv.length &&
    pending.invocation.argv.every((argument, index) => argument === invocation.argv[index]) &&
    pending.definitionSourceId === definition.source.sourceId &&
    pending.definitionPackageHash === definition.packageHash
  );
}

// ─── 辅助函数 ─────────────────────────────────────────────────────────

/**
 * 判断 provider_error 消息是否明确指示输入过长。
 * 与 ContextManager.classifySummaryError 使用相同的精确模式集，
 * 避免误匹配 "authentication token expired"、"invalid key length" 等无关错误。
 */
function isInputTooLongMessage(message: string): boolean {
  const normalized = message.replace(/[_-]+/g, ' ');
  return (
    /\bcontext\s+(?:window|length)\b/i.test(normalized) ||
    /\bprompt\s+(?:is\s+)?too\s+long\b/i.test(normalized) ||
    /\binput\s+(?:is\s+)?too\s+long\b/i.test(normalized) ||
    /\bmax(?:imum)?\b[^\r\n]{0,80}\btokens?\b/i.test(normalized) ||
    /\btokens?\s+limit\b/i.test(normalized)
  );
}

function toProviderMessage(message: ChatMessage): ProviderChatMessage {
  return {
    role: message.role,
    content: message.parts
      .filter((part): part is Extract<MessagePart, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
      .join(''),
  };
}

function cloneMessage(message: ChatMessage): ChatMessage {
  const cloned: ChatMessage = {
    ...message,
    parts: message.parts.map((part) => ({ ...part })),
  };

  if (message.meta !== undefined) {
    cloned.meta = { ...message.meta };
  }

  return cloned;
}

function formatAutoNoteInput(initialUserText: string, steers: readonly SteerGuidance[]): string {
  if (steers.length === 0) return initialUserText;
  return `${initialUserText}\n\n[本轮 Steer]\n${steers.map((steer, index) => `${index + 1}. ${steer.text}`).join('\n')}`;
}

function createEmptyRegistry(): ToolRegistry {
  return {
    list: () => [],
    get: () => undefined,
    getProviderDeclarations: () => [],
    filterByRisk: () => createEmptyRegistry(),
  };
}

function toChatSessionActivity(activity: SessionArchiveActivity): ChatSessionActivity {
  switch (activity.type) {
    case 'steer':
      return { id: activity.id, type: 'steer', text: activity.text, createdAt: activity.createdAt };
    case 'run.stopped':
      return {
        id: `stopped-${activity.runId}-${activity.createdAt}`,
        type: 'stopped',
        runId: activity.runId,
        createdAt: activity.createdAt,
      };
    case 'review.result':
      return {
        id: `review-${activity.reviewId}-${activity.createdAt}`,
        type: 'review',
        reviewId: activity.reviewId,
        summary: reviewSummary(activity.content),
        findingCount: reviewFindingCount(activity.content),
        createdAt: activity.createdAt,
      };
    case 'skill.activated':
    case 'skill.updated':
    case 'skill.deactivated':
    case 'skill.invalidated':
    case 'skill.run.started':
    case 'skill.run.interrupted':
    case 'skill.run.completed':
    case 'skill.run.failed':
    case 'skill.run.stopped':
      return {
        id: activity.recordId,
        type: 'skill',
        event: activity.type,
        name: activity.name,
        sourceId: activity.sourceId,
        packageHash: activity.packageHash,
        createdAt: activity.createdAt,
      };
  }
}

function toChatSkillRunActivity(activity: SkillRunCommittedActivity): ChatSessionActivity {
  return {
    id: activity.recordId,
    type: 'skill',
    event: activity.type,
    name: activity.name,
    sourceId: activity.sourceId,
    packageHash: activity.packageHash,
    createdAt: activity.createdAt,
  };
}

function toProviderUserMessage(message: ChatMessage): ProviderTextMessage {
  const providerMessage = toProviderMessage(message);
  if (providerMessage.role !== 'user') {
    throw new Error('Expected a user message for Provider submission.');
  }
  return providerMessage;
}

class SessionActivityCommitError extends Error {
  constructor(readonly status: Exclude<ArchiveCommitStatus, 'committed'>) {
    super(status === 'not_committed' ? 'Session activity was not committed.' : 'Session activity commit is uncertain.');
    this.name = 'SessionActivityCommitError';
  }
}

function isArchiveCommitResult(value: unknown): value is ArchiveCommitResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const status = (value as { status?: unknown }).status;
  return status === 'committed' || status === 'not_committed' || status === 'uncertain';
}

function reviewSummary(content: unknown): string {
  return typeof content === 'object' && content !== null && 'summary' in content && typeof content.summary === 'string'
    ? content.summary
    : 'Review completed.';
}

function reviewFindingCount(content: unknown): number {
  return typeof content === 'object' && content !== null && 'findings' in content && Array.isArray(content.findings)
    ? content.findings.length
    : 0;
}
