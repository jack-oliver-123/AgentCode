import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  InteractionCoordinator,
  type InteractionRequest,
} from '../../../src/app/interaction/InteractionCoordinator.js';
import type { MemoryManager } from '../../../src/app/memory/MemoryManager.js';
import type { PermissionManager } from '../../../src/app/permissions/PermissionManager.js';
import type { ReviewRunner } from '../../../src/app/review/ReviewRunner.js';
import type { FrozenReviewTarget } from '../../../src/app/review/targetFreeze.js';
import {
  AppCommandExecutor,
  type SkillCommandRuntimePort,
} from '../../../src/app/runtime/AppCommandExecutor.js';
import { AppRuntime } from '../../../src/app/runtime/AppRuntime.js';
import type { AppSessionRuntime, RuntimeSessionController } from '../../../src/app/runtime/AppSessionRuntime.js';
import type { SessionWorkspace } from '../../../src/app/session/SessionWorkspace.js';
import type { SkillCatalogSnapshot, SkillDefinition } from '../../../src/app/skills/types.js';
import type { CommandContext } from '../../../src/commands/context.js';
import type { CommandAction, CommandOperation } from '../../../src/commands/types.js';
import { ArchiveIoUncertainError } from '../../../src/session/SessionArchive.js';

const target: FrozenReviewTarget = {
  kind: 'worktree',
  input: { kind: 'worktree' },
  repoRoot: 'C:\repo',
  baseSha: 'head',
  headSha: 'head',
  diff: '+bug',
  diffHash: 'a'.repeat(64),
  metadata: {},
  frozenAt: 1,
};

