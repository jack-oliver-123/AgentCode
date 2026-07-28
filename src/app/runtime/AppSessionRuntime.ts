import type { SteerGuidance } from '../../agent/types.js';
import type {
  RecordedSteerAcceptance,
  SessionControlAcceptance,
  SkillInvocationSubmissionResult,
  SubmitUserTextOptions,
} from '../../session/ChatSessionController.js';
import type { ChatSessionEvent, ChatSessionState } from '../../session/types.js';
import { ArchiveIoUncertainError } from '../../session/SessionArchive.js';
import type {
  QueueAddIdentity,
  QueueMutationIdentity,
  QueueMutationResult,
  SessionQueueStore,
  SessionQueueItem,
  SessionQueueSkillPayload,
  SessionQueueSnapshot,
} from '../session/SessionQueueStore.js';
import type {
  ActiveSessionWorkspaceContext,
  SessionWorkspace,
  SessionWorkspaceController,
} from '../session/SessionWorkspace.js';
import type { SkillCatalogSnapshot, SkillDefinition, SkillInvocation } from '../skills/types.js';
import type { AppRuntime } from './AppRuntime.js';
import type { InputWorkspacePort, RouteAcceptance } from './InputRouter.js';
import type { AgentMode, AppSnapshot, SkillRuntimeSnapshot } from './types.js';

export interface RuntimeSessionController extends SessionWorkspaceController {
  getState(): ChatSessionState;
  getActiveRun(): { id: string; phase: 'streaming' } | undefined;
  assertExecutionReady?(): void;
  submitUserText(text: string, options?: SubmitUserTextOptions): AsyncIterable<ChatSessionEvent>;
  submitSkillInvocation?(
    invocation: SkillInvocation,
    definition: SkillDefinition,
    options?: SubmitUserTextOptions,
  ): AsyncGenerator<ChatSessionEvent, SkillInvocationSubmissionResult, undefined>;
  compactContext(instructions?: string): AsyncIterable<ChatSessionEvent>;
  steer(text: string): Promise<SessionControlAcceptance>;
  recordExternalSteer(runId: string, text: string): Promise<RecordedSteerAcceptance>;
  stopRun(): Promise<SessionControlAcceptance>;
  setAgentMode(mode: AgentMode): ChatSessionEvent;
  getContextStatus(): { estimatedTokens: number; contextWindow: number; compaction: string };
  persistReviewResult(reviewId: string, content: unknown): Promise<void>;
}

interface LaunchedTurn {
  completion: Promise<ChatSessionState>;
}

export type QueuedSkillResolution =
  | {
      readonly status: 'ready';
      readonly launch:
        | {
            readonly kind: 'shared';
            readonly invocation: SkillInvocation;
            readonly catalog: SkillCatalogSnapshot;
          }
        | { readonly kind: 'isolated'; readonly invocation: SkillInvocation; readonly definition: SkillDefinition };
    }
  | {
      readonly status: 'rejected';
      readonly code: 'skill_missing' | 'skill_source_mismatch' | 'skill_quarantined' | 'skill_persistence_failed';
      readonly message: string;
    };

export type SkillCommandAdmission =
  | { readonly accepted: true; readonly disposition: 'started' | 'queued' }
  | { readonly accepted: false; readonly reason: string };

export interface SkillCommandAdmissionInput {
  readonly sessionId: string;
  readonly payload: SessionQueueSkillPayload;
  readonly identity: QueueAddIdentity;
  readonly validate: () => void | Promise<void>;
  readonly prepare: (input: {
    readonly sessionId: string;
    readonly agentMode: AgentMode;
  }) => Promise<QueuedSkillResolution>;
}

interface QueueWorkCompletion {
  readonly state: ChatSessionState;
  readonly status: 'completed' | 'failed';
  readonly durableTurn: boolean;
  readonly message?: string;
  readonly ioUncertain?: true;
}

interface LaunchedQueueWork {
  readonly completion: Promise<QueueWorkCompletion>;
}

export interface AppSessionRuntimeOptions {
  onAgentModeChanged?: (mode: AgentMode) => void | Promise<void>;
  getSkillRuntimeSnapshot?: (controller: RuntimeSessionController) => SkillRuntimeSnapshot | undefined;
  resolveQueuedSkill?: (
    payload: SessionQueueSkillPayload,
    input: { readonly queueItemId: string; readonly agentMode: AgentMode },
  ) => Promise<QueuedSkillResolution>;
}

export class AppSessionRuntime implements InputWorkspacePort {
  private activeCompletion: Promise<ChatSessionState> | undefined;
  private activeSettlement: Promise<boolean> | undefined;
  private starting = false;
  private drainPromise: Promise<void> | undefined;
  private queueDraining = false;
  private readonly queueDrainInhibitedSessions = new Set<string>();
  private readonly archiveFaultedSessions = new Set<string>();
  private stopRequested = false;
  private admissionPending: Promise<void> = Promise.resolve();
  private disposing = false;
  private disposePromise: Promise<void> | undefined;

