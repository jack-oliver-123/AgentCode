import { createHash } from 'node:crypto';

import type { ControlToolHandlers, ControlToolPort } from '../../agent/ControlToolRegistry.js';
import { createControlToolPort } from '../../agent/ControlToolPort.internal.js';
import type {
  AgentControlDispatchContext,
  AgentLoopEnvironment,
  AgentLoopEvent,
  SkillRunEvent,
} from '../../agent/types.js';
import type { ChatMessage, ProviderTextMessage } from '../../providers/types.js';
import type { SystemPromptModule } from '../../system-prompt/types.js';
import type { ToolErrorCode, ToolExecutionResult, ToolRegistry } from '../../tools/types.js';
import {
  ArchiveIoUncertainError,
  type ArchiveCommitResult,
  type SessionArchivePort,
} from '../../session/SessionArchive.js';
import { AgentCodeError } from '../../shared/errors.js';
import type {
  SessionArchiveActivity,
  SkillSessionArchiveActivity,
  SkillTerminalArchiveActivity,
} from '../../session/archiveSchema.js';
import {
  captureRunSkillSnapshot,
  resolveRunSkillEnvironment,
  type RunSkillSnapshot,
  type RunSkillSystemPromptInput,
} from './RunSkillSnapshot.js';
import type {
  SkillPackageReaderPort,
  SkillResourceError,
  SkillResourceReadResult,
} from './SkillPackageReader.js';
import type { SkillPrivateStore } from './SkillPrivateStore.js';
import { SkillPromptRenderer } from './SkillPromptRenderer.js';
import { createSkillControlHandlers } from './skillControlHandlers.js';
import type { SkillRunControllerPort, SkillRunControllerResult } from './SkillRunController.js';
import { SKILL_LIMITS } from './limits.js';
import type {
  SkillCatalogSnapshot,
  SkillDefinition,
  SkillInvocation,
  SkillPackageSnapshot,
  SkillSessionActiveItem,
  SkillSessionSnapshot,
} from './types.js';

export interface SkillSessionRuntimeOptions {
  readonly sessionId: string;
  readonly archive: SessionArchivePort;
  readonly getCatalogSnapshot: () => SkillCatalogSnapshot;
  readonly packageReader?: SkillPackageReaderPort;
  readonly privateStore?: SkillPrivateStore;
  readonly restoredActivities?: readonly SessionArchiveActivity[];
  readonly now?: () => number;
  readonly promptRenderer?: SkillPromptRenderer;
  readonly skillRunController?: SkillRunControllerPort;
}

export interface BeginTopLevelSkillRunInput {
  readonly runId: string;
  readonly catalog?: SkillCatalogSnapshot;
  readonly mode: 'default' | 'plan';
  readonly ordinaryToolRegistry: ToolRegistry;
  readonly modelContextTokens: number;
}

export interface ResolveSkillRunEnvironmentInput {
  readonly runId: string;
  readonly iteration: number;
  readonly model: string;
  readonly modelContextTokens: number;
  readonly systemPromptInput: RunSkillSystemPromptInput;
  readonly systemPromptRegistry?: SystemPromptModule[];
  readonly onSystemEstimate?: (estimatedTokens: number) => void;
}

export type ActivateSharedResult =
  | {
      readonly status: 'activated' | 'already_active';
      readonly active: SkillSessionActiveItem;
      readonly recordId?: string;
    }
  | { readonly status: 'not_committed' | 'uncertain'; readonly recordId: string }
  | {
      readonly status: 'rejected';
      readonly code: 'skill_not_found' | 'skill_not_shared' | 'stale_skill_definition' | 'active_skill_budget_exceeded';
      readonly message: string;
    };

export interface ActivateSharedInput {
  readonly runId: string;
  readonly name: string;
  readonly operationId: string;
  readonly assertCanExecute?: () => void;
}

export type DeactivateSharedResult =
  | { readonly status: 'deactivated' | 'already_inactive'; readonly name: string; readonly recordId?: string }
  | { readonly status: 'not_committed' | 'uncertain'; readonly name: string; readonly recordId: string };

export type SkillResourceControlResult =
  | {
      readonly ok: true;
      readonly data:
        | {
            readonly kind: 'content';
            readonly content: string;
            readonly encoding: 'utf-8';
            readonly size: number;
            readonly resourceHash: string;
            readonly packageHash: string;
          }
        | Awaited<ReturnType<SkillPrivateStore['materialize']>>;
    }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable: boolean };

interface RunState {
  readonly snapshot: RunSkillSnapshot;
  readonly modelContextTokens: number;
  activeShared: readonly SkillSessionActiveItem[];
}