describe('AppCommandExecutor review lifecycle', () => {
  it('starts Review asynchronously, accepts Review Steer, and Stop restores the prior mode', async () => {
    const runtime = new AppRuntime({ mode: 'plan', session: sessionSnapshot() });
    const setModeCap = vi.fn(async () => permissionSnapshot());
    const permissions = {
      snapshot: permissionSnapshot,
      setModeCap,
    } as unknown as PermissionManager;
    const recordExternalSteer = vi.fn(async (_runId: string, text: string) => ({
      id: 'steer-1',
      text,
      createdAt: 2,
    }));
    const pauseEntered = createDeferred<void>();
    const pauseRelease = createDeferred<void>();
    const pauseQueue = vi.fn(async () => {
      pauseEntered.resolve();
      await pauseRelease.promise;
    });
    const drainQueueIfReady = vi.fn();
    const runWhenIdleForSession = vi.fn(async <T>(expectedSessionId: string, operation: () => Promise<T>) => {
      if (expectedSessionId !== 'session-a') throw new Error('Active session changed.');
      if (runtime.getSnapshot().run.phase !== 'idle') throw new Error('A run or Queue drain is active.');
      return operation();
    });
    const sessions = {
      recordExternalSteer,
      pauseQueue,
      runWhenIdleForSession,
      drainQueueIfReady,
    } as unknown as AppSessionRuntime;
    const workspace = {
      getActiveSnapshot: sessionSnapshot,
    } as unknown as SessionWorkspace<RuntimeSessionController>;
    let capturedSignal: AbortSignal | undefined;
    let consumeSteer: (() => readonly { id: string; text: string; createdAt: number }[]) | undefined;
    const reviewRunner = {
      run: vi.fn(async (_target: FrozenReviewTarget, signal?: AbortSignal, consume?: typeof consumeSteer) => {
        capturedSignal = signal;
        consumeSteer = consume;
        return new Promise<never>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
      }),
    } as unknown as ReviewRunner;
    const interactions = new InteractionCoordinator({
      getState: () => ({
        sessionId: 'session-a',
        activeRunExists: runtime.getSnapshot().run.phase !== 'idle',
        agentMode: runtime.getSnapshot().mode,
        reviewActive: runtime.getSnapshot().run.reviewActive,
      }),
      execute: async () => undefined,
    });
    const executor = new AppCommandExecutor({
      runtime,
      sessions,
      workspace,
      interactions,
      permissions,
      memory: {} as MemoryManager,
      freezeReviewTarget: async () => target,
      reviewRunner,
      now: () => 10,
    });
    const action: CommandAction = {
      type: 'start_review',
      idempotencyKey: 'review-1',
      target: { kind: 'worktree' },
    };
    const operation: CommandOperation = { kind: 'review.worktree' };
    const context = commandContext(runtime);

    await executor.preflight(action, context, operation);
    await expect(executor.commit(action, context, operation)).resolves.toBeUndefined();
    expect(runtime.getSnapshot()).toMatchObject({
      mode: 'plan',
      displayMode: 'review',
      run: { id: 'review-1', phase: 'streaming', reviewActive: true },
    });
    expect(capturedSignal?.aborted).toBe(false);

    await executor.commit(
      { type: 'steer', idempotencyKey: 'review-steer', text: 'check the race' },
      context,
      { kind: 'steer' },
    );
    expect(recordExternalSteer).toHaveBeenCalledWith('review-1', 'check the race');
    expect(consumeSteer?.()).toEqual([{ id: 'steer-1', text: 'check the race', createdAt: 2 }]);

    const stop = executor.commit(
      { type: 'stop_run', idempotencyKey: 'review-stop' },
      context,
      { kind: 'stop' },
    );
    await pauseEntered.promise;
    await waitFor(() => runtime.getSnapshot().run.reviewActive === false);
    const drainsBeforePauseCommit = drainQueueIfReady.mock.calls.length;
    pauseRelease.resolve();
    await stop;
    expect(capturedSignal?.aborted).toBe(true);
    expect(pauseQueue).toHaveBeenCalledOnce();
    expect(drainsBeforePauseCommit).toBe(0);
    expect(drainQueueIfReady).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({ mode: 'plan', displayMode: 'plan' });
    expect(runtime.getSnapshot().notice?.text).toBe('Review stopped.');
    expect(setModeCap).toHaveBeenCalledWith({ agentMode: 'plan', reviewActive: true });
    expect(setModeCap).toHaveBeenCalledWith({ agentMode: 'plan', reviewActive: false });
    expect(runWhenIdleForSession).toHaveBeenCalledWith('session-a', expect.any(Function));
  });

  it('makes Review preflight cancellable before git or gh returns', async () => {
    const runtime = new AppRuntime({ mode: 'default', session: { ...sessionSnapshot(), agentMode: 'default' } });
    const setModeCap = vi.fn(async () => permissionSnapshot());
    const permissions = { snapshot: permissionSnapshot, setModeCap } as unknown as PermissionManager;
    const pauseQueue = vi.fn(async () => undefined);
    const runWhenIdleForSession = vi.fn(async <T>(expectedSessionId: string, operation: () => Promise<T>) => {
      if (expectedSessionId !== 'session-a') throw new Error('Active session changed.');
      if (runtime.getSnapshot().run.phase !== 'idle') throw new Error('A run or Queue drain is active.');
      return operation();
    });
    const sessions = { pauseQueue, runWhenIdleForSession } as unknown as AppSessionRuntime;
    const workspace = { getActiveSnapshot: sessionSnapshot } as unknown as SessionWorkspace<RuntimeSessionController>;
    const reviewRunner = { run: vi.fn() } as unknown as ReviewRunner;
    const preflightStarted = createDeferred<AbortSignal>();
    const freezeReviewTarget = vi.fn((_input, signal?: AbortSignal) => {
      if (signal === undefined) return Promise.reject(new Error('missing preflight signal'));
      preflightStarted.resolve(signal);
      return new Promise<FrozenReviewTarget>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('preflight cancelled')), { once: true });
      });
    });
    const interactions = new InteractionCoordinator({
      getState: () => ({
        sessionId: 'session-a',
        activeRunExists: runtime.getSnapshot().run.phase !== 'idle',
        agentMode: runtime.getSnapshot().mode,
        reviewActive: runtime.getSnapshot().run.reviewActive,
      }),
      execute: async () => undefined,
    });
    const executor = new AppCommandExecutor({
      runtime,
      sessions,
      workspace,
      interactions,
      permissions,
      memory: {} as MemoryManager,
      freezeReviewTarget,
      reviewRunner,
    });
    const action: CommandAction = {
      type: 'start_review',
      idempotencyKey: 'review-preflight',
      target: { kind: 'pr', target: '42' },
    };
    const preflight = executor.preflight(action, commandContext(runtime), { kind: 'review.pr' });
    const signal = await preflightStarted.promise;
    expect(runtime.getSnapshot().run).toMatchObject({ id: 'review-preflight', reviewActive: true });

    await executor.commit(
      { type: 'stop_run', idempotencyKey: 'stop-preflight' },
      commandContext(runtime),
      { kind: 'stop' },
    );

    await expect(preflight).rejects.toThrow('preflight cancelled');
    expect(signal.aborted).toBe(true);
    expect(pauseQueue).toHaveBeenCalledOnce();
    expect(reviewRunner.run).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().run).toMatchObject({ phase: 'idle', reviewActive: false });
    expect(setModeCap).toHaveBeenCalledWith({ agentMode: 'default', reviewActive: true });
    expect(setModeCap).toHaveBeenCalledWith({ agentMode: 'default', reviewActive: false });
  });
});