  constructor(
    private readonly runtime: AppRuntime,
    private readonly workspace: SessionWorkspace<RuntimeSessionController>,
    private readonly options: AppSessionRuntimeOptions = {},
  ) {
    this.publishCurrentState(true);
  }

  getAppSnapshot(): AppSnapshot {
    return this.runtime.getSnapshot();
  }

  async submitPrompt(text: string): Promise<RouteAcceptance> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    return this.serializeAdmission(async () => {
      await this.awaitPresentedIdleSettlement();
      return this.workspace.withActiveSession(sessionId, async (active) => {
        try {
          this.assertSessionExecutionReady(active.session.id);
        } catch (error) {
          return { accepted: false, reason: errorMessage(error) };
        }
        if (this.isQueueDrainInhibited(active.session.id)) {
          return { accepted: false, reason: 'queue_pause_not_committed' };
        }
        if (this.isActiveFor(active.controller) || this.queueDraining) {
          return { accepted: false, reason: 'run_active' };
        }
        try {
          active.queue.assertReady();
          active.controller.assertExecutionReady?.();
        } catch (error) {
          return { accepted: false, reason: errorMessage(error) };
        }
        const launched = await this.launchTurn(text, active.controller);
        if (launched === undefined) return { accepted: false, reason: 'run_start_failed' };
        const work = mapPromptLaunch(launched);
        if (work === undefined) return { accepted: false, reason: 'run_start_failed' };
        this.settleDirectWork(sessionId, work);
        return { accepted: true };
      });
    });
  }

  runWhenIdle<T>(operation: () => Promise<T>): Promise<T> {
    return this.serializeAdmission(async () => {
      await this.awaitPresentedIdleSettlement();
      if (this.isActive() || this.queueDraining) throw new Error('A run or Queue drain is active.');
      return operation();
    });
  }

  runWhenIdleForSession<T>(expectedSessionId: string, operation: () => Promise<T>): Promise<T> {
    return this.serializeAdmission(async () => {
      await this.awaitPresentedIdleSettlement();
      const activeSessionId = this.workspace.getActiveSnapshot().id;
      if (activeSessionId !== expectedSessionId) {
        throw new Error(`Active session changed: expected ${expectedSessionId}, got ${activeSessionId}.`);
      }
      if (this.isActive() || this.queueDraining) throw new Error('A run or Queue drain is active.');
      return operation();
    });
  }

  runForSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    return this.serializeAdmission(() => this.workspace.withActiveSession(sessionId, operation));
  }

  admitSkillCommand(input: SkillCommandAdmissionInput): Promise<SkillCommandAdmission> {
    return this.serializeAdmission(async () => {
      await this.awaitPresentedIdleSettlement();
      return this.workspace.withActiveSession(input.sessionId, async (active) => {
        try {
          this.assertSessionExecutionReady(active.session.id);
          active.queue.assertReady();
          active.controller.assertExecutionReady?.();
          await input.validate();
          if (this.isActiveFor(active.controller) || this.queueDraining || this.isQueueDrainInhibited(active.session.id)) {
            const queued = await this.addSkillToQueue(active, input.payload, input.identity);
            return queued.accepted ? { accepted: true, disposition: 'queued' } : queued;
          }

          const prepared = await input.prepare({
            sessionId: input.sessionId,
            agentMode: active.session.agentMode,
          });
          if (this.disposing) return { accepted: false, reason: 'runtime_disposing' };
          if (prepared.status === 'rejected') {
            return { accepted: false, reason: `${prepared.code}: ${prepared.message}` };
          }
          if (!queuedSkillSourceMatches(input.payload, prepared.launch)) {
            return { accepted: false, reason: 'skill_source_mismatch: Skill source changed before invocation.' };
          }
          const launched = await this.launchSkillInvocation(prepared.launch, active.controller);
          if (launched === undefined) return { accepted: false, reason: 'run_start_failed' };
          this.settleDirectWork(input.sessionId, launched);
          return { accepted: true, disposition: 'started' };
        } catch (error) {
          return { accepted: false, reason: errorMessage(error) };
        }
      });
    });
  }

  async steer(text: string): Promise<RouteAcceptance> {
    const result = await this.workspace.getActiveController().steer(text);
    if (!result.accepted) return { accepted: false, reason: result.reason };
    this.publishChat(this.workspace.getActiveController().getState());
    return { accepted: true };
  }

  async recordExternalSteer(runId: string, text: string): Promise<SteerGuidance | undefined> {
    const result = await this.workspace.getActiveController().recordExternalSteer(runId, text);
    if (!result.accepted) return undefined;
    this.publishChat(this.workspace.getActiveController().getState());
    return result.guidance;
  }

  async queueAdd(text: string, identity: QueueAddIdentity = {}): Promise<RouteAcceptance> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    return this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, async (active) => {
        try {
          this.assertSessionExecutionReady(active.session.id);
          const queue = active.queue;
          queue.assertReady();
          let result = await queue.add(text, active.session.agentMode, identity);
          if (result.status === 'not_committed') {
            result = await queue.add(text, active.session.agentMode, {
              mutationId: result.mutationId,
              queueItemId: result.queueItemId,
            });
          }
          this.publishQueue(active);
          if (result.status !== 'committed') return { accepted: false, reason: queueCommitFailure(result) };
          if (!this.isQueueDrainInhibited(active.session.id) && !this.isActiveFor(active.controller) && !queue.snapshot().paused) {
            this.scheduleQueueDrain();
          }
          return { accepted: true };
        } catch (error) {
          return { accepted: false, reason: errorMessage(error) };
        }
      }),
    );
  }

  async queueAddSkill(payload: SessionQueueSkillPayload, identity: QueueAddIdentity = {}): Promise<RouteAcceptance> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    return this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, (active) => this.addSkillToQueue(active, payload, identity)),
    );
  }

  async queueRemove(
    index: number,
    input: {
      readonly expectedSessionId?: string;
      readonly expectedVersion?: number;
      readonly identity?: QueueMutationIdentity;
    } = {},
  ): Promise<SessionQueueItem | undefined> {
    const sessionId = input.expectedSessionId ?? this.workspace.getActiveSnapshot().id;
    return this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, async (active) => {
        this.assertSessionExecutionReady(active.session.id);
        active.controller.assertExecutionReady?.();
        const queue = active.queue;
        queue.assertReady();
        if (input.expectedVersion !== undefined && queue.snapshot().version !== input.expectedVersion) {
          throw new Error('Queue changed before removal.');
        }
        let removed = await queue.remove(index, input.identity);
        if (removed.status === 'not_committed') {
          removed = await queue.remove(index, { mutationId: removed.mutationId });
        }
        if (removed.status !== 'committed') throw new Error(queueCommitFailure(removed));
        this.publishQueue(active);
        return removed.item;
      }),
    );
  }

  async queueClear(
    input: {
      readonly expectedSessionId?: string;
      readonly expectedVersion?: number;
      readonly identity?: QueueMutationIdentity;
    } = {},
  ): Promise<void> {
    const sessionId = input.expectedSessionId ?? this.workspace.getActiveSnapshot().id;
    await this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, async (active) => {
        this.assertSessionExecutionReady(active.session.id);
        active.controller.assertExecutionReady?.();
        const queue = active.queue;
        queue.assertReady();
        if (input.expectedVersion !== undefined && queue.snapshot().version !== input.expectedVersion) {
          throw new Error('Queue changed before clear.');
        }
        let cleared = await queue.clear(input.identity);
        if (cleared.status === 'not_committed') {
          cleared = await queue.clear({ mutationId: cleared.mutationId });
        }
        if (cleared.status !== 'committed') throw new Error(queueCommitFailure(cleared));
        this.publishQueue(active);
      }),
    );
  }

  async queueRun(identity: QueueMutationIdentity = {}): Promise<void> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    await this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, async (active) => {
        const { controller, queue } = active;
        this.assertSessionExecutionReady(active.session.id);
        queue.assertReady();
        controller.assertExecutionReady?.();
        let resumed = await queue.resume(identity);
        if (resumed.status === 'not_committed') {
          resumed = await queue.resume({ mutationId: resumed.mutationId });
        }
        if (resumed.status !== 'committed') throw new Error(queueCommitFailure(resumed));
        try {
          controller.assertExecutionReady?.();
        } catch (error) {
          await this.pauseQueueWithRetry(queue).catch(() => undefined);
          this.publishQueue(active);
          throw error;
        }
        this.setQueueDrainInhibited(active.session.id, false);
        this.publishQueue(active);
        this.scheduleQueueDrain();
      }),
    );
  }

  async stopRun(): Promise<RouteAcceptance> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    const controller = this.workspace.getActiveController();
    const queue = this.workspace.getActiveQueue();
    const completion = this.activeCompletion;
    const settlement = this.activeSettlement;
    const drain = this.drainPromise;
    const previouslyInhibited = this.isQueueDrainInhibited(sessionId);
    this.setQueueDrainInhibited(sessionId, true);
    this.stopRequested = true;
    try {
      const result = await controller.stopRun();
      if (!result.accepted) {
        this.setQueueDrainInhibited(sessionId, previouslyInhibited);
        return { accepted: false, reason: result.reason };
      }
      await completion?.catch(() => undefined);
      await settlement?.catch(() => undefined);
      await drain?.catch(() => undefined);
      await this.pauseQueueForSession(sessionId, queue);
      return { accepted: true };
    } finally {
      this.stopRequested = false;
      if (!this.disposing) this.drainQueueIfReady();
    }
  }

  async pauseQueue(): Promise<void> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    this.assertSessionExecutionReady(sessionId);
    const queue = this.workspace.getActiveQueue();
    await this.pauseQueueForSession(sessionId, queue);
  }

  drainQueueIfReady(): void {
    const queue = this.workspace.getActiveQueue().snapshot();
    if (
      !this.isQueueDrainInhibited() &&
      !this.stopRequested &&
      !this.isActive() &&
      queue.items.length > 0 &&
      !queue.paused
    ) {
      this.scheduleQueueDrain();
    }
  }

  compact(instructions?: string): Promise<void> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    return this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, async (active) => {
        this.assertSessionExecutionReady(active.session.id);
        active.queue.assertReady();
        active.controller.assertExecutionReady?.();
        for await (const event of active.controller.compactContext(instructions)) {
          this.publishChat(event.state, active.controller);
        }
      }),
    );
  }

  async setAgentMode(mode: AgentMode): Promise<void> {
    await this.workspace.setAgentMode(mode);
    this.workspace.getActiveController().setAgentMode(mode);
    this.runtime.dispatch({ type: 'mode.changed', mode });
    await this.options.onAgentModeChanged?.(mode);
    this.publishCurrentState();
  }

  publishCurrentState(activated = false): void {
    const controller = this.workspace.getActiveController();
    const skills = this.options.getSkillRuntimeSnapshot?.(controller);
    this.runtime.dispatch({
      type: activated ? 'session.activated' : 'session.updated',
      session: this.workspace.getActiveSnapshot(),
      queue: toRuntimeQueue(this.workspace.getActiveQueue().snapshot(), this.queueDraining),
      ...(skills === undefined ? {} : { skills }),
    });
    this.publishChat(controller.getState(), controller);
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.disposing = true;
    this.stopRequested = true;
    this.disposePromise = this.disposeRuntime();
    return this.disposePromise;
  }

  private async disposeRuntime(): Promise<void> {
    await this.admissionPending.catch(() => undefined);
    if (this.workspace.getActiveQueue().snapshot().items.length > 0) {
      await this.workspace
        .getActiveQueue()
        .pause()
        .catch(() => undefined);
    }
    if (this.workspace.getActiveController().getActiveRun() !== undefined) {
      await this.workspace
        .getActiveController()
        .stopRun()
        .catch(() => undefined);
    }
    await this.activeCompletion?.catch(() => undefined);
    await this.activeSettlement?.catch(() => undefined);
    await this.drainPromise?.catch(() => undefined);
    await this.workspace.close();
  }

  private async launchTurn(
    text: string,
    controller: RuntimeSessionController = this.workspace.getActiveController(),
    options: SubmitUserTextOptions = {},
  ): Promise<LaunchedTurn | undefined> {
    if (this.disposing || this.isActiveFor(controller)) return undefined;
    this.starting = true;
    try {
      const iterator = controller.submitUserText(text, options)[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) return undefined;
      this.publishChat(first.value.state, controller);
      const completion = this.consumeTurn(iterator, first.value.state, controller);
      this.activeCompletion = completion;
      const clearActive = (): void => {
        if (this.activeCompletion === completion) this.activeCompletion = undefined;
      };
      void completion.then(clearActive, clearActive);
      return { completion };
    } finally {
      this.starting = false;
    }
  }

  private async consumeTurn(
    iterator: AsyncIterator<ChatSessionEvent>,
    initial: ChatSessionState,
    controller: RuntimeSessionController,
  ): Promise<ChatSessionState> {
    let state = initial;
    while (true) {
      const next = await iterator.next();
      if (next.done) return state;
      state = next.value.state;
      this.publishChat(state, controller);
    }
  }

  private settleDirectWork(sessionId: string, launched: LaunchedQueueWork): void {
    const settlement = launched.completion
      .then((completion) => this.afterDirectWork(sessionId, completion))
      .catch(async (error) => {
        await this.reportTurnFailure(error);
        return false;
      });
    this.activeSettlement = settlement;
    const clearSettlement = (safeToDrain: boolean): void => {
      if (this.activeSettlement === settlement) {
        this.activeSettlement = undefined;
        if (safeToDrain) this.drainQueueIfReady();
      }
    };
    void settlement.then(clearSettlement, () => clearSettlement(false));
  }

  private async afterDirectWork(sessionId: string, completion: QueueWorkCompletion): Promise<boolean> {
    if (completion.durableTurn) await this.recordTurn(sessionId);
    return this.workspace.withActiveSession(sessionId, async (active) => {
      const queue = active.queue;
      if (
        (this.stopRequested || completion.status !== 'completed' || completion.state.status !== 'idle') &&
        queue.snapshot().items.length > 0
      ) {
        const paused = await this.pauseQueueWithRetry(queue);
        this.publishQueue(active);
        if (paused.status !== 'committed') {
          this.reportQueueFailure(new Error(queueCommitFailure(paused)));
          return false;
        }
      }
      return true;
    });
  }

  private ensureQueueDrain(): Promise<void> {
    if (this.drainPromise !== undefined) return this.drainPromise;
    const operation = this.drainQueue();
    this.drainPromise = operation.finally(() => {
      this.drainPromise = undefined;
    });
    return this.drainPromise;
  }

  private scheduleQueueDrain(): void {
    if (this.stopRequested || this.isQueueDrainInhibited()) return;
    try {
      this.workspace.getActiveQueue().assertReady();
      this.workspace.getActiveController().assertExecutionReady?.();
    } catch (error) {
      void this.freezeQueueAfterGateFailure(error);
      return;
    }
    void this.ensureQueueDrain().catch((error) => this.reportQueueFailure(error));
  }

  private async freezeQueueAfterGateFailure(error: unknown): Promise<void> {
    const queue = this.workspace.getActiveQueue();
    if (queue.snapshot().items.length > 0 && !queue.snapshot().paused) {
      await this.pauseQueueWithRetry(queue).catch(() => undefined);
      this.publishQueue();
    }
    this.reportQueueFailure(error);
  }

  private async drainQueue(): Promise<void> {
    const sessionId = this.workspace.getActiveSnapshot().id;
    const active = await this.serializeAdmission(() =>
      this.workspace.withActiveSession(sessionId, (current) => {
        this.queueDraining = true;
        this.publishQueue(current);
        return current;
      }),
    );
    const { controller, queue } = active;
    try {
      while (!this.stopRequested && !this.isQueueDrainInhibited(active.session.id) && !queue.snapshot().paused) {
        if (this.isActiveFor(controller)) {
          await (this.activeCompletion ?? this.activeSettlement);
          continue;
        }
        if (this.stopRequested) return;
        try {
          queue.assertReady();
          controller.assertExecutionReady?.();
        } catch (error) {
          await this.pauseQueueWithRetry(queue).catch(() => undefined);
          this.publishQueue(active);
          this.reportQueueFailure(error);
          return;
        }
        let started = await queue.startNext();
        if (started.status === 'not_committed') {
          started = await queue.startNext({ mutationId: started.mutationId });
        }
        this.publishQueue(active);
        if (started.status !== 'committed') {
          this.setQueueDrainInhibited(active.session.id, true);
          this.reportQueueFailure(new Error(queueCommitFailure(started)));
          return;
        }
        if (started.item === undefined) return;
        const completed = await this.runQueuedItem(started.item, active);
        if (!completed) return;
      }
    } finally {
      await this.serializeAdmission(async () => {
        this.queueDraining = false;
        this.publishQueue(this.workspace.getActiveSnapshot().id === sessionId ? active : undefined);
      });
    }
  }

  private async runQueuedItem(
    item: SessionQueueItem,
    active: ActiveSessionWorkspaceContext<RuntimeSessionController>,
  ): Promise<boolean> {
    if (!isAgentMode(item.agentMode)) {
      return this.failQueuedItem(item, active, new Error(`unsupported_agent_mode: ${item.agentMode}`));
    }

    let skillLaunch: Extract<QueuedSkillResolution, { status: 'ready' }>['launch'] | undefined;
    if (item.payload.kind === 'skill') {
      let skillResolution: QueuedSkillResolution;
      try {
        skillResolution = (await this.options.resolveQueuedSkill?.(item.payload, {
          queueItemId: item.queueItemId,
          agentMode: item.agentMode,
        })) ?? {
          status: 'rejected',
          code: 'skill_missing',
          message: 'Queued Skill execution is unavailable.',
        };
      } catch (error) {
        return this.failQueuedItem(item, active, error);
      }
      if (skillResolution.status === 'rejected') {
        return this.failQueuedItem(item, active, new Error(`${skillResolution.code}: ${skillResolution.message}`));
      }
      if (!queuedSkillSourceMatches(item.payload, skillResolution.launch)) {
        return this.failQueuedItem(item, active, new Error('skill_source_mismatch: queued Skill source changed.'));
      }
      skillLaunch = skillResolution.launch;
    }

    let launched: LaunchedQueueWork | undefined;
    try {
      await this.setAgentMode(item.agentMode);
      launched =
        item.payload.kind === 'prompt'
          ? mapPromptLaunch(await this.launchTurn(item.payload.text, active.controller))
          : await this.launchSkillInvocation(
              skillLaunch!,
              active.controller,
              item.interrupted === true,
            );
    } catch (error) {
      return this.failQueuedItem(item, active, error);
    }
    if (launched === undefined) {
      return this.failQueuedItem(item, active, new Error('Queue turn did not start.'));
    }
    let completion: QueueWorkCompletion;
    try {
      completion = await launched.completion;
    } catch (error) {
      return this.failQueuedItem(item, active, error);
    }
    if (completion.durableTurn) await this.recordTurn(active.session.id);
    if (completion.ioUncertain === true) {
      return this.freezeQueuedItemAfterArchiveUncertainty(item, active, completion.message);
    }
    if (completion.status !== 'completed' || completion.state.status !== 'idle') {
      return this.failQueuedItem(
        item,
        active,
        new Error(completion.message ?? `Queue turn ended with status ${completion.state.status}.`),
      );
    }
    const queue = active.queue;
    let completed = await queue.complete(item.queueItemId);
    if (completed.status === 'not_committed') {
      completed = await queue.complete(item.queueItemId, { mutationId: completed.mutationId });
    }
    this.publishQueue(active);
    if (completed.status !== 'committed') {
      this.setQueueDrainInhibited(active.session.id, true);
      this.reportQueueFailure(new Error(queueCommitFailure(completed)));
      return false;
    }
    return true;
  }

  private async launchSkillInvocation(
    launch: Extract<QueuedSkillResolution, { status: 'ready' }>['launch'],
    controller: RuntimeSessionController = this.workspace.getActiveController(),
    resumeSkillRun = false,
  ): Promise<LaunchedQueueWork | undefined> {
    if (this.disposing) return undefined;
    if (launch.kind === 'shared') {
      return mapPromptLaunch(await this.launchTurn(
        launch.invocation.providerContent,
        controller,
        {
          uiText: launch.invocation.uiText,
          provenance: 'skill-invocation',
          skillCatalog: launch.catalog,
        },
      ));
    }
    if (this.isActiveFor(controller)) return undefined;
    if (controller.submitSkillInvocation === undefined) {
      throw new Error('Isolated Skill execution is unavailable in this session.');
    }
    this.starting = true;
    try {
      const iterator = controller.submitSkillInvocation(
        launch.invocation,
        launch.definition,
        resumeSkillRun ? { resumeSkillRun: true } : {},
      )[Symbol.asyncIterator]();
      const completion = this.consumeSkillTurn(iterator, controller);
      const stateCompletion = completion.then((result) => result.state);
      this.activeCompletion = stateCompletion;
      const clearActive = (): void => {
        if (this.activeCompletion === stateCompletion) this.activeCompletion = undefined;
      };
      void stateCompletion.then(clearActive, clearActive);
      return { completion };
    } finally {
      this.starting = false;
    }
  }

  private async consumeSkillTurn(
    iterator: AsyncIterator<ChatSessionEvent, SkillInvocationSubmissionResult>,
    controller: RuntimeSessionController,
  ): Promise<QueueWorkCompletion> {
    while (true) {
      const next = await iterator.next();
      if (!next.done) {
        this.publishChat(next.value.state, controller);
        continue;
      }
      const state = controller.getState();
      if (next.value.status === 'committed' && next.value.result.status === 'completed') {
        return { state, status: 'completed', durableTurn: true };
      }
      const message =
        next.value.status === 'rejected'
          ? next.value.message
          : next.value.status === 'committed'
            ? skillResultFailureMessage(next.value.result)
            : `Skill turn persistence is ${next.value.status}.`;
      const ioUncertain =
        next.value.status === 'uncertain' || state.lastError?.code === 'archive_io_uncertain';
      return {
        state,
        status: 'failed',
        durableTurn: next.value.status === 'committed',
        message,
        ...(ioUncertain ? { ioUncertain: true as const } : {}),
      };
    }
  }

  private async freezeQueuedItemAfterArchiveUncertainty(
    _item: SessionQueueItem,
    active: ActiveSessionWorkspaceContext<RuntimeSessionController>,
    message: string | undefined,
  ): Promise<boolean> {
    this.archiveFaultedSessions.add(active.session.id);
    this.setQueueDrainInhibited(active.session.id, true);
    const paused = await this.pauseQueueWithRetry(active.queue);
    this.setQueueDrainInhibited(active.session.id, true);
    this.publishQueue(active);
    if (paused.status !== 'committed') {
      this.reportQueueFailure(new Error(queueCommitFailure(paused)));
      return false;
    }
    this.reportQueueFailure(new Error(message ?? 'Child Skill archive state is uncertain; Queue drain is frozen.'));
    return false;
  }

  private async failQueuedItem(
    item: SessionQueueItem,
    active: ActiveSessionWorkspaceContext<RuntimeSessionController>,
    error: unknown,
  ): Promise<boolean> {
    this.setQueueDrainInhibited(active.session.id, true);
    try {
      this.assertSessionExecutionReady(active.session.id);
      active.controller.assertExecutionReady?.();
    } catch (gateError) {
      if (gateError instanceof ArchiveIoUncertainError) {
        return this.freezeQueuedItemAfterArchiveUncertainty(item, active, errorMessage(gateError));
      }
      this.publishQueue(active);
      this.reportQueueFailure(gateError);
      return false;
    }
    try {
      const queue = active.queue;
      let failed = await queue.fail(item.queueItemId);
      if (failed.status === 'not_committed') {
        failed = await queue.fail(item.queueItemId, { mutationId: failed.mutationId });
      }
      this.publishQueue(active);
      if (failed.status !== 'committed') {
        this.reportQueueFailure(new Error(queueCommitFailure(failed)));
        return false;
      }
      this.setQueueDrainInhibited(active.session.id, false);
    } catch (gateError) {
      this.publishQueue(active);
      this.reportQueueFailure(gateError);
      return false;
    }
    this.reportQueueFailure(error);
    return false;
  }

  private async addSkillToQueue(
    active: ActiveSessionWorkspaceContext<RuntimeSessionController>,
    payload: SessionQueueSkillPayload,
    identity: QueueAddIdentity,
  ): Promise<RouteAcceptance> {
    try {
      this.assertSessionExecutionReady(active.session.id);
      const { queue } = active;
      queue.assertReady();
      let result = await queue.addSkill(payload, active.session.agentMode, identity);
      if (result.status === 'not_committed') {
        result = await queue.addSkill(payload, active.session.agentMode, {
          mutationId: result.mutationId,
          queueItemId: result.queueItemId,
        });
      }
      this.publishQueue(active);
      if (result.status !== 'committed') return { accepted: false, reason: queueCommitFailure(result) };
      if (
        !this.isQueueDrainInhibited(active.session.id) &&
        !this.queueDraining &&
        !this.isActiveFor(active.controller) &&
        !queue.snapshot().paused
      ) {
        this.scheduleQueueDrain();
      }
      return { accepted: true };
    } catch (error) {
      return { accepted: false, reason: errorMessage(error) };
    }
  }

  private publishChat(
    state: ChatSessionState,
    controller: RuntimeSessionController = this.workspace.getActiveController(),
  ): void {
    const activeRun = controller.getActiveRun();
    if (activeRun !== undefined) {
      this.runtime.dispatch({
        type: 'run.changed',
        run: { id: activeRun.id, phase: activeRun.phase, reviewActive: false },
      });
    }
    this.runtime.dispatch({ type: 'chat.changed', state });
    if (controller === this.workspace.getActiveController()) {
      const skills = this.options.getSkillRuntimeSnapshot?.(controller);
      if (skills !== undefined) {
        this.runtime.dispatch({
          type: 'skills.changed',
          sessionId: this.workspace.getActiveSnapshot().id,
          skills,
        });
      }
    }
  }

  private publishQueue(active?: ActiveSessionWorkspaceContext<RuntimeSessionController>): void {
    const queue = active?.queue ?? this.workspace.getActiveQueue();
    this.runtime.dispatch({
      type: 'queue.changed',
      queue: toRuntimeQueue(queue.snapshot(), this.queueDraining),
    });
  }

  private async recordTurn(expectedSessionId?: string): Promise<void> {
    try {
      await this.workspace.recordTurn(expectedSessionId);
      const controller = this.workspace.getActiveController();
      const skills = this.options.getSkillRuntimeSnapshot?.(controller);
      this.runtime.dispatch({
        type: 'session.updated',
        session: this.workspace.getActiveSnapshot(),
        queue: toRuntimeQueue(this.workspace.getActiveQueue().snapshot(), this.queueDraining),
        ...(skills === undefined ? {} : { skills }),
      });
    } catch (error) {
      this.runtime.dispatch({
        type: 'command.error',
        error: { code: 'session_persist_failed', message: errorMessage(error), at: Date.now() },
      });
    }
  }

  private async reportTurnFailure(error: unknown): Promise<void> {
    const queue = this.workspace.getActiveQueue();
    if (queue.snapshot().items.length > 0) {
      const paused = await this.pauseQueueWithRetry(queue).catch(() => undefined);
      this.publishQueue();
      if (paused !== undefined && paused.status !== 'committed') {
        this.reportQueueFailure(new Error(queueCommitFailure(paused)));
      }
    }
    this.runtime.dispatch({
      type: 'agent.error',
      error: { code: 'unknown_error', message: errorMessage(error), retryable: false },
    });
  }

  private async pauseQueueWithRetry(
    queue: SessionQueueStore,
    sessionId = this.workspace.getActiveSnapshot().id,
  ): Promise<QueueMutationResult> {
    this.setQueueDrainInhibited(sessionId, true);
    let result = await queue.pause();
    if (result.status === 'not_committed') {
      result = await queue.pause({ mutationId: result.mutationId });
    }
    if (result.status === 'committed') this.setQueueDrainInhibited(sessionId, false);
    return result;
  }

  private async pauseQueueForSession(sessionId: string, queue: SessionQueueStore): Promise<void> {
    this.setQueueDrainInhibited(sessionId, true);
    if (queue.snapshot().items.length === 0) {
      this.setQueueDrainInhibited(sessionId, false);
      return;
    }
    const result = await this.pauseQueueWithRetry(queue, sessionId);
    if (
      this.workspace.getActiveSnapshot().id === sessionId &&
      this.workspace.getActiveQueue() === queue
    ) {
      this.publishQueue();
    }
    if (result.status !== 'committed') throw new Error(queueCommitFailure(result));
  }

  private reportQueueFailure(error: unknown): void {
    const queue = this.workspace.getActiveQueue().snapshot();
    const drainState = queue.state === 'ready' && queue.paused ? 'paused' : 'stopped';
    this.runtime.dispatch({
      type: 'command.output.appended',
      output: {
        id: `queue-failed-${Date.now()}`,
        command: 'queue',
        content: `Queue drain ${drainState}: ${errorMessage(error)}`,
        createdAt: Date.now(),
      },
    });
  }

  private serializeAdmission<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposing) return Promise.reject(new Error('runtime_disposing'));
    const result = this.admissionPending.then(() => {
      if (this.disposing) throw new Error('runtime_disposing');
      return operation();
    });
    this.admissionPending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private isActive(): boolean {
    return this.isActiveFor(this.workspace.getActiveController());
  }

  private isQueueDrainInhibited(sessionId = this.workspace.getActiveSnapshot().id): boolean {
    return this.queueDrainInhibitedSessions.has(sessionId);
  }

  private assertSessionExecutionReady(sessionId: string): void {
    if (this.archiveFaultedSessions.has(sessionId)) throw new ArchiveIoUncertainError();
  }

  private setQueueDrainInhibited(sessionId: string, inhibited: boolean): void {
    if (inhibited) {
      this.queueDrainInhibitedSessions.add(sessionId);
    } else {
      this.queueDrainInhibitedSessions.delete(sessionId);
    }
  }

  private async awaitPresentedIdleSettlement(): Promise<void> {
    if (this.runtime.getSnapshot().run.phase !== 'idle' || this.queueDraining || this.starting) return;
    await this.activeCompletion?.catch(() => undefined);
    await this.activeSettlement?.catch(() => undefined);
  }

  private isActiveFor(controller: RuntimeSessionController): boolean {
    return (
      this.starting ||
      this.activeCompletion !== undefined ||
      this.activeSettlement !== undefined ||
      this.runtime.getSnapshot().run.reviewActive ||
      controller.getActiveRun() !== undefined
    );
  }
}