type ModelIsolatedTerminalEvent = Extract<
  SkillRunEvent,
  { type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
>;

interface PendingModelIsolatedRun {
  readonly parentRunId: string;
  readonly invocationFingerprint: string;
  readonly started: Extract<SkillSessionArchiveActivity, { type: 'skill.run.started' }>;
  terminal?: {
    readonly activity: SkillTerminalArchiveActivity;
    readonly event: ModelIsolatedTerminalEvent;
    readonly result: ToolExecutionResult;
  };
}

export interface BeginExplicitSkillChildInput {
  readonly skillRunId: string;
  readonly name: string;
  readonly packageHash: string;
}

export interface SkillSessionRuntimePort {
  assertExecutionReady(): void;
  beginTopLevelRun(input: BeginTopLevelSkillRunInput): Promise<RunSkillSnapshot>;
  endTopLevelRun(runId: string): void;
  beginExplicitChild(input: BeginExplicitSkillChildInput): void;
  endExplicitChild(skillRunId: string): void;
  resolveEnvironment(input: ResolveSkillRunEnvironmentInput): AgentLoopEnvironment;
  readonly snapshot: SkillSessionSnapshot;
}

export class SkillSessionTransitionError extends AgentCodeError {
  readonly code = 'skill_persistence_not_committed';

  constructor(message: string) {
    super({ code: 'skill_persistence_not_committed', message, retryable: true });
    this.name = 'SkillSessionTransitionError';
  }
}

export class SkillSessionRuntime {
  readonly #sessionId: string;
  readonly #archive: SessionArchivePort;
  readonly #getCatalogSnapshot: () => SkillCatalogSnapshot;
  readonly #packageReader: SkillPackageReaderPort | undefined;
  readonly #privateStore: SkillPrivateStore | undefined;
  readonly #now: () => number;
  readonly #renderer: SkillPromptRenderer;
  readonly #skillRunController: SkillRunControllerPort | undefined;
  readonly #active = new Map<string, SkillSessionActiveItem>();
  readonly #runs = new Map<string, RunState>();
  readonly #pendingModelIsolatedRuns = new Map<string, PendingModelIsolatedRun>();
  readonly #controlToolPort: ControlToolPort<AgentControlDispatchContext, AgentLoopEvent>;
  #activeChild: SkillSessionSnapshot['activeChild'];
  #lastUsedOrder = 0;
  #generation = 0;
  #fault = false;
  #pending: Promise<void> = Promise.resolve();

  constructor(options: SkillSessionRuntimeOptions) {
    if (options.sessionId.length === 0) throw new Error('sessionId must not be empty.');
    if (options.archive.appendActivity === undefined || options.archive.reconcile === undefined) {
      throw new Error('SkillSessionRuntime requires a strict session archive port.');
    }
    this.#sessionId = options.sessionId;
    this.#archive = options.archive;
    this.#getCatalogSnapshot = options.getCatalogSnapshot;
    this.#packageReader = options.packageReader;
    this.#privateStore = options.privateStore;
    this.#now = options.now ?? Date.now;
    this.#renderer = options.promptRenderer ?? new SkillPromptRenderer();
    this.#skillRunController = options.skillRunController;
    this.#restore(options.restoredActivities ?? []);
    this.#controlToolPort = createControlToolPort(
      createSkillControlHandlers({
        runtime: this,
        ...(this.#skillRunController === undefined
          ? {}
          : { runIsolated: (call, context) => this.#runIsolated(call, context) }),
      }),
    );
  }

  get snapshot(): SkillSessionSnapshot {
    return freezeSessionSnapshot({
      sessionId: this.#sessionId,
      activeShared: this.#orderedActive(),
      lastUsedOrder: this.#lastUsedOrder,
      ...(this.#activeChild === undefined ? {} : { activeChild: { ...this.#activeChild } }),
      generation: this.#generation,
      ...(this.#fault ? { fault: 'archive_io_uncertain' as const } : {}),
    });
  }

  get controlToolPort(): ControlToolPort<AgentControlDispatchContext, AgentLoopEvent> {
    return this.#controlToolPort;
  }

  assertExecutionReady(): void {
    if (this.#fault) throw new ArchiveIoUncertainError();
    this.#archive.assertReady?.();
  }

  reconcileArchive(): Promise<ArchiveCommitResult> {
    return this.#serialize(async () => {
      const result = await this.#archive.reconcile!();
      assertCommitResult(result);
      this.#fault = result.status === 'uncertain';
      if (this.#fault) throw new ArchiveIoUncertainError();
      return result;
    });
  }

  beginTopLevelRun(input: BeginTopLevelSkillRunInput): Promise<RunSkillSnapshot> {
    return this.#serialize(async () => {
      this.assertExecutionReady();
      if (this.#runs.has(input.runId)) throw new Error(`Top-level run "${input.runId}" already exists.`);
      const catalog = input.catalog ?? this.#getCatalogSnapshot();
      await this.#reconcileCatalog(catalog, input.modelContextTokens);
      this.assertExecutionReady();
      const snapshot = captureRunSkillSnapshot({
        runId: input.runId,
        catalog,
        activeShared: this.#orderedActive(),
        mode: input.mode,
        ordinaryToolRegistry: input.ordinaryToolRegistry,
      });
      this.#runs.set(input.runId, {
        snapshot,
        modelContextTokens: input.modelContextTokens,
        activeShared: this.#orderedActive(),
      });
      return snapshot;
    });
  }

  endTopLevelRun(runId: string): void {
    this.#runs.delete(runId);
    for (const [skillRunId, pending] of this.#pendingModelIsolatedRuns) {
      if (pending.parentRunId === runId && pending.terminal === undefined) {
        this.#pendingModelIsolatedRuns.delete(skillRunId);
      }
    }
  }

  beginExplicitChild(input: BeginExplicitSkillChildInput): void {
    this.assertExecutionReady();
    if (this.#activeChild !== undefined) {
      throw new Error('Another isolated Skill is already active.');
    }
    this.#activeChild = Object.freeze({ ...input });
    this.#generation++;
  }

  endExplicitChild(skillRunId: string): void {
    if (this.#activeChild?.skillRunId !== skillRunId) return;
    this.#activeChild = undefined;
    this.#generation++;
  }

  resolveEnvironment(input: ResolveSkillRunEnvironmentInput): AgentLoopEnvironment {
    this.assertExecutionReady();
    const run = this.#requireRun(input.runId);
    return resolveRunSkillEnvironment({
      snapshot: run.snapshot,
      iteration: input.iteration,
      activeShared: run.activeShared,
      controlToolPort: this.#controlToolPort,
      model: input.model,
      modelContextTokens: input.modelContextTokens,
      systemPromptInput: input.systemPromptInput,
      ...(input.systemPromptRegistry === undefined ? {} : { systemPromptRegistry: input.systemPromptRegistry }),
      ...(input.onSystemEstimate === undefined ? {} : { onSystemEstimate: input.onSystemEstimate }),
    });
  }

  getRunDefinition(runId: string, name: string): SkillDefinition | undefined {
    return this.#runs.get(runId)?.snapshot.packagesByName.get(name);
  }

  prepareModelInvocationBinding(input: {
    readonly runId: string;
    readonly name: string;
    readonly messages: readonly ChatMessage[];
  }):
    | {
        readonly ok: true;
        readonly message: ProviderTextMessage;
        readonly fingerprint: string;
      }
    | {
        readonly ok: false;
        readonly code: 'skill_not_found' | 'skill_request_unavailable' | 'skill_arguments_too_large';
        readonly message: string;
      } {
    const definition = this.getRunDefinition(input.runId, input.name);
    if (definition === undefined) {
      return {
        ok: false,
        code: 'skill_not_found',
        message: `Skill "${input.name}" is not in the pinned run catalog.`,
      };
    }
    const currentRequest = [...input.messages]
      .reverse()
      .find(
        (message): message is ProviderTextMessage & { readonly role: 'user' } =>
          message.role === 'user' && message.provenance !== 'steer',
      );
    if (currentRequest === undefined || currentRequest.provenance !== undefined) {
      return {
        ok: false,
        code: 'skill_request_unavailable',
        message: 'The current user request is unavailable for Skill invocation binding.',
      };
    }
    const binding = this.#renderer.renderInvocationBinding({
      definition,
      rawArguments: currentRequest.content,
      argv: [],
      trigger: 'model',
    });
    if (!binding.ok) {
      return {
        ok: false,
        code: 'skill_arguments_too_large',
        message: 'The current user request exceeds the Skill invocation argument limit.',
      };
    }
    const message: ProviderTextMessage = Object.freeze({
      role: 'user',
      content: binding.content,
      provenance: 'skill-invocation',
      uiText: `Skill ${definition.name}`,
    });
    return Object.freeze({
      ok: true,
      message,
      fingerprint: createHash('sha256').update(binding.content, 'utf8').digest('hex'),
    });
  }

  getActiveRunDefinition(runId: string, name: string): SkillDefinition | undefined {
    const run = this.#runs.get(runId);
    if (run === undefined || !run.activeShared.some((active) => active.name === name)) return undefined;
    return run.snapshot.packagesByName.get(name);
  }

  activateShared(input: ActivateSharedInput): Promise<ActivateSharedResult> {
    return this.#serialize(async () => {
      this.assertExecutionReady();
      const run = this.#requireRun(input.runId);
      const definition = run.snapshot.packagesByName.get(input.name);
      if (definition === undefined) {
        return rejected('skill_not_found', `Skill "${input.name}" is not in the pinned run catalog.`);
      }
      if (definition.execution !== 'shared') {
        return rejected('skill_not_shared', `Skill "${input.name}" does not use shared execution.`);
      }
      const current = this.#active.get(input.name);
      if (current !== undefined) {
        if (current.sourceId !== definition.source.sourceId || current.packageHash !== definition.packageHash) {
          return rejected('stale_skill_definition', `Skill "${input.name}" does not match the session state.`);
        }
        const active = this.#touch(current);
        this.#active.set(input.name, active);
        this.#refreshRuns();
        return { status: 'already_active', active };
      }

      const candidate = [...run.activeShared, activeFromDefinition(definition, this.#now(), this.#lastUsedOrder + 1)];
      const rendered = this.#renderer.renderActiveSkills(
        candidate.map(({ name }) => run.snapshot.packagesByName.get(name)!),
        run.modelContextTokens,
      );
      if (!rendered.ok) {
        return rejected(
          rendered.error.code === 'active_skill_budget_exceeded'
            ? 'active_skill_budget_exceeded'
            : 'stale_skill_definition',
          'Activating this Skill would exceed the active Skill context budget.',
        );
      }

      const createdAt = this.#now();
      const recordId = stableRecordId(this.#sessionId, 'activate', input.operationId, input.name);
      const activity: SkillSessionArchiveActivity = {
        type: 'skill.activated',
        recordId,
        name: definition.name,
        sourceId: definition.source.sourceId,
        packageHash: definition.packageHash,
        createdAt,
      };
      const status = await this.#persist(activity, input.assertCanExecute);
      if (status !== 'committed') return { status, recordId };

      const active = activeFromDefinition(definition, createdAt, ++this.#lastUsedOrder);
      this.#active.set(definition.name, active);
      this.#generation++;
      this.#refreshRuns();
      return { status: 'activated', active, recordId };
    });
  }

  async prepareSharedInvocation(
    input: ActivateSharedInput & {
      readonly rawArguments: string;
      readonly argv: readonly string[];
      readonly uiText: string;
      readonly trigger?: 'user' | 'model';
    },
  ): Promise<ActivateSharedResult | { readonly status: 'prepared'; readonly invocation: SkillInvocation }> {
    const candidate = this.getRunDefinition(input.runId, input.name);
    const candidateBinding =
      candidate?.execution === 'shared'
        ? this.#renderer.renderInvocationBinding({
            definition: candidate,
            rawArguments: input.rawArguments,
            argv: input.argv,
            trigger: input.trigger ?? 'user',
          })
        : undefined;
    if (candidateBinding !== undefined && !candidateBinding.ok) {
      return rejected('active_skill_budget_exceeded', 'Skill invocation arguments exceed the configured limit.');
    }
    const activated = await this.activateShared(input);
    if (activated.status !== 'activated' && activated.status !== 'already_active') return activated;
    const definition = this.getActiveRunDefinition(input.runId, input.name)!;
    const binding =
      candidateBinding ??
      this.#renderer.renderInvocationBinding({
        definition,
        rawArguments: input.rawArguments,
        argv: input.argv,
        trigger: input.trigger ?? 'user',
      });
    if (!binding.ok) {
      return rejected('active_skill_budget_exceeded', 'Skill invocation arguments exceed the configured limit.');
    }
    return {
      status: 'prepared',
      invocation: Object.freeze({
        skillRunId: stableRecordId(this.#sessionId, 'invoke', input.operationId, input.name),
        name: definition.name,
        sourceId: definition.source.sourceId,
        packageHash: definition.packageHash,
        providerContent: binding.content,
        uiText: input.uiText,
        rawArguments: input.rawArguments,
        argv: Object.freeze([...input.argv]),
        trigger: input.trigger ?? 'user',
        parentRunId: input.runId,
      }),
    };
  }

  deactivate(input: {
    readonly name: string;
    readonly operationId: string;
    readonly reason?: string;
  }): Promise<DeactivateSharedResult> {
    return this.#serialize(() => this.#deactivate(input.name, input.operationId, input.reason ?? 'user'));
  }

  deactivateAll(input: { readonly operationId: string; readonly reason?: string }): Promise<
    readonly DeactivateSharedResult[]
  > {
    return this.#serialize(async () => {
      const results: DeactivateSharedResult[] = [];
      for (const active of this.#orderedActive()) {
        const result = await this.#deactivate(
          active.name,
          `${input.operationId}:${active.name}`,
          input.reason ?? 'user',
        );
        results.push(result);
        if (result.status === 'not_committed' || result.status === 'uncertain') break;
      }
      return Object.freeze(results);
    });
  }

  async readSkillResource(input: {
    readonly runId: string;
    readonly name: string;
    readonly path: string;
    readonly mode: 'content' | 'materialize';
    readonly assertCanExecute?: () => void;
  }): Promise<SkillResourceControlResult> {
    this.assertExecutionReady();
    const definition = this.getActiveRunDefinition(input.runId, input.name);
    if (definition === undefined) return resourceError('skill_not_active', `Skill "${input.name}" is not active.`);
    return this.readDefinitionResource(definition, input.path, input.mode, input.assertCanExecute);
  }

  async readPinnedSkillResource(input: {
    readonly runId: string;
    readonly name: string;
    readonly path: string;
    readonly mode: 'content' | 'materialize';
    readonly assertCanExecute?: () => void;
  }): Promise<SkillResourceControlResult> {
    this.assertExecutionReady();
    const definition = this.getRunDefinition(input.runId, input.name);
    if (definition === undefined || definition.execution !== 'isolated') {
      return resourceError('skill_not_active', `Isolated Skill "${input.name}" is not active.`);
    }
    if (this.#activeChild?.name !== input.name || this.#activeChild.packageHash !== definition.packageHash) {
      return resourceError('skill_not_active', `Isolated Skill "${input.name}" is not active.`);
    }
    return this.readDefinitionResource(definition, input.path, input.mode, input.assertCanExecute);
  }

  persistSkillRunActivity(
    activity: SkillSessionArchiveActivity,
    assertCanExecute?: () => void,
  ): Promise<ArchiveCommitResult['status']> {
    return this.#serialize(() => this.#persist(activity, assertCanExecute));
  }

  async readDefinitionResource(
    definition: SkillDefinition,
    path: string,
    mode: 'content' | 'materialize',
    assertCanExecute?: () => void,
  ): Promise<SkillResourceControlResult> {
    if (this.#packageReader === undefined)
      return resourceError('skill_resource_unavailable', 'Skill resource reader is unavailable.');
    const snapshot = packageSnapshot(definition);
    assertCanExecute?.();
    if (mode === 'materialize') {
      if (this.#privateStore === undefined)
        return resourceError('materialization_unavailable', 'Private materialization is unavailable.');
      try {
        const materialized = await this.#privateStore.materialize(snapshot, path, assertCanExecute);
        return { ok: true, data: materialized };
      } catch (error) {
        if (isMaterializationReadError(error)) return { ok: false, ...error.resourceError };
        return resourceError('materialization_failed', errorMessage(error));
      }
    }
    const resource = await this.#packageReader.readResource(snapshot, path);
    assertCanExecute?.();
    return contentResult(resource);
  }

  async *#runIsolated(
    call: Parameters<ControlToolHandlers<AgentControlDispatchContext, AgentLoopEvent>['activateSkill']>[0],
    context: AgentControlDispatchContext,
  ): AsyncGenerator<AgentLoopEvent, ToolExecutionResult, undefined> {
    const controller = this.#skillRunController;
    if (controller === undefined) {
      return controlFailure(call.name, 'isolated_skill_unavailable', 'Isolated Skill execution is unavailable.');
    }
    const run = this.#requireRun(context.environment.runSnapshotId);
    const definition = run.snapshot.packagesByName.get(call.input.name);
    if (definition === undefined || definition.execution !== 'isolated') {
      return controlFailure(call.name, 'skill_not_found', `Isolated Skill "${call.input.name}" is unavailable.`);
    }
    if (this.#activeChild !== undefined) {
      return controlFailure(call.name, 'isolated_skill_unavailable', 'Another isolated Skill is already active.');
    }
    const binding = this.prepareModelInvocationBinding({
      runId: context.environment.runSnapshotId,
      name: definition.name,
      messages: context.messages,
    });
    if (!binding.ok) {
      return controlFailure(
        call.name,
        binding.code === 'skill_not_found' ? 'skill_not_found' : 'invalid_arguments',
        binding.message,
      );
    }

    const pendingRuns = [...this.#pendingModelIsolatedRuns.values()];
    let pending = pendingRuns.find(
      (candidate) =>
        candidate.parentRunId === context.environment.runSnapshotId &&
        candidate.invocationFingerprint === binding.fingerprint &&
        candidate.started.name === definition.name &&
        candidate.started.sourceId === definition.source.sourceId &&
        candidate.started.packageHash === definition.packageHash,
    );
    if (pending === undefined && pendingRuns.length > 0) {
      for (const stale of pendingRuns) {
        const staleSkillRunId = stale.started.skillRunId;
        const settlement = this.#commitPendingModelIsolatedRun(
          call.name,
          stale,
          context.assertCanExecute,
        );
        let settlementResult: ToolExecutionResult;
        while (true) {
          const next = await settlement.next();
          if (next.done) {
            settlementResult = next.value;
            break;
          }
          yield next.value;
        }
        if (this.#pendingModelIsolatedRuns.has(staleSkillRunId)) return settlementResult;
      }
    }
    const skillRunId = pending?.started.skillRunId ?? stableRecordId(
      this.#sessionId,
      'run',
      `${context.environment.runSnapshotId}:${call.id}`,
      definition.name,
    );
    const childArchiveRef = `archive/${skillRunId}.jsonl`;
    if (pending?.terminal !== undefined) {
      return yield* this.#commitPendingModelIsolatedRun(call.name, pending, context.assertCanExecute);
    }
    if (pending === undefined) {
      pending = {
        parentRunId: context.environment.runSnapshotId,
        invocationFingerprint: binding.fingerprint,
        started: {
          type: 'skill.run.started',
          recordId: `${skillRunId}-started`,
          name: definition.name,
          sourceId: definition.source.sourceId,
          packageHash: definition.packageHash,
          skillRunId,
          childArchiveRef,
          createdAt: this.#now(),
        },
      };
      this.#pendingModelIsolatedRuns.set(skillRunId, pending);
    }
    const startedStatus = await this.#persistSkillRunActivityWithRetry(
      pending.started,
      context.assertCanExecute,
    );
    if (startedStatus === 'uncertain') throw new ArchiveIoUncertainError();
    if (startedStatus !== 'committed') {
      return controlFailure(
        call.name,
        'skill_persistence_not_committed',
        'Isolated Skill start was not committed; retry the same Skill activation.',
        true,
      );
    }

    this.#activeChild = Object.freeze({ skillRunId, name: definition.name, packageHash: definition.packageHash });
    this.#generation++;
    yield {
      type: 'skill.run.started',
      skillRunId,
      name: definition.name,
      packageHash: definition.packageHash,
      activity: pending.started,
    };
    let terminalEvent: Extract<
      SkillRunEvent,
      { type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
    > | undefined;
    let result: SkillRunControllerResult;
    try {
      const generator = controller.run({
        skillRunId,
        definition,
        parentMessages: context.messages,
        invocation: {
          ...binding.message,
        },
        mode: run.snapshot.mode,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
        ...(context.consumeSteer === undefined ? {} : { consumeSteer: context.consumeSteer }),
        ...(context.assertCanExecute === undefined ? {} : { assertCanExecute: context.assertCanExecute }),
        readSkillResource: ({ path, mode, assertCanExecute }) =>
          this.readPinnedSkillResource({
            runId: context.environment.runSnapshotId,
            name: definition.name,
            path,
            mode,
            ...(assertCanExecute === undefined ? {} : { assertCanExecute }),
          }),
      });
      while (true) {
        const next = await generator.next();
        if (next.done) {
          result = next.value;
          break;
        }
        if (next.value.type === 'skill.run.started') continue;
        if (isTerminalSkillRunEvent(next.value)) terminalEvent = next.value;
        else yield next.value;
      }

      const activity =
        result.activity ??
        createControllerFailureActivity(
          definition,
          skillRunId,
          childArchiveRef,
          result.status === 'failed' ? result.message : 'Isolated Skill ended without a terminal activity.',
          this.#now(),
        );
      const committedEvent = terminalEvent === undefined
        ? terminalEventFromActivity(activity, result)
        : { ...terminalEvent, activity };
      pending.terminal = {
        activity,
        event: committedEvent,
        result: controllerResult(call.name, result),
      };
      return yield* this.#commitPendingModelIsolatedRun(call.name, pending, context.assertCanExecute);
    } catch (error) {
      if (error instanceof ArchiveIoUncertainError) throw error;
      const message = errorMessage(error);
      const activity = createControllerFailureActivity(definition, skillRunId, childArchiveRef, message, this.#now());
      pending.terminal = {
        activity,
        event: {
        type: 'skill.run.failed',
        skillRunId,
        name: definition.name,
        code: 'tool_internal_error',
        message,
        activity,
        },
        result: controlFailure(call.name, 'tool_internal_error', message),
      };
      return yield* this.#commitPendingModelIsolatedRun(call.name, pending, context.assertCanExecute);
    } finally {
      if (this.#activeChild?.skillRunId === skillRunId) {
        this.#activeChild = undefined;
        this.#generation++;
      }
    }
  }

  async *#commitPendingModelIsolatedRun(
    toolName: string,
    pending: PendingModelIsolatedRun,
    assertCanExecute?: () => void,
  ): AsyncGenerator<AgentLoopEvent, ToolExecutionResult, undefined> {
    const terminal = pending.terminal;
    if (terminal === undefined) {
      return controlFailure(toolName, 'tool_internal_error', 'Isolated Skill terminal state is unavailable.');
    }
    const terminalStatus = await this.#persistSkillRunActivityWithRetry(
      terminal.activity,
      assertCanExecute,
    );
    if (terminalStatus === 'uncertain') throw new ArchiveIoUncertainError();
    if (terminalStatus !== 'committed') {
      return controlFailure(
        toolName,
        'skill_persistence_not_committed',
        'Isolated Skill terminal was not committed; retry the same Skill activation.',
        true,
      );
    }
    this.#pendingModelIsolatedRuns.delete(terminal.activity.skillRunId);
    yield terminal.event;
    return terminal.result;
  }

  async #persistSkillRunActivityWithRetry(
    activity: SkillSessionArchiveActivity,
    assertCanExecute?: () => void,
  ): Promise<ArchiveCommitResult['status']> {
    let status = await this.persistSkillRunActivity(activity, assertCanExecute);
    if (status === 'not_committed') {
      status = await this.persistSkillRunActivity(activity, assertCanExecute);
    }
    return status;
  }

  async #reconcileCatalog(catalog: SkillCatalogSnapshot, modelContextTokens: number): Promise<void> {
    for (const active of this.#orderedActive()) {
      const definition = catalog.effectiveByName.get(active.name);
      if (
        definition === undefined ||
        definition.execution !== 'shared' ||
        definition.source.sourceId !== active.sourceId
      ) {
        const reason = definition === undefined ? 'definition_missing' : 'source_changed';
        await this.#persistReconcileInvalidation(active, catalog.generation, reason);
        continue;
      }
      if (definition.packageHash === active.packageHash) continue;
      const candidateDefinitions = this.#orderedActive().map((item) =>
        item.name === active.name ? definition : catalog.effectiveByName.get(item.name),
      );
      if (candidateDefinitions.some((item) => item === undefined)) {
        await this.#persistReconcileInvalidation(active, catalog.generation, 'definition_missing');
        continue;
      }
      const budget = this.#renderer.renderActiveSkills(candidateDefinitions as SkillDefinition[], modelContextTokens);
      if (!budget.ok) {
        await this.#persistReconcileInvalidation(active, catalog.generation, 'active_skill_budget_exceeded');
        continue;
      }
      const createdAt = this.#now();
      const activity: SkillSessionArchiveActivity = {
        type: 'skill.updated',
        recordId: stableRecordId(this.#sessionId, 'reconcile-update', String(catalog.generation), active.name),
        name: active.name,
        sourceId: definition.source.sourceId,
        packageHash: definition.packageHash,
        previousPackageHash: active.packageHash,
        createdAt,
      };
      const status = await this.#persist(activity);
      this.#requireReconcileCommit(status);
      this.#active.set(active.name, activeFromDefinition(definition, active.activatedAt, ++this.#lastUsedOrder));
      this.#generation++;
    }
  }

  async #persistReconcileInvalidation(
    active: SkillSessionActiveItem,
    catalogGeneration: number,
    reason: string,
  ): Promise<void> {
    const activity: SkillSessionArchiveActivity = {
      type: 'skill.invalidated',
      recordId: stableRecordId(this.#sessionId, 'reconcile-invalidate', `${catalogGeneration}:${reason}`, active.name),
      name: active.name,
      sourceId: active.sourceId,
      packageHash: active.packageHash,
      reason,
      createdAt: this.#now(),
    };
    const status = await this.#persist(activity);
    this.#requireReconcileCommit(status);
    this.#active.delete(active.name);
    this.#generation++;
  }

  #requireReconcileCommit(status: ArchiveCommitResult['status']): void {
    if (status === 'uncertain') throw new ArchiveIoUncertainError();
    if (status === 'not_committed') {
      throw new SkillSessionTransitionError('Skill catalog reconciliation was not committed.');
    }
  }

  async #deactivate(name: string, operationId: string, reason: string): Promise<DeactivateSharedResult> {
    this.assertExecutionReady();
    const active = this.#active.get(name);
    if (active === undefined) return { status: 'already_inactive', name };
    const recordId = stableRecordId(this.#sessionId, 'deactivate', operationId, name);
    const activity: SkillSessionArchiveActivity = {
      type: 'skill.deactivated',
      recordId,
      name,
      sourceId: active.sourceId,
      packageHash: active.packageHash,
      reason,
      createdAt: this.#now(),
    };
    const status = await this.#persist(activity);
    if (status !== 'committed') return { status, name, recordId };
    this.#active.delete(name);
    this.#generation++;
    this.#refreshRuns();
    return { status: 'deactivated', name, recordId };
  }

  async #persist(
    activity: SkillSessionArchiveActivity,
    assertCanExecute?: () => void,
  ): Promise<ArchiveCommitResult['status']> {
    this.assertExecutionReady();
    assertCanExecute?.();
    let result: unknown;
    try {
      result = await this.#archive.appendActivity!(activity);
    } catch (error) {
      if (error instanceof ArchiveIoUncertainError) {
        this.#fault = true;
        return 'uncertain';
      }
      return 'not_committed';
    }
    assertCommitResult(result);
    if (result.status === 'uncertain') {
      this.#fault = true;
      return 'uncertain';
    }
    if (result.status === 'committed') {
      try {
        this.#archive.assertReady?.();
      } catch {
        this.#fault = true;
        return 'uncertain';
      }
    }
    return result.status;
  }

  #restore(activities: readonly SessionArchiveActivity[]): void {
    for (const activity of activities) {
      if (!activity.type.startsWith('skill.')) continue;
      switch (activity.type) {
        case 'skill.activated':
        case 'skill.updated': {
          const active: SkillSessionActiveItem = Object.freeze({
            name: activity.name,
            sourceId: activity.sourceId,
            packageHash: activity.packageHash,
            activatedAt: this.#active.get(activity.name)?.activatedAt ?? activity.createdAt,
            lastUsedOrder: ++this.#lastUsedOrder,
          });
          this.#active.set(activity.name, active);
          this.#generation++;
          break;
        }
        case 'skill.deactivated':
        case 'skill.invalidated':
          this.#active.delete(activity.name);
          this.#generation++;
          break;
      }
    }
  }

  #orderedActive(): readonly SkillSessionActiveItem[] {
    return Object.freeze(
      [...this.#active.values()]
        .sort((left, right) => left.lastUsedOrder - right.lastUsedOrder || left.name.localeCompare(right.name))
        .map((active) => Object.freeze({ ...active })),
    );
  }

  #touch(active: SkillSessionActiveItem): SkillSessionActiveItem {
    this.#lastUsedOrder++;
    this.#generation++;
    return Object.freeze({ ...active, lastUsedOrder: this.#lastUsedOrder });
  }

  #refreshRuns(): void {
    for (const run of this.#runs.values()) {
      run.activeShared = this.#orderedActive().filter((active) => {
        const definition = run.snapshot.packagesByName.get(active.name);
        return definition?.source.sourceId === active.sourceId && definition.packageHash === active.packageHash;
      });
    }
  }

  #requireRun(runId: string): RunState {
    const run = this.#runs.get(runId);
    if (run === undefined) throw new Error(`Unknown top-level Skill run "${runId}".`);
    return run;
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(operation);
    this.#pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function contentResult(result: SkillResourceReadResult): SkillResourceControlResult {
  if (!result.ok) return { ok: false, ...result.error };
  if (result.size > SKILL_LIMITS.maxTextResourceBytes) {
    return resourceError('materialization_required', 'Resource is too large for inline text output.');
  }
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(result.buffer);
  } catch {
    return resourceError('materialization_required', 'Resource is not valid UTF-8 text.');
  }
  if (containsBinaryControlCharacters(content)) {
    return resourceError('materialization_required', 'Resource contains binary control bytes.');
  }
  return {
    ok: true,
    data: {
      kind: 'content',
      content,
      encoding: 'utf-8',
      size: result.size,
      resourceHash: result.resourceHash,
      packageHash: result.packageHash,
    },
  };
}

function containsBinaryControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (
      codePoint === 0 ||
      (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
      (codePoint >= 0x7f && codePoint <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

function isMaterializationReadError(error: unknown): error is { readonly resourceError: SkillResourceError } {
  if (typeof error !== 'object' || error === null || !('resourceError' in error)) return false;
  const resourceError = error.resourceError;
  return (
    typeof resourceError === 'object' &&
    resourceError !== null &&
    'code' in resourceError &&
    typeof resourceError.code === 'string' &&
    'message' in resourceError &&
    typeof resourceError.message === 'string' &&
    'retryable' in resourceError &&
    typeof resourceError.retryable === 'boolean'
  );
}

function packageSnapshot(definition: SkillDefinition): SkillPackageSnapshot {
  return Object.freeze({
    definition,
    source: definition.source,
    definitionHash: definition.definitionHash,
    packageHash: definition.packageHash,
    resources: definition.resources,
  });
}

function activeFromDefinition(
  definition: SkillDefinition,
  activatedAt: number,
  lastUsedOrder: number,
): SkillSessionActiveItem {
  return Object.freeze({
    name: definition.name,
    sourceId: definition.source.sourceId,
    packageHash: definition.packageHash,
    activatedAt,
    lastUsedOrder,
  });
}

function stableRecordId(sessionId: string, kind: string, operationId: string, name: string): string {
  if (operationId.length === 0) throw new Error('operationId must not be empty.');
  const digest = createHash('sha256').update(`${sessionId}\0${kind}\0${operationId}\0${name}`, 'utf8').digest('hex');
  return `skill-${kind}-${digest}`;
}

function assertCommitResult(value: unknown): asserts value is ArchiveCommitResult {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('status' in value) ||
    (value.status !== 'committed' && value.status !== 'not_committed' && value.status !== 'uncertain')
  ) {
    throw new Error('Session archive returned an invalid commit result.');
  }
}

function rejected(code: Extract<ActivateSharedResult, { status: 'rejected' }>['code'], message: string) {
  return { status: 'rejected' as const, code, message };
}

function resourceError(code: string, message: string, retryable = false): SkillResourceControlResult {
  return { ok: false, code, message, retryable };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function freezeSessionSnapshot(snapshot: SkillSessionSnapshot): SkillSessionSnapshot {
  return Object.freeze({
    ...snapshot,
    activeShared: Object.freeze(snapshot.activeShared.map((active) => Object.freeze({ ...active }))),
    ...(snapshot.activeChild === undefined ? {} : { activeChild: Object.freeze({ ...snapshot.activeChild }) }),
  });
}

function isTerminalSkillRunEvent(
  event: AgentLoopEvent,
): event is Extract<
  SkillRunEvent,
  { type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
> {
  return (
    event.type === 'skill.run.completed' || event.type === 'skill.run.failed' || event.type === 'skill.run.stopped'
  );
}

function terminalEventFromActivity(
  activity: SkillTerminalArchiveActivity,
  result: SkillRunControllerResult,
): Extract<
  SkillRunEvent,
  { type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
> {
  switch (activity.type) {
    case 'skill.run.completed':
      return {
        type: activity.type,
        skillRunId: activity.skillRunId,
        name: activity.name,
        summary: activity.summary,
        fallback: activity.fallback,
        activity,
      };
    case 'skill.run.failed':
      return {
        type: activity.type,
        skillRunId: activity.skillRunId,
        name: activity.name,
        code: result.status === 'failed' ? result.code : 'provider_error',
        message: activity.reason,
        activity,
      };
    case 'skill.run.stopped':
      return {
        type: activity.type,
        skillRunId: activity.skillRunId,
        name: activity.name,
        reason: activity.reason,
        activity,
      };
  }
}

function createControllerFailureActivity(
  definition: SkillDefinition,
  skillRunId: string,
  childArchiveRef: string,
  reason: string,
  createdAt: number,
): SkillTerminalArchiveActivity {
  return {
    type: 'skill.run.failed',
    recordId: `skill-run-terminal-${skillRunId}`,
    name: definition.name,
    sourceId: definition.source.sourceId,
    packageHash: definition.packageHash,
    skillRunId,
    childArchiveRef,
    reason,
    createdAt,
  };
}

function controllerResult(toolName: string, result: SkillRunControllerResult): ToolExecutionResult {
  switch (result.status) {
    case 'completed':
      return {
        ok: true,
        toolName,
        data: {
          status: result.status,
          summary: result.summary,
          fallback: result.fallback,
          childArchiveRef: result.childArchiveRef,
        },
        meta: { durationMs: 0, timedOut: false },
      };
    case 'stopped':
      return controlFailure(toolName, 'cancelled_by_stop', result.reason);
    case 'failed':
      return controlFailure(
        toolName,
        result.code === 'archive_limit' ? 'archive_limit' : 'tool_internal_error',
        result.message,
      );
  }
}

function controlFailure(
  toolName: string,
  code: ToolErrorCode,
  message: string,
  retryable = false,
): ToolExecutionResult {
  return {
    ok: false,
    toolName,
    error: { code, message, retryable },
    meta: { durationMs: 0, timedOut: false },
  };
}