describe('AppCommandExecutor Queue commands', () => {
  it('routes direct and confirmed remove/clear through the session archive gate', async () => {
    const harness = skillHarness();
    harness.queueRemove.mockRejectedValue(new ArchiveIoUncertainError());
    harness.queueClear.mockRejectedValue(new ArchiveIoUncertainError());
    const context = commandContext(harness.runtime);

    await expect(harness.executor.commit({
      type: 'queue_remove',
      idempotencyKey: 'direct-remove',
      index: 1,
      expectedVersion: 0,
    }, context, { kind: 'queue.remove' })).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });
    await expect(harness.executor.commit({
      type: 'queue_clear',
      idempotencyKey: 'direct-clear',
      expectedVersion: 0,
    }, context, { kind: 'queue.clear' })).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });

    const requestBase = {
      createdAt: 1,
      sessionId: 'session-a',
      activeRunPolicy: 'immediate' as const,
      allowedInReadonly: true,
    };
    await expect(harness.executor.executeInteraction({
      ...requestBase,
      id: 'confirm-remove',
      idempotencyKey: 'confirmed-remove',
      operation: 'queue.remove',
      kind: 'confirm-queue-remove',
      index: 1,
      queueVersion: 0,
    }, { kind: 'confirmed' })).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });
    await expect(harness.executor.executeInteraction({
      ...requestBase,
      id: 'confirm-clear',
      idempotencyKey: 'confirmed-clear',
      operation: 'queue.clear',
      kind: 'confirm-queue-clear',
      queueVersion: 0,
    }, { kind: 'confirmed' })).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });

    expect(harness.queueRemove).toHaveBeenCalledTimes(2);
    expect(harness.queueRemove).toHaveBeenNthCalledWith(1, 1, {
      expectedSessionId: 'session-a',
      expectedVersion: 0,
      identity: { mutationId: expect.any(String) },
    });
    expect(harness.queueRemove).toHaveBeenNthCalledWith(2, 1, {
      expectedSessionId: 'session-a',
      expectedVersion: 0,
      identity: { mutationId: expect.any(String) },
    });
    expect(harness.queueClear).toHaveBeenCalledTimes(2);
    expect(harness.queueClear).toHaveBeenNthCalledWith(1, {
      expectedSessionId: 'session-a',
      expectedVersion: 0,
      identity: { mutationId: expect.any(String) },
    });
    expect(harness.queueClear).toHaveBeenNthCalledWith(2, {
      expectedSessionId: 'session-a',
      expectedVersion: 0,
      identity: { mutationId: expect.any(String) },
    });
  });
});