function toRuntimeQueue(queue: SessionQueueSnapshot, draining: boolean): import('./types.js').QueueSnapshot {
  return {
    count: queue.items.length,
    paused: queue.paused,
    draining,
    version: queue.version,
  };
}

function mapPromptLaunch(launched: LaunchedTurn | undefined): LaunchedQueueWork | undefined {
  if (launched === undefined) return undefined;
  return {
    completion: launched.completion.then((state) => ({
      state,
      status: state.status === 'idle' ? ('completed' as const) : ('failed' as const),
      durableTurn: true,
      ...(state.status === 'idle' ? {} : { message: `Queue turn ended with status ${state.status}.` }),
    })),
  };
}

function queuedSkillSourceMatches(
  payload: SessionQueueSkillPayload,
  launch: Extract<QueuedSkillResolution, { status: 'ready' }>['launch'],
): boolean {
  if (launch.kind === 'shared') {
    return launch.invocation.name === payload.name && launch.invocation.sourceId === payload.sourceId;
  }
  return (
    launch.invocation.name === payload.name &&
    launch.invocation.sourceId === payload.sourceId &&
    launch.definition.name === payload.name &&
    launch.definition.source.sourceId === payload.sourceId
  );
}

function skillResultFailureMessage(
  result: Extract<SkillInvocationSubmissionResult, { status: 'committed' }>['result'],
): string {
  if (result.status === 'failed') return result.message;
  if (result.status === 'stopped') return result.reason;
  return 'Queued Skill did not complete successfully.';
}

function isAgentMode(value: string): value is AgentMode {
  return value === 'default' || value === 'plan';
}

function queueCommitFailure(result: Pick<QueueMutationResult, 'status' | 'mutationId'>): string {
  return result.status === 'uncertain'
    ? `Queue mutation ${result.mutationId} is uncertain; Queue is frozen.`
    : `Queue mutation ${result.mutationId} was not committed.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
