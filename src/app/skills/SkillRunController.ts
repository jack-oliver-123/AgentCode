import type {
  AgentControlDispatchContext,
  AgentLoopConfig,
  AgentLoopEvent,
  SkillRunEvent,
  SteerGuidance,
} from '../../agent/types.js';
import { DEFAULT_AGENT_LOOP_CONFIG } from '../../agent/types.js';
import { runAgentLoop } from '../../agent/AgentLoop.js';
import { createControlToolPort } from '../../agent/ControlToolPort.internal.js';
import type { ChatMessage, ChatModelProvider, ProviderEvent, ProviderRequest, ProviderTextMessage } from '../../providers/types.js';
import { AgentCodeError } from '../../shared/errors.js';
import { buildSystemPrompt, estimatePromptTokens } from '../../system-prompt/builder.js';
import type { PromptTokenEstimator } from '../../system-prompt/types.js';
import { createScopedToolRegistry } from '../../tools/scopedRegistry.js';
import type {
  ToolDefinition,
  ToolErrorCode,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolRegistry,
} from '../../tools/types.js';
import type { SkillTerminalArchiveActivity } from '../../session/archiveSchema.js';
import { ArchiveIoUncertainError } from '../../session/SessionArchive.js';
import { SkillHistoryBuilder } from './SkillHistoryBuilder.js';
import { SkillModelResolver } from './SkillModelResolver.js';
import { SkillPromptRenderer } from './SkillPromptRenderer.js';
import {
  SkillRunArchive,
  type SkillRunAppendResult,
  type SkillRunArchiveOpenOptions,
  type SkillRunArchiveRecovery,
  type SkillRunArchiveRecord,
} from './SkillRunArchive.js';
import { getResultSummaryTokenBudget, getSummaryInputTokenBudget } from './limits.js';
import type { SkillDefinition } from './types.js';

export interface SkillRunArchiveOperationPort {
  readonly operationId: string;
  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult>;
  finish(): void | Promise<void>;
}

export interface SkillRunArchivePort {
  readonly filePath: string;
  readonly state: 'open' | 'terminal' | 'archive_io_uncertain';
  readonly recovery?: SkillRunArchiveRecovery;
  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult>;
  finish(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult>;
  admitOperation(input: {
    readonly operationId: string;
    readonly abortController?: AbortController;
  }): Promise<
    | { readonly ok: true; readonly operation: SkillRunArchiveOperationPort }
    | { readonly ok: false; readonly reason: 'archive_limit' | 'archive_io_uncertain' }
  >;
}

export interface SkillRunControllerOptions {
  readonly provider: ChatModelProvider;
  readonly mainModel: string;
  readonly mainContextWindowTokens: number;
  readonly ordinaryToolRegistry: ToolRegistry;
  readonly createToolContext: (signal?: AbortSignal) => ToolExecutionContext;
  readonly workspaceRoot: string;
  readonly createArchive?: (
    input: Pick<SkillRunArchiveOpenOptions, 'skillRunId' | 'resume'>,
  ) => Promise<SkillRunArchivePort>;
  readonly agentLoopConfig?: Partial<AgentLoopConfig>;
  readonly thinking?: { readonly enabled: boolean; readonly budgetTokens?: number };
  readonly modelResolver?: SkillModelResolver;
  readonly resultTokenEstimator?: PromptTokenEstimator;
  readonly now?: () => number;
}

export interface SkillRunControllerRequest {
  readonly skillRunId: string;
  readonly definition: SkillDefinition;
  readonly parentMessages: readonly ChatMessage[];
  readonly invocation: ProviderTextMessage;
  readonly mode: 'default' | 'plan';
  readonly resume?: boolean;
  readonly signal?: AbortSignal;
  readonly consumeSteer?: () => readonly SteerGuidance[];
  readonly assertCanExecute?: () => void;
  readonly readSkillResource?: (input: {
    readonly path: string;
    readonly mode: 'content' | 'materialize';
    readonly assertCanExecute?: () => void;
  }) => Promise<SkillRunResourceResult>;
}

export type SkillRunResourceResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable: boolean };