describe('AppCommandExecutor Skill commands', () => {
  it('revalidates the exact catalog target at preflight and commit before an idle invocation', async () => {
    const harness = skillHarness();
    const action = invokeSkillAction();

    await harness.executor.preflight(action, commandContext(harness.runtime), { kind: 'skill.invoke' });
    await expect(harness.executor.commit(action, commandContext(harness.runtime), { kind: 'skill.invoke' }))
      .resolves.toBeUndefined();

    expect(harness.skills.getCatalogSnapshot).toHaveBeenCalledTimes(2);
    expect(harness.skills.prepareInvocation).toHaveBeenCalledWith({
      operationId: 'skill-1',
      sessionId: 'session-a',
      agentMode: 'default',
      definition: harness.definition,
      rawArguments: 'ship this',
      argv: ['ship', 'this'],
      uiText: '/commit ship this',
    });
    expect(harness.queueAddSkill).not.toHaveBeenCalled();
  });

  it.each([
    ['generation', { catalogGeneration: 8 }],
    ['source', { sourceId: 'project-agentcode:commit:commit' }],
    ['package hash', { packageHash: 'f'.repeat(64) }],
  ])('rejects a stale Skill %s during preflight without invoking or queueing', async (_label, override) => {
    const harness = skillHarness();
    const action = { ...invokeSkillAction(), ...override } as CommandAction;

    await expect(harness.executor.preflight(action, commandContext(harness.runtime), { kind: 'skill.invoke' }))
      .rejects.toThrow(/catalog changed|target changed/i);
    expect(harness.skills.prepareInvocation).not.toHaveBeenCalled();
    expect(harness.queueAddSkill).not.toHaveBeenCalled();
  });

  it('rejects a catalog change between preflight and commit', async () => {
    const harness = skillHarness();
    const action = invokeSkillAction();

    await harness.executor.preflight(action, commandContext(harness.runtime), { kind: 'skill.invoke' });
    harness.setCatalog(skillCatalog(8, [{ ...harness.definition, packageHash: 'f'.repeat(64) }]));

    await expect(harness.executor.commit(action, commandContext(harness.runtime), { kind: 'skill.invoke' }))
      .rejects.toThrow(/catalog changed/i);
    expect(harness.skills.prepareInvocation).not.toHaveBeenCalled();
    expect(harness.queueAddSkill).not.toHaveBeenCalled();
  });

  it('rejects a session switch between preflight and commit without preparing the Skill', async () => {
    const harness = skillHarness();
    const action = invokeSkillAction();
    const context = commandContext(harness.runtime);

    await harness.executor.preflight(action, context, { kind: 'skill.invoke' });
    harness.setActiveSession('session-b');

    await expect(harness.executor.commit(action, context, { kind: 'skill.invoke' }))
      .rejects.toThrow('Active session changed');
    expect(harness.skills.prepareInvocation).not.toHaveBeenCalled();
    expect(harness.queueAddSkill).not.toHaveBeenCalled();
  });

  it('writes a typed Queue item during an active run and never activates the Skill', async () => {
    const harness = skillHarness();
    harness.runtime.dispatch({
      type: 'run.changed',
      run: { id: 'run-1', phase: 'streaming', reviewActive: false },
    });
    const action = invokeSkillAction();

    await harness.executor.preflight(action, commandContext(harness.runtime), { kind: 'skill.invoke' });
    await harness.executor.commit(action, commandContext(harness.runtime), { kind: 'skill.invoke' });

    expect(harness.queueAddSkill).toHaveBeenCalledWith({
      kind: 'skill',
      name: 'commit',
      sourceId: sourceId('commit'),
      rawArguments: 'ship this',
      argv: ['ship', 'this'],
    }, {
      mutationId: queueIdentity('skill-1'),
      queueItemId: queueIdentity('skill-1'),
    });
    expect(harness.skills.prepareInvocation).not.toHaveBeenCalled();
  });

  it.each([
    ['generation', (definition: SkillDefinition) => skillCatalog(8, [definition])],
    ['source', (definition: SkillDefinition) => skillCatalog(7, [{
      ...definition,
      source: { ...definition.source, sourceId: 'project-agentcode:commit:commit' },
    }])],
    ['package hash', (definition: SkillDefinition) => skillCatalog(7, [{
      ...definition,
      packageHash: 'f'.repeat(64),
    }])],
  ])('rejects a stale Skill %s before active-run Queue persistence', async (_label, changedCatalog) => {
    const harness = skillHarness();
    const action = invokeSkillAction();
    const context = commandContext(harness.runtime);

    await harness.executor.preflight(action, context, { kind: 'skill.invoke' });
    harness.runtime.dispatch({
      type: 'run.changed',
      run: { id: 'run-1', phase: 'streaming', reviewActive: false },
    });
    harness.setCatalog(changedCatalog(harness.definition));

    await expect(harness.executor.commit(action, context, { kind: 'skill.invoke' }))
      .rejects.toThrow(/catalog changed|target changed/i);
    expect(harness.queueAddSkill).not.toHaveBeenCalled();
    expect(harness.skills.prepareInvocation).not.toHaveBeenCalled();
  });

  it('revalidates deactivation and refreshes completion after deactivate and reload', async () => {
    const refresh = vi.fn(async () => undefined);
    const harness = skillHarness(refresh);
    const deactivate: CommandAction = {
      type: 'deactivate_skill',
      idempotencyKey: 'deactivate-1',
      sessionId: 'session-a',
      name: 'commit',
      catalogGeneration: 7,
    };
    const reload: CommandAction = { type: 'reload_skills', idempotencyKey: 'reload-1' };

    await harness.executor.preflight(deactivate, commandContext(harness.runtime), { kind: 'skills.deactivate' });
    await harness.executor.commit(deactivate, commandContext(harness.runtime), { kind: 'skills.deactivate' });
    await harness.executor.preflight(reload, commandContext(harness.runtime), { kind: 'skills.reload' });
    await harness.executor.commit(reload, commandContext(harness.runtime), { kind: 'skills.reload' });

    expect(harness.skills.deactivate).toHaveBeenCalledWith({
      operationId: 'deactivate-1',
      sessionId: 'session-a',
      name: 'commit',
    });
    expect(harness.skills.reload).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenNthCalledWith(1, 'skills');
    expect(refresh).toHaveBeenNthCalledWith(2, 'skills');
  });

  it('routes session-picker settlement through idle admission', async () => {
    const harness = skillHarness();
    harness.runWhenIdleForSession.mockRejectedValueOnce(new Error('A run or Queue drain is active.'));
    const request: InteractionRequest = {
      id: 'picker-1',
      createdAt: 1,
      kind: 'session-picker',
      idempotencyKey: 'picker-1',
      sessionId: 'session-a',
      operation: 'session.picker',
      activeRunPolicy: 'reject',
      allowedInReadonly: false,
      choices: [],
    };

    await expect(harness.executor.executeInteraction(request, { kind: 'selected', value: 'session-b' }))
      .rejects.toThrow('run or Queue drain');
    expect(harness.resumeSession).not.toHaveBeenCalled();
  });

  it('rejects a stale session-picker after another session transition wins admission', async () => {
    const harness = skillHarness();
    harness.setActiveSession('session-c');
    const request: InteractionRequest = {
      id: 'picker-2',
      createdAt: 1,
      kind: 'session-picker',
      idempotencyKey: 'picker-2',
      sessionId: 'session-a',
      operation: 'session.picker',
      activeRunPolicy: 'reject',
      allowedInReadonly: false,
      choices: [],
    };

    await expect(harness.executor.executeInteraction(request, { kind: 'selected', value: 'session-b' }))
      .rejects.toThrow('Active session changed');
    expect(harness.resumeSession).not.toHaveBeenCalled();
    expect(harness.runWhenIdleForSession).toHaveBeenCalledWith('session-a', expect.any(Function));
  });

  it('does not establish Review state after a prior session transition wins admission', async () => {
    const harness = skillHarness();
    harness.runWhenIdleForSession.mockImplementationOnce(async (expectedSessionId: string) => {
      harness.setActiveSession('session-c');
      throw new Error(`Active session changed: expected ${expectedSessionId}, got session-c.`);
    });
    const action: CommandAction = {
      type: 'start_review',
      idempotencyKey: 'review-stale-session',
      target: { kind: 'worktree' },
    };

    await expect(harness.executor.preflight(action, commandContext(harness.runtime), { kind: 'review.worktree' }))
      .rejects.toThrow('Active session changed');
    expect(harness.runtime.getSnapshot().run).toMatchObject({ phase: 'idle', reviewActive: false });
    expect(harness.runWhenIdleForSession).toHaveBeenCalledWith('session-a', expect.any(Function));
  });
});