export type SkillRunControllerResult =
  | {
      readonly status: 'completed';
      readonly summary: string;
      readonly fallback: boolean;
      readonly childArchiveRef: string;
      readonly activity: SkillTerminalArchiveActivity;
    }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly message: string;
      readonly childArchiveRef?: string;
      readonly activity?: SkillTerminalArchiveActivity;
    }
  | {
      readonly status: 'stopped';
      readonly reason: string;
      readonly childArchiveRef: string;
      readonly activity: SkillTerminalArchiveActivity;
    };

export interface SkillRunControllerPort {
  run(request: SkillRunControllerRequest): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined>;
}

export class ArchiveLimitError extends AgentCodeError {
  constructor() {
    super({ code: 'archive_limit', message: 'Child Skill archive capacity is exhausted.', retryable: false });
    this.name = 'ArchiveLimitError';
  }
}

async function commitArchiveRecord(
  append: (record: SkillRunArchiveRecord) => Promise<SkillRunAppendResult>,
  record: SkillRunArchiveRecord,
): Promise<Extract<SkillRunAppendResult, { readonly status: 'committed' }>> {
  let result = await append(record);
  if (result.status === 'not_committed') result = await append(record);
  if (result.status === 'uncertain') throw new ArchiveIoUncertainError();
  if (result.status === 'not_committed') {
    throw new Error('Child Skill archive record was not committed after retry.');
  }
  return result;
}