function commandContext(runtime: AppRuntime): CommandContext {
  return {
    executionId: 'command-1',
    app: runtime.getSnapshot(),
    session: sessionSnapshot(),
    sessions: [],
    queue: {
      sessionId: 'session-a',
      version: 0,
      generation: 0,
      paused: false,
      restored: false,
      state: 'ready',
      diagnostics: [],
      items: [],
    },
    permissions: permissionSnapshot(),
    permissionRules: [],
    memory: {
      user: [],
      project: [],
      status: {
        autoNotesEnabled: false,
        counts: { user: 0, project: 0 },
        indexPaths: { user: '', project: '' },
        storagePaths: { user: '', project: '' },
      },
    },
    status: undefined,
  };
}

function sessionSnapshot() {
  return {
    id: 'session-a',
    createdAt: 1,
    updatedAt: 1,
    turnCount: 0,
    resumed: false,
    agentMode: 'plan' as const,
    selectedPermissionMode: 'normal' as const,
    archivePath: 'C:\repo\.agentcode\sessions\session-a.jsonl',
  };
}

function permissionSnapshot() {
  return {
    selectedMode: 'normal' as const,
    effectiveMode: 'readonly' as const,
    generation: 1,
    counts: { session: 0, project: 0, global: 0 },
  };
}