export class SkillRunController implements SkillRunControllerPort {
  readonly #provider: ChatModelProvider;
  readonly #mainModel: string;
  readonly #mainContextWindowTokens: number;
  readonly #ordinaryToolRegistry: ToolRegistry;
  readonly #createToolContext: (signal?: AbortSignal) => ToolExecutionContext;
  readonly #createArchive: (
    input: Pick<SkillRunArchiveOpenOptions, 'skillRunId' | 'resume'>,
  ) => Promise<SkillRunArchivePort>;
  readonly #config: AgentLoopConfig;
  readonly #thinking: { readonly enabled: boolean; readonly budgetTokens?: number };
  readonly #modelResolver: SkillModelResolver;
  readonly #resultTokenEstimator: PromptTokenEstimator | undefined;
  readonly #now: () => number;

  constructor(options: SkillRunControllerOptions) {
    this.#provider = options.provider;
    this.#mainModel = options.mainModel;
    this.#mainContextWindowTokens = options.mainContextWindowTokens;
    this.#ordinaryToolRegistry = options.ordinaryToolRegistry;
    this.#createToolContext = options.createToolContext;
    this.#createArchive =
      options.createArchive ??
      ((input) => SkillRunArchive.open({ ...input, workspaceRoot: options.workspaceRoot }));
    this.#config = { ...DEFAULT_AGENT_LOOP_CONFIG, ...options.agentLoopConfig };
    this.#thinking = options.thinking ?? { enabled: false };
    this.#modelResolver = options.modelResolver ?? new SkillModelResolver();
    this.#resultTokenEstimator = options.resultTokenEstimator;
    this.#now = options.now ?? Date.now;
  }

  async *run(
    request: SkillRunControllerRequest,
  ): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
    const childArchiveRef = `archive/${request.skillRunId}.jsonl`;
    if (request.definition.execution !== 'isolated') {
      return failed('skill_not_isolated', 'Skill does not use isolated execution.');
    }
    const model = this.#modelResolver.resolve({
      provider: this.#provider,
      mainModel: this.#mainModel,
      mainContextWindowTokens: this.#mainContextWindowTokens,
      ...(request.definition.model === undefined ? {} : { skillModel: request.definition.model }),
    });
    if (!request.resume && !model.ok) return failed(model.error.code, model.error.message);

    request.assertCanExecute?.();
    const archive = await this.#createArchive({
      skillRunId: request.skillRunId,
      ...(request.resume ? { resume: true } : {}),
    });
    if (request.resume && archive.recovery !== undefined && isRecoveredTerminal(archive.recovery)) {
      const recovered = recoverTerminal(request, archive.recovery, childArchiveRef, this.#now());
      yield recovered.event;
      return recovered.result;
    }
    if (!model.ok) return failed(model.error.code, model.error.message);

    const startedRecord = {
      type: 'started',
      skillRunId: request.skillRunId,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      at: this.#now(),
    };
    const interrupted = archive.recovery?.status === 'interrupted' ? archive.recovery : undefined;
    if (interrupted?.started !== undefined) {
      assertInterruptedIdentity(interrupted.started, request);
    }
    const started = await commitArchiveRecord(archive.append.bind(archive),
      interrupted?.started === undefined
        ? startedRecord
        : {
            type: 'resumed',
            skillRunId: request.skillRunId,
            name: request.definition.name,
            sourceId: request.definition.source.sourceId,
            packageHash: request.definition.packageHash,
            at: this.#now(),
          },
    );
    if (started.outcome !== 'appended') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive limit reached.');
    }
    yield {
      type: 'skill.run.started',
      skillRunId: request.skillRunId,
      name: request.definition.name,
      packageHash: request.definition.packageHash,
    };

    if (request.signal?.aborted) {
      return yield* this.#stop(request, archive, childArchiveRef, 'stopped before child Provider start');
    }

    const archivedProvider = new ArchiveAdmissionProvider(model.provider, archive, request.assertCanExecute);
    const history = await new SkillHistoryBuilder(archivedProvider).build({
      policy:
        request.definition.history === 'recent'
          ? { mode: 'recent', turns: request.definition.historyTurns! }
          : { mode: request.definition.history },
      parentMessages: request.parentMessages,
      invocation: request.invocation,
      modelId: model.modelId,
      contextWindowTokens: model.contextWindowTokens,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    if (!history.ok) {
      if (history.error.code === 'stopped') {
        return yield* this.#stop(request, archive, childArchiveRef, history.error.message);
      }
      return yield* this.#fail(request, archive, childArchiveRef, history.error.code, history.error.message);
    }
    const historyArchived = await commitArchiveRecord(archive.append.bind(archive), {
      type: 'history',
      mode: history.mode,
      messageCount: history.messages.length,
      at: this.#now(),
    });
    if (historyArchived.outcome !== 'appended') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive limit reached.');
    }
    yield {
      type: 'skill.run.history',
      skillRunId: request.skillRunId,
      mode: history.mode,
      messageCount: history.messages.length,
    };

    const renderer = new SkillPromptRenderer();
    const rendered = renderer.renderActiveSkills([request.definition], model.contextWindowTokens);
    if (!rendered.ok) {
      return yield* this.#fail(
        request,
        archive,
        childArchiveRef,
        rendered.error.code,
        'Isolated Skill system context exceeds its budget.',
      );
    }
    const prompt = buildSystemPrompt({
      mode: request.mode,
      turnIndex: 0,
      skills: { active: rendered.content },
    });
    const scoped = createScopedToolRegistry(this.#ordinaryToolRegistry, {
      mode: request.mode,
      visibleTools: request.definition.visibleTools,
    });
    const archivedRegistry = wrapRegistryWithArchive(scoped, archive, request.assertCanExecute);
    const controlPort = createChildControlPort(request);
    const providerDeclarations = [
      ...archivedRegistry.getProviderDeclarations(),
      ...controlPort.getProviderDeclarations(),
    ];
    let finalText: string | undefined;
    let loopError: { code: string; message: string } | undefined;
    for await (const event of runAgentLoop(
      {
        contextMessages: [...history.messages],
        userMessage: { ...request.invocation },
        mode: request.mode,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(request.consumeSteer === undefined ? {} : { consumeSteer: request.consumeSteer }),
      },
      {
        provider: archivedProvider,
        toolRegistry: archivedRegistry,
        createToolContext: this.#createToolContext,
        config: this.#config,
        model: model.modelId,
        thinking: this.#thinking,
        ...(request.assertCanExecute === undefined ? {} : { assertCanExecute: request.assertCanExecute }),
        resolveEnvironment: ({ iteration }) => ({
          runSnapshotId: request.skillRunId,
          iteration,
          model: model.modelId,
          system: prompt.system,
          ordinaryToolRegistry: archivedRegistry,
          controlToolPort: controlPort,
          providerDeclarations,
          skillExecutionModes: new Map(),
        }),
      },
    )) {
      const mapped = mapAgentEvent(event, request.skillRunId);
      if (mapped !== undefined) yield mapped;
      if (event.type === 'loop.completed') finalText = event.finalText;
      if (event.type === 'loop.failed') loopError = { code: event.error.code, message: event.error.message };
    }

    if (request.signal?.aborted) {
      return yield* this.#stop(request, archive, childArchiveRef, 'stopped during child run');
    }
    if (loopError !== undefined) {
      if (loopError.code === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
      return yield* this.#fail(request, archive, childArchiveRef, loopError.code, loopError.message);
    }
    if (archive.state === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
    if (finalText === undefined || archive.state !== 'open') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive limit reached.');
    }

    const summarized = await this.#summarizeResult(
      archivedProvider,
      model.modelId,
      model.contextWindowTokens,
      finalText,
      request.signal,
    );
    if (request.signal?.aborted) {
      return yield* this.#stop(request, archive, childArchiveRef, 'stopped during child result summary');
    }
    if (summarized.summarizing) {
      yield { type: 'skill.run.summarizing', skillRunId: request.skillRunId };
    }
    const activity: SkillTerminalArchiveActivity = {
      type: 'skill.run.completed',
      recordId: `skill-run-terminal-${request.skillRunId}`,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      skillRunId: request.skillRunId,
      childArchiveRef,
      summary: summarized.summary,
      fallback: summarized.fallback,
      createdAt: this.#now(),
    };
    const terminal = await commitArchiveRecord(archive.finish.bind(archive), { ...activity, type: 'completed' });
    if (terminal.outcome !== 'appended') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive terminal could not be written.');
    }
    yield {
      type: 'skill.run.completed',
      skillRunId: request.skillRunId,
      name: request.definition.name,
      summary: summarized.summary,
      fallback: summarized.fallback,
    };
    return {
      status: 'completed',
      summary: summarized.summary,
      fallback: summarized.fallback,
      childArchiveRef,
      activity,
    };
  }

  async *#fail(
    request: SkillRunControllerRequest,
    archive: SkillRunArchivePort,
    childArchiveRef: string,
    code: string,
    message: string,
  ): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
    if (code === 'archive_limit' || archive.state === 'terminal') {
      return yield* this.#archiveLimit(request, childArchiveRef, message);
    }
    const activity: SkillTerminalArchiveActivity = {
      type: 'skill.run.failed',
      recordId: `skill-run-terminal-${request.skillRunId}`,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      skillRunId: request.skillRunId,
      childArchiveRef,
      reason: message,
      createdAt: this.#now(),
    };
    const terminal = await commitArchiveRecord(archive.finish.bind(archive), { ...activity, type: 'failed', code });
    if (terminal.outcome !== 'appended') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive failure terminal could not be written.');
    }
    yield { type: 'skill.run.failed', skillRunId: request.skillRunId, name: request.definition.name, code, message };
    return { status: 'failed', code, message, childArchiveRef, activity };
  }

  async *#stop(
    request: SkillRunControllerRequest,
    archive: SkillRunArchivePort,
    childArchiveRef: string,
    reason: string,
  ): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
    const activity: SkillTerminalArchiveActivity = {
      type: 'skill.run.stopped',
      recordId: `skill-run-terminal-${request.skillRunId}`,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      skillRunId: request.skillRunId,
      childArchiveRef,
      reason,
      createdAt: this.#now(),
    };
    const terminal = await commitArchiveRecord(archive.finish.bind(archive), { ...activity, type: 'stopped' });
    if (terminal.outcome !== 'appended') {
      return yield* this.#archiveLimit(request, childArchiveRef, 'Child archive stop terminal could not be written.');
    }
    yield { type: 'skill.run.stopped', skillRunId: request.skillRunId, name: request.definition.name, reason };
    return { status: 'stopped', reason, childArchiveRef, activity };
  }

  async *#archiveLimit(
    request: SkillRunControllerRequest,
    childArchiveRef: string,
    message: string,
  ): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
    const activity = createFailureActivity(request, childArchiveRef, message, this.#now());
    yield {
      type: 'skill.run.failed',
      skillRunId: request.skillRunId,
      name: request.definition.name,
      code: 'archive_limit',
      message,
    };
    return failed('archive_limit', message, childArchiveRef, activity);
  }

  async #summarizeResult(
    provider: ChatModelProvider,
    modelId: string,
    contextWindowTokens: number,
    finalText: string,
    signal: AbortSignal | undefined,
  ): Promise<{ summary: string; fallback: boolean; summarizing: boolean }> {
    const budget = getResultSummaryTokenBudget(contextWindowTokens);
    if (estimatePromptTokens(finalText, this.#resultTokenEstimator) <= budget) {
      return { summary: finalText, fallback: false, summarizing: false };
    }
    let summary = '';
    let completed = false;
    const summaryInput = truncateToTokenBudget(
      finalText,
      getSummaryInputTokenBudget(contextWindowTokens),
      this.#resultTokenEstimator,
    );
    try {
      for await (const event of provider.stream({
        model: modelId,
        system: 'Summarize the child Skill result faithfully and concisely. Do not call tools.',
        messages: [{ role: 'user', content: summaryInput }],
        thinking: { enabled: false },
        tools: [],
        toolChoice: 'none',
        ...(signal === undefined ? {} : { signal }),
      })) {
        if (event.type === 'content.delta') summary += event.delta;
        if (event.type === 'response.complete') {
          completed = true;
          break;
        }
        if (event.type === 'response.error') break;
      }
    } catch {
      // Fall through to bounded text fallback.
    }
    if (completed && summary.length > 0 && estimatePromptTokens(summary, this.#resultTokenEstimator) <= budget) {
      return { summary, fallback: false, summarizing: true };
    }
    return {
      summary: truncateToTokenBudget(finalText, budget, this.#resultTokenEstimator),
      fallback: true,
      summarizing: true,
    };
  }
}

class ArchiveAdmissionProvider implements ChatModelProvider {
  readonly protocol;
  readonly supportsExtendedThinking;
  #sequence = 0;

  constructor(
    private readonly base: ChatModelProvider,
    private readonly archive: SkillRunArchivePort,
    private readonly assertCanExecute?: () => void,
  ) {
    this.protocol = base.protocol;
    this.supportsExtendedThinking = base.supportsExtendedThinking;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.assertCanExecute?.();
    const abortController = new AbortController();
    const admission = await this.archive.admitOperation({
      operationId: `provider-${++this.#sequence}`,
      abortController,
    });
    if (!admission.ok) {
      if (admission.reason === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
      yield { type: 'response.error', error: new ArchiveLimitError().publicError };
      return;
    }
    this.assertCanExecute?.();
    const operation = admission.operation;
    const signal = request.signal === undefined
      ? abortController.signal
      : AbortSignal.any([request.signal, abortController.signal]);
    try {
      for await (const event of this.base.stream({ ...request, signal })) {
        const archived = await commitArchiveRecord(operation.append.bind(operation), providerEventRecord(event));
        if (archived.outcome !== 'appended') {
          yield { type: 'response.error', error: new ArchiveLimitError().publicError };
          return;
        }
        yield event;
      }
    } finally {
      await finishArchiveOperation(operation, this.archive);
    }
  }
}

function wrapRegistryWithArchive(
  registry: ToolRegistry,
  archive: SkillRunArchivePort,
  assertCanExecute?: () => void,
): ToolRegistry {
  const definitions = registry.list().map((definition) => wrapTool(definition, archive, assertCanExecute));
  const map = new Map(definitions.map((definition) => [definition.name, definition]));
  return {
    list: () => definitions,
    get: (name) => map.get(name),
    getProviderDeclarations: () => definitions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    filterByRisk: (risks) => {
      const allowed = new Set(risks);
      return wrapRegistryWithArchive(
        {
          list: () => registry.list().filter((definition) => allowed.has(definition.risk)),
          get: (name) => {
            const definition = registry.get(name);
            return definition !== undefined && allowed.has(definition.risk) ? definition : undefined;
          },
          getProviderDeclarations: () => registry.getProviderDeclarations().filter(({ name }) => {
            const definition = registry.get(name);
            return definition !== undefined && allowed.has(definition.risk);
          }),
          filterByRisk: registry.filterByRisk.bind(registry),
        },
        archive,
        assertCanExecute,
      );
    },
  };
}

function wrapTool(
  definition: ToolDefinition,
  archive: SkillRunArchivePort,
  assertCanExecute?: () => void,
): ToolDefinition {
  return {
    ...definition,
    execute: async (input: unknown, context: ToolExecutionContext): Promise<ToolExecutionResult> => {
      assertCanExecute?.();
      const admission = await archive.admitOperation({ operationId: `tool-${definition.name}-${Date.now()}` });
      if (!admission.ok) {
        if (admission.reason === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
        throw new ArchiveLimitError();
      }
      try {
        assertCanExecute?.();
        const result = await definition.execute(input, context);
        const archived = await commitArchiveRecord(admission.operation.append.bind(admission.operation), {
          type: 'tool.operation.completed',
          toolName: definition.name,
          ok: result.ok,
          ...(!result.ok ? { errorCode: result.error.code } : {}),
        });
        if (archived.outcome !== 'appended') throw new ArchiveLimitError();
        return result;
      } finally {
        await finishArchiveOperation(admission.operation, archive);
      }
    },
  };
}

async function finishArchiveOperation(
  operation: SkillRunArchiveOperationPort,
  archive: SkillRunArchivePort,
): Promise<void> {
  try {
    await operation.finish();
  } catch (error) {
    if (archive.state === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
    throw error;
  }
  if (archive.state === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
}

function createChildControlPort(request: SkillRunControllerRequest) {
  const empty: readonly AgentLoopEvent[] = Object.freeze([]);
  return createControlToolPort<AgentControlDispatchContext, AgentLoopEvent>({
    activateSkill: async function* (call) {
      yield* empty;
      return toolFailure(call.name, 'nested_skill_not_supported', 'Nested Skill activation is not supported.');
    },
    readSkillResource: async function* (call, context) {
      yield* empty;
      if (call.input.name !== request.definition.name) {
        return toolFailure(call.name, 'skill_not_active', 'Only the current isolated Skill resource is available.');
      }
      if (request.readSkillResource === undefined) {
        return toolFailure(call.name, 'skill_resource_unavailable', 'Child resource service is unavailable.');
      }
      const result = await request.readSkillResource({
        path: call.input.path,
        mode: call.input.mode,
        ...(context.assertCanExecute === undefined ? {} : { assertCanExecute: context.assertCanExecute }),
      });
      return result.ok
        ? toolSuccess(call.name, result.data)
        : toolFailure(call.name, toToolErrorCode(result.code), result.message, result.retryable);
    },
  });
}

function mapAgentEvent(event: AgentLoopEvent, skillRunId: string): SkillRunEvent | undefined {
  switch (event.type) {
    case 'iteration.start':
      return { type: 'skill.run.iteration', skillRunId, iteration: event.iteration };
    case 'text.delta':
      return { type: 'skill.run.text', skillRunId, delta: event.delta };
    case 'thinking.delta':
      return { type: 'skill.run.thinking', skillRunId, delta: event.delta };
    case 'tool_call.start':
      return { type: 'skill.run.tool', skillRunId, toolName: event.call.name, phase: 'started' };
    case 'tool_call.result':
      return { type: 'skill.run.tool', skillRunId, toolName: event.call.name, phase: 'completed', isError: !event.result.ok };
    case 'loop.retrying':
      return { type: 'skill.run.retry', skillRunId, attempt: event.attempt, maxRetries: event.maxRetries, delayMs: event.delayMs };
    case 'token.usage':
      return {
        type: 'skill.run.token',
        skillRunId,
        promptTokens: event.totalPromptTokens,
        completionTokens: event.totalCompletionTokens,
      };
    default:
      return undefined;
  }
}

function providerEventRecord(event: ProviderEvent): SkillRunArchiveRecord {
  switch (event.type) {
    case 'content.delta':
    case 'thinking.delta':
      return { type: `provider.${event.type}`, delta: event.delta };
    case 'tool.call':
      return { type: 'provider.tool.call', id: event.call.id, name: event.call.name };
    case 'response.error':
      return { type: 'provider.error', code: event.error.code, message: event.error.message };
    case 'response.usage':
      return { type: 'provider.usage', usage: event.usage };
    default:
      return { type: `provider.${event.type}` };
  }
}

function truncateToTokenBudget(
  value: string,
  budget: number,
  estimator: PromptTokenEstimator | undefined,
): string {
  const codePoints = [...value];
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = codePoints.slice(0, middle).join('');
    if (estimatePromptTokens(candidate, estimator) <= budget) low = middle;
    else high = middle - 1;
  }
  return codePoints.slice(0, low).join('');
}

function toolSuccess(toolName: string, data: unknown): ToolExecutionResult {
  return { ok: true, toolName, data, meta: { durationMs: 0, timedOut: false } };
}

function toolFailure(
  toolName: string,
  code: ToolErrorCode,
  message: string,
  retryable = false,
): ToolExecutionResult {
  return { ok: false, toolName, error: { code, message, retryable }, meta: { durationMs: 0, timedOut: false } };
}

function toToolErrorCode(code: string): ToolErrorCode {
  switch (code) {
    case 'skill_not_active':
    case 'skill_resource_unavailable':
    case 'invalid_resource_path':
    case 'skill_resource_not_found':
    case 'skill_resource_not_file':
    case 'stale_skill_package':
    case 'stale_skill_resource':
    case 'materialization_required':
    case 'materialization_unavailable':
    case 'materialization_failed':
      return code;
    default:
      return 'tool_internal_error';
  }
}

type RecoveredTerminal = Extract<
  SkillRunArchiveRecovery,
  { readonly status: 'completed' | 'failed' | 'stopped' | 'archive_limit' }
>;

function isRecoveredTerminal(recovery: SkillRunArchiveRecovery): recovery is RecoveredTerminal {
  return recovery.status !== 'new' && recovery.status !== 'interrupted';
}

function assertInterruptedIdentity(
  started: SkillRunArchiveRecord,
  request: SkillRunControllerRequest,
): void {
  if (
    started.type !== 'started' ||
    started['skillRunId'] !== request.skillRunId ||
    started['name'] !== request.definition.name ||
    started['sourceId'] !== request.definition.source.sourceId ||
    started['packageHash'] !== request.definition.packageHash
  ) {
    throw new Error('Interrupted child archive identity does not match the queued Skill.');
  }
}

function recoverTerminal(
  request: SkillRunControllerRequest,
  recovery: RecoveredTerminal,
  childArchiveRef: string,
  now: number,
): {
  readonly event: Extract<
    SkillRunEvent,
    { readonly type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
  >;
  readonly result: SkillRunControllerResult;
} {
  if (recovery.status === 'archive_limit') {
    const message = 'Child Skill archive capacity is exhausted.';
    const activity = createFailureActivity(request, childArchiveRef, message, now);
    return {
      event: {
        type: 'skill.run.failed',
        skillRunId: request.skillRunId,
        name: request.definition.name,
        code: 'archive_limit',
        message,
      },
      result: failed('archive_limit', message, childArchiveRef, activity),
    };
  }

  const identity = recoveredTerminalIdentity(recovery.terminal, request, childArchiveRef);
  if (recovery.status === 'completed') {
    const summary = recovery.terminal['summary'];
    const fallback = recovery.terminal['fallback'];
    if (typeof summary !== 'string' || typeof fallback !== 'boolean') {
      throw new Error('Completed child archive terminal is invalid.');
    }
    const activity: SkillTerminalArchiveActivity = {
      type: 'skill.run.completed',
      ...identity,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      skillRunId: request.skillRunId,
      childArchiveRef,
      summary,
      fallback,
    };
    return {
      event: {
        type: 'skill.run.completed',
        skillRunId: request.skillRunId,
        name: request.definition.name,
        summary,
        fallback,
      },
      result: { status: 'completed', summary, fallback, childArchiveRef, activity },
    };
  }

  const reason = recovery.terminal['reason'];
  if (typeof reason !== 'string') throw new Error('Child archive terminal reason is invalid.');
  if (recovery.status === 'stopped') {
    const activity: SkillTerminalArchiveActivity = {
      type: 'skill.run.stopped',
      ...identity,
      name: request.definition.name,
      sourceId: request.definition.source.sourceId,
      packageHash: request.definition.packageHash,
      skillRunId: request.skillRunId,
      childArchiveRef,
      reason,
    };
    return {
      event: {
        type: 'skill.run.stopped',
        skillRunId: request.skillRunId,
        name: request.definition.name,
        reason,
      },
      result: { status: 'stopped', reason, childArchiveRef, activity },
    };
  }

  const code = recovery.terminal['code'];
  if (typeof code !== 'string') throw new Error('Failed child archive terminal code is invalid.');
  const activity: SkillTerminalArchiveActivity = {
    type: 'skill.run.failed',
    ...identity,
    name: request.definition.name,
    sourceId: request.definition.source.sourceId,
    packageHash: request.definition.packageHash,
    skillRunId: request.skillRunId,
    childArchiveRef,
    reason,
  };
  return {
    event: {
      type: 'skill.run.failed',
      skillRunId: request.skillRunId,
      name: request.definition.name,
      code,
      message: reason,
    },
    result: { status: 'failed', code, message: reason, childArchiveRef, activity },
  };
}

function recoveredTerminalIdentity(
  terminal: SkillRunArchiveRecord,
  request: SkillRunControllerRequest,
  childArchiveRef: string,
): { readonly recordId: string; readonly createdAt: number } {
  const recordId = terminal['recordId'];
  const createdAt = terminal['createdAt'];
  if (
    typeof recordId !== 'string' ||
    recordId.length === 0 ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    terminal['skillRunId'] !== request.skillRunId ||
    terminal['name'] !== request.definition.name ||
    terminal['sourceId'] !== request.definition.source.sourceId ||
    terminal['packageHash'] !== request.definition.packageHash ||
    terminal['childArchiveRef'] !== childArchiveRef
  ) {
    throw new Error('Child archive terminal identity does not match the queued Skill.');
  }
  return { recordId, createdAt };
}

function createFailureActivity(
  request: SkillRunControllerRequest,
  childArchiveRef: string,
  reason: string,
  createdAt: number,
): SkillTerminalArchiveActivity {
  return {
    type: 'skill.run.failed',
    recordId: `skill-run-terminal-${request.skillRunId}`,
    name: request.definition.name,
    sourceId: request.definition.source.sourceId,
    packageHash: request.definition.packageHash,
    skillRunId: request.skillRunId,
    childArchiveRef,
    reason,
    createdAt,
  };
}

function failed(
  code: string,
  message: string,
  childArchiveRef?: string,
  activity?: SkillTerminalArchiveActivity,
): SkillRunControllerResult {
  return {
    status: 'failed',
    code,
    message,
    ...(childArchiveRef === undefined ? {} : { childArchiveRef }),
    ...(activity === undefined ? {} : { activity }),
  };
}