function skillHarness(refreshCompletionSources?: (source: 'sessions' | 'memory' | 'permissions' | 'skills') => Promise<void>) {
  const runtime = new AppRuntime({ mode: 'default', session: { ...sessionSnapshot(), agentMode: 'default' } });
  const definition = skillDefinition('commit');
  let currentCatalog = skillCatalog(7, [definition]);
  let activeSession = sessionSnapshot();
  const queueAddSkill = vi.fn(async (
    _payload: Parameters<AppSessionRuntime['queueAddSkill']>[0],
    _identity: Parameters<AppSessionRuntime['queueAddSkill']>[1],
  ) => ({ accepted: true as const }));
  const queueRemove = vi.fn(async (
    _index: Parameters<AppSessionRuntime['queueRemove']>[0],
    _input?: Parameters<AppSessionRuntime['queueRemove']>[1],
  ) => undefined);
  const queueClear = vi.fn(async (
    _input?: Parameters<AppSessionRuntime['queueClear']>[0],
  ) => undefined);
  const admitSkillCommand = vi.fn(async (
    input: Parameters<AppSessionRuntime['admitSkillCommand']>[0],
  ): ReturnType<AppSessionRuntime['admitSkillCommand']> => {
    await input.validate();
    if (runtime.getSnapshot().run.phase !== 'idle' || runtime.getSnapshot().queue.draining) {
      await queueAddSkill(input.payload, input.identity);
      return { accepted: true, disposition: 'queued' };
    }
    const prepared = await input.prepare({ sessionId: input.sessionId, agentMode: 'default' });
    return prepared.status === 'ready'
      ? { accepted: true, disposition: 'started' }
      : { accepted: false, reason: prepared.message };
  });
  const runForSession = vi.fn(async <T>(_sessionId: string, operation: () => Promise<T>) => operation());
  const runWhenIdle = vi.fn(async <T>(operation: () => Promise<T>) => operation());
  const runWhenIdleForSession = vi.fn(async <T>(expectedSessionId: string, operation: () => Promise<T>) => {
    if (activeSession.id !== expectedSessionId) {
      throw new Error(`Active session changed: expected ${expectedSessionId}, got ${activeSession.id}.`);
    }
    return runWhenIdle(operation);
  });
  const sessions = {
    admitSkillCommand,
    queueAddSkill,
    queueRemove,
    queueClear,
    runForSession,
    runWhenIdle,
    runWhenIdleForSession,
  } as unknown as AppSessionRuntime;
  const resumeSession = vi.fn();
  const workspace = {
    getActiveSnapshot: () => activeSession,
    resumeSession,
  } as unknown as SessionWorkspace<RuntimeSessionController>;
  const skills = {
    getCatalogSnapshot: vi.fn(() => currentCatalog),
    prepareInvocation: vi.fn(async () => ({
      status: 'ready' as const,
      launch: {
        kind: 'shared' as const,
        catalog: currentCatalog,
        invocation: {
          skillRunId: 'prepared-skill-run',
          name: definition.name,
          sourceId: definition.source.sourceId,
          packageHash: definition.packageHash,
          providerContent: 'prepared invocation',
          uiText: '/commit message',
          rawArguments: 'message',
          argv: ['message'],
          trigger: 'user' as const,
        },
      },
    })),
    deactivate: vi.fn(async () => ({ accepted: true as const })),
    reload: vi.fn(async () => currentCatalog),
  } satisfies SkillCommandRuntimePort;
  const permissions = { snapshot: permissionSnapshot } as unknown as PermissionManager;
  const interactions = new InteractionCoordinator({
    getState: () => ({
      sessionId: 'session-a',
      activeRunExists: runtime.getSnapshot().run.phase !== 'idle',
      agentMode: runtime.getSnapshot().mode,
      reviewActive: runtime.getSnapshot().run.reviewActive,
    }),
    execute: async () => undefined,
  });
  const executor = new AppCommandExecutor({
    runtime,
    sessions,
    workspace,
    interactions,
    permissions,
    memory: {} as MemoryManager,
    freezeReviewTarget: async () => target,
    reviewRunner: { run: vi.fn() } as unknown as ReviewRunner,
    skills,
    ...(refreshCompletionSources === undefined ? {} : { refreshCompletionSources }),
  });
  return {
    runtime,
    definition,
    skills,
    executor,
    queueAddSkill,
    queueRemove,
    queueClear,
    runWhenIdle,
    runWhenIdleForSession,
    resumeSession,
    setCatalog(snapshot: SkillCatalogSnapshot): void {
      currentCatalog = snapshot;
    },
    setActiveSession(sessionId: string): void {
      activeSession = { ...activeSession, id: sessionId };
    },
  };
}

function invokeSkillAction(): Extract<CommandAction, { type: 'invoke_skill' }> {
  return {
    type: 'invoke_skill',
    idempotencyKey: 'skill-1',
    sessionId: 'session-a',
    name: 'commit',
    sourceId: sourceId('commit'),
    packageHash: 'a'.repeat(64),
    catalogGeneration: 7,
    rawArguments: 'ship this',
    argv: ['ship', 'this'],
    uiText: '/commit ship this',
  };
}

function skillCatalog(generation: number, definitions: readonly SkillDefinition[]): SkillCatalogSnapshot {
  return {
    generation,
    effectiveByName: new Map(definitions.map((definition) => [definition.name, definition])),
    shadowed: [],
    quarantined: [],
    diagnostics: [],
    catalogPromptItems: definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      sourceLabel: definition.source.label,
      packageHash: definition.packageHash,
    })),
    watchState: 'ready',
  };
}

function skillDefinition(name: string): SkillDefinition {
  return {
    name,
    description: `${name} workflow`,
    body: `${name} instructions`,
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: 'shared',
    visibleTools: [],
    history: 'none',
    placeholders: [],
    source: {
      scope: 'bundled',
      sourceId: sourceId(name),
      relativePackagePath: name,
      label: 'bundled',
    },
    definitionHash: 'd'.repeat(64),
    packageHash: 'a'.repeat(64),
    resources: [],
  };
}

function sourceId(name: string): string {
  return `bundled:${name}:${name}`;
}

function queueIdentity(idempotencyKey: string): string {
  return `command_${createHash('sha256').update(idempotencyKey).digest('hex')}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition.');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}
