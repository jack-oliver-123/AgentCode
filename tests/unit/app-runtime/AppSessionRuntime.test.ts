import { type FileHandle, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRuntime } from '../../../src/app/runtime/AppRuntime.js';
import {
  AppSessionRuntime,
  type AppSessionRuntimeOptions,
  type RuntimeSessionController,
} from '../../../src/app/runtime/AppSessionRuntime.js';
import {
  SessionQueueStore,
  type SessionQueueFileIo,
} from '../../../src/app/session/SessionQueueStore.js';
import { SessionWorkspace } from '../../../src/app/session/SessionWorkspace.js';
import type { AgentMode } from '../../../src/app/runtime/types.js';
import type {
  RecordedSteerAcceptance,
  SessionControlAcceptance,
  SkillInvocationSubmissionResult,
  SubmitUserTextOptions,
} from '../../../src/session/ChatSessionController.js';
import { ArchiveIoUncertainError } from '../../../src/session/SessionArchive.js';
import type { RestoredSession } from '../../../src/session/SessionRestore.js';
import type { ChatSessionEvent, ChatSessionState } from '../../../src/session/types.js';
import type {
  SkillCatalogSnapshot,
  SkillDefinition,
  SkillInvocation,
} from '../../../src/app/skills/types.js';

const roots: string[] = [];

vi.setConfig({ testTimeout: 30_000 });

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('AppSessionRuntime', () => {
  it('persists Queue input before acceptance and drains it in FIFO order', async () => {
    const harness = await createHarness();

    await expect(harness.sessions.queueAdd('first task')).resolves.toEqual({ accepted: true });
    await waitFor(() => harness.controller.submitted.length === 1);
    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { payload: { kind: 'prompt', text: 'first task' }, status: 'running', agentMode: 'default' },
    ]);

    harness.controller.release();
    await waitFor(() => {
      const queue = harness.runtime.getSnapshot().queue;
      return queue.count === 0 && !queue.draining;
    });
    expect(harness.workspace.getActiveSnapshot().turnCount).toBe(1);
    expect(harness.runtime.getSnapshot().queue).toMatchObject({ count: 0, draining: false });
    await harness.workspace.close();
  });

  it('returns from queueRun before the turn completes and executes the frozen Agent mode', async () => {
    const onAgentModeChanged = vi.fn(async () => undefined);
    const harness = await createHarness({ onAgentModeChanged });
    await harness.workspace.getActiveQueue().pause();
    harness.sessions.publishCurrentState();
    await harness.sessions.setAgentMode('plan');
    await harness.sessions.queueAdd('planned task');
    await harness.sessions.setAgentMode('default');

    const run = harness.sessions.queueRun();
    await expect(run).resolves.toBeUndefined();
    await waitFor(() => harness.controller.submitted.length === 1);

    expect(harness.controller.submitted).toEqual([{ text: 'planned task', mode: 'plan' }]);
    expect(harness.workspace.getActiveSnapshot().agentMode).toBe('plan');
    expect(onAgentModeChanged).toHaveBeenLastCalledWith('plan');
    harness.controller.release();
    await waitFor(() => harness.workspace.getActiveQueue().snapshot().items.length === 0);
    await harness.workspace.close();
  });

  it('keeps a persisted item and pauses Queue when starting the turn fails', async () => {
    const harness = await createHarness({ failText: 'broken task' });

    await expect(harness.sessions.queueAdd('broken task')).resolves.toEqual({ accepted: true });
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('Queue drain paused') === true);

    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { payload: { kind: 'prompt', text: 'broken task' }, status: 'queued' },
    ]);
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).toContain('Queue drain paused');
    await harness.workspace.close();
  });

  it('reports a stopped drain when Queue failure persistence is uncertain instead of claiming it paused', async () => {
    let failQueuedReadBack = false;
    const queueIo = createMemoryQueueIo(async (filePath, buffer) => {
      if (!failQueuedReadBack || !filePath.includes('queue-v2')) return;
      const state = JSON.parse(buffer.toString('utf8')) as {
        paused?: boolean;
        items?: Array<{ status?: string }>;
        mutationHistory?: Array<{ operation?: string }>;
      };
      if (
        state.paused === true &&
        state.items?.some((item) => item.status === 'queued') &&
        state.mutationHistory?.at(-1)?.operation === 'fail'
      ) {
        throw new Error('injected failed-item read-back failure');
      }
    });
    const harness = await createHarness({ failText: 'broken task', queueIo });
    await harness.workspace.getActiveQueue().pause();
    await harness.sessions.queueAdd('broken task');
    failQueuedReadBack = true;

    await harness.sessions.queueRun();
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('Queue drain') === true);

    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      state: 'queue_io_uncertain',
      paused: true,
      items: [{ status: 'running' }],
    });
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).toContain('Queue drain stopped');
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).not.toContain('Queue drain paused');
    await harness.workspace.close();
  });

  it('archive execution gate 冻结时不把 queued item 置为 running，也不启动 Provider turn', async () => {
    const harness = await createHarness({ archiveBlocked: true });

    await expect(harness.sessions.queueAdd('must remain queued')).resolves.toEqual({ accepted: true });
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('Queue drain paused') === true);

    expect(harness.controller.submitted).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ payload: { kind: 'prompt', text: 'must remain queued' }, status: 'queued' }],
    });
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).toContain('Queue drain paused');
    await harness.workspace.close();
  });

  it('archive execution gate 冻结时拒绝直接 prompt，使 InputRouter 可以保留原输入', async () => {
    const harness = await createHarness({ archiveBlocked: true });

    await expect(harness.sessions.submitPrompt('must stay in composer')).resolves.toEqual({
      accepted: false,
      reason: 'Session archive is frozen in archive_io_uncertain state.',
    });
    expect(harness.controller.submitted).toEqual([]);
    expect(harness.controller.getState()).toMatchObject({ status: 'idle', messages: [] });
    await harness.workspace.close();
  });

  it('queueRun 在 archive fault 下保持 Queue paused 且不安排 drain', async () => {
    const harness = await createHarness();
    await harness.workspace.getActiveQueue().pause();
    harness.sessions.publishCurrentState();
    await harness.sessions.queueAdd('remain paused');
    harness.controller.blockArchive();

    await expect(harness.sessions.queueRun()).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.controller.submitted).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ payload: { kind: 'prompt', text: 'remain paused' }, status: 'queued' }],
    });
    await harness.workspace.close();
  });

  it('drainQueueIfReady 在 archive fault 下只暂停 Queue，不启动 queued turn', async () => {
    const harness = await createHarness();
    await harness.workspace.getActiveQueue().pause();
    await harness.sessions.queueAdd('do not drain');
    await harness.workspace.getActiveQueue().resume();
    harness.controller.blockArchive();

    harness.sessions.drainQueueIfReady();
    await waitFor(() => harness.workspace.getActiveQueue().snapshot().paused);

    expect(harness.controller.submitted).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { payload: { kind: 'prompt', text: 'do not drain' }, status: 'queued' },
    ]);
    await harness.workspace.close();
  });

  it('does not start queued work concurrently with Review and drains after Review succeeds', async () => {
    const harness = await createHarness();
    harness.runtime.dispatch({ type: 'review.started', runId: 'review-1' });

    await harness.sessions.queueAdd('after review');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.controller.submitted).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { payload: { kind: 'prompt', text: 'after review' }, status: 'queued' },
    ]);

    harness.runtime.dispatch({ type: 'review.finished' });
    harness.sessions.drainQueueIfReady();
    await waitFor(() => harness.controller.submitted.length === 1);
    harness.controller.release();
    await waitFor(() => harness.workspace.getActiveQueue().snapshot().items.length === 0);
    await harness.workspace.close();
  });

  it('pauses Queue during Stop even if the controller publishes an idle final state', async () => {
    const harness = await createHarness({ stopEndsIdle: true });
    await expect(harness.sessions.submitPrompt('active task')).resolves.toEqual({ accepted: true });
    await expect(harness.sessions.queueAdd('must remain queued')).resolves.toEqual({ accepted: true });

    await expect(harness.sessions.stopRun()).resolves.toEqual({ accepted: true });

    expect(harness.controller.submitted).toEqual([{ text: 'active task', mode: 'default' }]);
    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ payload: { kind: 'prompt', text: 'must remain queued' }, status: 'queued' }],
    });
    await harness.workspace.close();
  });

  it('binds Stop Queue finalization to the session that was stopped', async () => {
    const queueIo = createMemoryQueueIo();
    const harness = await createHarness({
      createSessionIds: ['session-a', 'session-b'],
      queueIo,
      loadSession: async () => ({ providerContext: [], messages: [], activities: [] }),
    });
    const oldQueue = harness.workspace.getActiveQueue();
    await expect(harness.sessions.submitPrompt('active task')).resolves.toEqual({ accepted: true });
    await expect(
      harness.sessions.queueAdd('old queued work', {
        mutationId: 'old_queue_add',
        queueItemId: 'old_queue_item',
      }),
    ).resolves.toEqual({ accepted: true });

    const stopGate = deferred<void>();
    const originalStop = harness.controller.stopRun.bind(harness.controller);
    vi.spyOn(harness.controller, 'stopRun').mockImplementation(async () => {
      const result = await originalStop();
      stopGate.resolve();
      await stopGate.release;
      return result;
    });

    const stop = harness.sessions.stopRun();
    await stopGate.entered;
    await expect(
      harness.sessions.runWhenIdleForSession(
        'session-a',
        () => harness.workspace.createSession({ name: 'next' }),
      ),
    ).resolves.toMatchObject({ kind: 'activated', session: { id: 'session-b' } });
    harness.sessions.publishCurrentState(true);

    const newQueue = harness.workspace.getActiveQueue();
    const newController = harness.workspace.getActiveController();
    await expect(
      harness.sessions.queueAdd('new queued work', {
        mutationId: 'new_queue_add',
        queueItemId: 'new_queue_item',
      }),
    ).resolves.toEqual({ accepted: true });
    stopGate.unblock();
    await expect(stop).resolves.toEqual({ accepted: true });

    expect(newQueue.snapshot()).toMatchObject({
      paused: false,
      items: [{ queueItemId: 'new_queue_item', status: 'queued' }],
    });
    await waitFor(() => newController.submitted.some(({ text }) => text === 'new queued work'));
    newController.release();
    await waitFor(() => newQueue.snapshot().items.length === 0 && !harness.runtime.getSnapshot().queue.draining);
    await expect(
      harness.sessions.runWhenIdleForSession(
        'session-b',
        () => harness.workspace.resumeSession('session-a'),
      ),
    ).resolves.toMatchObject({ kind: 'activated', session: { id: 'session-a' } });
    harness.sessions.publishCurrentState(true);

    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ queueItemId: 'old_queue_item', status: 'queued' }],
    });
    const restoredController = harness.workspace.getActiveController();
    await expect(harness.sessions.submitPrompt('restored prompt')).resolves.toEqual({ accepted: true });
    restoredController.release();
    await waitFor(() => restoredController.getActiveRun() === undefined);
    await harness.workspace.close();
  });

  it('completes a durably finished queued Skill when Stop races finalization and pauses only remaining work', async () => {
    const definition = isolatedDefinition('project:test', 'a'.repeat(64));
    const invocation = isolatedInvocation(definition);
    const harness = await createHarness({
      resolveQueuedSkill: vi.fn(async () => ({
        status: 'ready' as const,
        launch: { kind: 'isolated' as const, invocation, definition },
      })),
    });
    const queue = harness.workspace.getActiveQueue();
    await queue.pause();
    await harness.sessions.queueAddSkill(
      {
        kind: 'skill',
        name: 'test',
        sourceId: 'project:test',
        rawArguments: '',
        argv: [],
      },
      { mutationId: 'add-finished-skill', queueItemId: 'finished-skill' },
    );
    await harness.sessions.queueAdd('remaining prompt', {
      mutationId: 'add-remaining-prompt',
      queueItemId: 'remaining-prompt',
    });

    await harness.sessions.queueRun();
    await waitFor(() => harness.controller.submittedSkills.length === 1);
    await expect(harness.sessions.stopRun()).resolves.toEqual({ accepted: true });

    expect(harness.controller.submittedSkills).toHaveLength(1);
    expect(queue.snapshot()).toMatchObject({
      paused: true,
      items: [
        {
          queueItemId: 'remaining-prompt',
          status: 'queued',
          payload: { kind: 'prompt', text: 'remaining prompt' },
        },
      ],
    });

    await harness.sessions.queueRun();
    await waitFor(() => harness.controller.submitted.some(({ text }) => text === 'remaining prompt'));
    harness.controller.release();
    await waitFor(() => queue.snapshot().items.length === 0);
    await harness.workspace.close();
  });

  it('retries a failed direct-work pause with the same mutation id before considering Queue drain', async () => {
    const harness = await createHarness({ completionStatus: 'error' });
    const queue = harness.workspace.getActiveQueue();
    const originalPause = queue.pause.bind(queue);
    const pause = vi.spyOn(queue, 'pause');
    pause.mockResolvedValueOnce({ status: 'not_committed', mutationId: 'stable_direct_pause' });
    pause.mockImplementation((identity) => originalPause(identity));

    await expect(harness.sessions.submitPrompt('active task')).resolves.toEqual({ accepted: true });
    await expect(harness.sessions.queueAdd('must remain queued')).resolves.toEqual({ accepted: true });
    harness.controller.release();
    await waitFor(() => pause.mock.calls.length >= 2 || harness.controller.submitted.length >= 2);

    const submittedCount = harness.controller.submitted.length;
    const pauseCalls = pause.mock.calls.map(([identity]) => identity);
    if (submittedCount > 1) harness.controller.release();
    await harness.workspace.close();

    expect(pauseCalls).toEqual([
      undefined,
      { mutationId: 'stable_direct_pause' },
    ]);
    expect(submittedCount).toBe(1);
  });

  it('keeps automatic Queue drain inhibited after repeated direct-work pause failures', async () => {
    const harness = await createHarness({ completionStatus: 'error' });
    const queue = harness.workspace.getActiveQueue();
    const pause = vi.spyOn(queue, 'pause');
    pause
      .mockResolvedValueOnce({ status: 'not_committed', mutationId: 'stable_failed_pause' })
      .mockResolvedValueOnce({ status: 'not_committed', mutationId: 'stable_failed_pause' });

    await expect(harness.sessions.submitPrompt('active task')).resolves.toEqual({ accepted: true });
    await expect(harness.sessions.queueAdd('must remain queued')).resolves.toEqual({ accepted: true });
    harness.controller.release();
    await waitFor(() => pause.mock.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(harness.sessions.queueAdd('later queued task')).resolves.toEqual({ accepted: true });
    harness.sessions.drainQueueIfReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const submittedCount = harness.controller.submitted.length;
    if (submittedCount > 1) harness.controller.release();
    await harness.workspace.close();

    expect(pause.mock.calls.map(([identity]) => identity)).toEqual([
      undefined,
      { mutationId: 'stable_failed_pause' },
    ]);
    expect(submittedCount).toBe(1);
  });

  it('keeps a typed Skill dormant while queued and launches the isolated path only during drain', async () => {
    const definition = isolatedDefinition('project:test', 'b'.repeat(64));
    const invocation = isolatedInvocation(definition);
    const resolveQueuedSkill = vi.fn<NonNullable<AppSessionRuntimeOptions['resolveQueuedSkill']>>(async () => ({
      status: 'ready',
      launch: { kind: 'isolated', invocation, definition },
    }));
    const harness = await createHarness({ resolveQueuedSkill });
    await harness.workspace.getActiveQueue().pause();

    await expect(harness.sessions.queueAddSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '--changed',
      argv: ['--changed'],
    }, { mutationId: 'add_skill', queueItemId: 'skill_item' })).resolves.toEqual({ accepted: true });
    expect(resolveQueuedSkill).not.toHaveBeenCalled();
    expect(harness.controller.submittedSkills).toEqual([]);

    await harness.sessions.queueRun();
    await waitFor(() => harness.controller.submittedSkills.length === 1);
    expect(resolveQueuedSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'test', sourceId: 'project:test' }),
      { queueItemId: 'skill_item', agentMode: 'default' },
    );
    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { queueItemId: 'skill_item', status: 'running', payload: { kind: 'skill', name: 'test' } },
    ]);

    harness.controller.release();
    await waitFor(() => harness.runtime.getSnapshot().queue.count === 0 && !harness.runtime.getSnapshot().queue.draining);
    expect(harness.workspace.getActiveSnapshot().turnCount).toBe(1);
    expect(harness.controller.submittedSkills[0]).toMatchObject({
      invocation: { sourceId: 'project:test', packageHash: 'b'.repeat(64) },
      definition: { packageHash: 'b'.repeat(64) },
    });
    await harness.workspace.close();
  });

  it('freezes a running queued Skill on child archive uncertainty without applying queue.fail', async () => {
    const definition = isolatedDefinition('project:test', 'd'.repeat(64));
    const harness = await createHarness({
      skillArchiveUncertain: true,
      resolveQueuedSkill: async () => ({
        status: 'ready',
        launch: { kind: 'isolated', invocation: isolatedInvocation(definition), definition },
      }),
    });
    const queue = harness.workspace.getActiveQueue();
    const fail = vi.spyOn(queue, 'fail');
    await queue.pause();
    await harness.sessions.queueAddSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '',
      argv: [],
    }, { mutationId: 'uncertain_add', queueItemId: 'uncertain_skill' });

    try {
      await harness.sessions.queueRun();
      await waitFor(() => harness.controller.submittedSkills.length === 1);
      await waitFor(() => !harness.runtime.getSnapshot().queue.draining);

      expect(queue.snapshot()).toMatchObject({
        paused: true,
        items: [{ queueItemId: 'uncertain_skill', status: 'running' }],
      });
      expect(fail).not.toHaveBeenCalled();
      await expect(harness.sessions.queueRun()).rejects.toMatchObject({
        publicError: { code: 'archive_io_uncertain' },
      });
      await expect(harness.sessions.submitPrompt('must remain blocked')).resolves.toEqual({
        accepted: false,
        reason: 'Session archive is frozen in archive_io_uncertain state.',
      });
      await expect(harness.sessions.queueAdd('must not mutate')).resolves.toEqual({
        accepted: false,
        reason: 'Session archive is frozen in archive_io_uncertain state.',
      });
      const frozenQueue = structuredClone(queue.snapshot());
      await expect(harness.sessions.queueRemove(1, {
        expectedVersion: frozenQueue.version,
        identity: { mutationId: 'uncertain_remove' },
      })).rejects.toMatchObject({ publicError: { code: 'archive_io_uncertain' } });
      await expect(harness.sessions.queueClear({
        expectedVersion: frozenQueue.version,
        identity: { mutationId: 'uncertain_clear' },
      })).rejects.toMatchObject({ publicError: { code: 'archive_io_uncertain' } });
      expect(queue.snapshot()).toEqual(frozenQueue);
    } finally {
      await harness.workspace.close();
    }
  });

  it('rejects Queue remove and clear when the parent archive is uncertain before touching the Queue store', async () => {
    const harness = await createHarness();
    const queue = harness.workspace.getActiveQueue();
    await queue.pause({ mutationId: 'parent_uncertain_pause' });
    await queue.add('preserved work', 'default', {
      mutationId: 'parent_uncertain_add',
      queueItemId: 'parent_uncertain_item',
    });
    const remove = vi.spyOn(queue, 'remove');
    const clear = vi.spyOn(queue, 'clear');
    const before = structuredClone(queue.snapshot());
    harness.controller.blockArchive();

    await expect(harness.sessions.queueRemove(1, {
      expectedSessionId: 'session-a',
      expectedVersion: before.version,
      identity: { mutationId: 'parent_uncertain_remove' },
    })).rejects.toMatchObject({ publicError: { code: 'archive_io_uncertain' } });
    await expect(harness.sessions.queueClear({
      expectedSessionId: 'session-a',
      expectedVersion: before.version,
      identity: { mutationId: 'parent_uncertain_clear' },
    })).rejects.toMatchObject({ publicError: { code: 'archive_io_uncertain' } });

    expect(remove).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(queue.snapshot()).toEqual(before);
    await harness.workspace.close();
  });

  it('passes explicit resume intent from an interrupted Queue item to isolated execution', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-app-session-resume-'));
    roots.push(root);
    const queueIo = createMemoryQueueIo();
    const seed = await SessionQueueStore.open({ storageRoot: root, sessionId: 'session-a', io: queueIo });
    await seed.addSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '--resume',
      argv: ['--resume'],
    }, 'default', { mutationId: 'seed_add', queueItemId: 'resume_skill' });
    await seed.startNext({ mutationId: 'seed_start' });

    const definition = isolatedDefinition('project:test', 'b'.repeat(64));
    const harness = await createHarness({
      storageRoot: root,
      queueIo,
      resolveQueuedSkill: async () => ({
        status: 'ready',
        launch: { kind: 'isolated', invocation: isolatedInvocation(definition), definition },
      }),
    });
    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ queueItemId: 'resume_skill', status: 'queued', interrupted: true }],
    });

    await harness.sessions.queueRun();
    await waitFor(() => harness.controller.submittedSkills.length === 1);
    expect(harness.controller.submittedSkills[0]?.options).toEqual({ resumeSkillRun: true });

    harness.controller.release();
    await waitFor(() => harness.workspace.getActiveQueue().snapshot().items.length === 0);
    await harness.workspace.close();
  });

  it('queues a Skill behind an active run without preparing or activating it', async () => {
    const harness = await createHarness();
    await harness.workspace.getActiveQueue().pause();
    await expect(harness.sessions.submitPrompt('active task')).resolves.toEqual({ accepted: true });
    const prepare = vi.fn(async () => ({
      status: 'ready' as const,
      launch: {
        kind: 'shared' as const,
        invocation: sharedInvocation('commit'),
        catalog: sharedCatalog(),
      },
    }));

    await expect(harness.sessions.admitSkillCommand({
      sessionId: 'session-a',
      payload: {
        kind: 'skill',
        name: 'commit',
        sourceId: 'bundled:commit',
        rawArguments: 'message',
        argv: ['message'],
      },
      identity: { mutationId: 'skill_add', queueItemId: 'skill_item' },
      validate: vi.fn(),
      prepare,
    })).resolves.toEqual({ accepted: true, disposition: 'queued' });

    expect(prepare).not.toHaveBeenCalled();
    expect(harness.workspace.getActiveQueue().snapshot().items).toMatchObject([
      { queueItemId: 'skill_item', status: 'queued', payload: { kind: 'skill', name: 'commit' } },
    ]);
    harness.controller.release();
    await waitFor(() => harness.controller.getActiveRun() === undefined);
    await harness.workspace.close();
  });

  it('serializes direct Skill admission with session transitions and rechecks idle state', async () => {
    const harness = await createHarness();
    const prepareGate = deferred<void>();
    const preparedCatalog = sharedCatalog(7);
    const admission = harness.sessions.admitSkillCommand({
      sessionId: 'session-a',
      payload: {
        kind: 'skill',
        name: 'commit',
        sourceId: 'bundled:commit',
        rawArguments: '',
        argv: [],
      },
      identity: { mutationId: 'skill_start', queueItemId: 'skill_start' },
      validate: vi.fn(),
      prepare: async () => {
        prepareGate.resolve();
        await prepareGate.release;
        return {
          status: 'ready',
          launch: {
            kind: 'shared',
            invocation: sharedInvocation('prepared commit'),
            catalog: preparedCatalog,
          },
        };
      },
    });
    await prepareGate.entered;

    const transition = harness.sessions.runWhenIdleForSession(
      'session-a',
      () => harness.workspace.createSession({ name: 'next' }),
    );
    prepareGate.unblock();
    await expect(admission).resolves.toEqual({ accepted: true, disposition: 'started' });
    await expect(transition).rejects.toThrow('run or Queue drain is active');
    expect(harness.workspace.getActiveSnapshot().id).toBe('session-a');
    expect(harness.controller.submitted).toEqual([{ text: 'prepared commit', mode: 'default' }]);
    expect(harness.controller.submittedOptions).toHaveLength(1);
    expect(harness.controller.submittedOptions[0]).toMatchObject({
      uiText: '/commit message',
      provenance: 'skill-invocation',
    });
    expect(harness.controller.submittedOptions[0]?.skillCatalog).toBe(preparedCatalog);

    harness.controller.release();
    await waitFor(() => harness.controller.getActiveRun() === undefined);
    await harness.workspace.close();
  });

  it('closes admission before dispose waits so an in-flight Skill prepare cannot leave an orphan run', async () => {
    const harness = await createHarness();
    const prepareGate = deferred<void>();
    const admission = harness.sessions.admitSkillCommand({
      sessionId: 'session-a',
      payload: {
        kind: 'skill',
        name: 'commit',
        sourceId: 'bundled:commit',
        rawArguments: '',
        argv: [],
      },
      identity: { mutationId: 'disposing_skill', queueItemId: 'disposing_skill' },
      validate: vi.fn(),
      prepare: async () => {
        prepareGate.resolve();
        await prepareGate.release;
        return {
          status: 'ready',
          launch: {
            kind: 'shared',
            invocation: sharedInvocation('must not start after dispose'),
            catalog: sharedCatalog(),
          },
        };
      },
    });
    await prepareGate.entered;

    const firstDispose = harness.sessions.dispose();
    const secondDispose = harness.sessions.dispose();
    prepareGate.unblock();
    const admissionResult = await admission;
    harness.controller.release();
    await Promise.all([firstDispose, secondDispose]);
    await waitFor(() => harness.controller.getActiveRun() === undefined);

    expect(secondDispose).toBe(firstDispose);
    expect(admissionResult).toEqual({ accepted: false, reason: 'runtime_disposing' });
    expect(harness.controller.submitted).toEqual([]);
  });

  it('waits for an admitted manual compaction before closing the workspace during dispose', async () => {
    const harness = await createHarness();
    const compactGate = deferred<void>();
    vi.spyOn(harness.controller, 'compactContext').mockImplementation(async function* () {
      compactGate.resolve();
      yield { type: 'state.changed', state: harness.controller.getState() };
      await compactGate.release;
      yield { type: 'state.changed', state: harness.controller.getState() };
    });
    const close = vi.spyOn(harness.workspace, 'close');

    const compact = harness.sessions.compact();
    await compactGate.entered;
    const dispose = harness.sessions.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closeCallsBeforeRelease = close.mock.calls.length;
    compactGate.unblock();
    await Promise.all([compact, dispose]);

    expect(closeCallsBeforeRelease).toBe(0);
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects a stale expected-session admission when an earlier session transition wins', async () => {
    const harness = await createHarness({ createSessionIds: ['session-a', 'session-b'] });
    const staleOperation = vi.fn(async () => undefined);

    const transition = harness.sessions.runWhenIdleForSession(
      'session-a',
      () => harness.workspace.createSession({ name: 'next' }),
    );
    const staleAdmission = harness.sessions.runWhenIdleForSession('session-a', staleOperation);

    await expect(transition).resolves.toMatchObject({ kind: 'activated' });
    await expect(staleAdmission).rejects.toThrow('Active session changed');
    expect(staleOperation).not.toHaveBeenCalled();
    expect(harness.workspace.getActiveSnapshot().id).not.toBe('session-a');
    await harness.workspace.close();
  });

  it('rejects stale confirmed Queue mutations without touching the replacement session Queue', async () => {
    const harness = await createHarness({ createSessionIds: ['session-a', 'session-b'] });
    await expect(
      harness.sessions.runWhenIdleForSession(
        'session-a',
        () => harness.workspace.createSession({ name: 'next' }),
      ),
    ).resolves.toMatchObject({ kind: 'activated', session: { id: 'session-b' } });
    const replacementQueue = harness.workspace.getActiveQueue();
    await expect(replacementQueue.pause({ mutationId: 'new_session_pause' })).resolves.toMatchObject({
      status: 'committed',
    });
    await expect(replacementQueue.add('new session work', 'default', {
      mutationId: 'new_session_add',
      queueItemId: 'new_session_item',
    })).resolves.toMatchObject({ status: 'committed' });
    const before = structuredClone(replacementQueue.snapshot());

    await expect(harness.sessions.queueRemove(1, {
      expectedSessionId: 'session-a',
      expectedVersion: before.version,
      identity: { mutationId: 'stale_confirmed_remove' },
    })).rejects.toThrow('Active session changed');
    await expect(harness.sessions.queueClear({
      expectedSessionId: 'session-a',
      expectedVersion: before.version,
      identity: { mutationId: 'stale_confirmed_clear' },
    })).rejects.toThrow('Active session changed');

    expect(replacementQueue.snapshot()).toEqual(before);
    await harness.workspace.close();
  });

  it('does not leak a failed Queue pause latch across clear and keeps the restored Queue paused', async () => {
    const queueIo = createMemoryQueueIo();
    const harness = await createHarness({
      createSessionIds: ['session-a', 'session-b'],
      queueIo,
    });
    const oldQueue = harness.workspace.getActiveQueue();
    await oldQueue.pause();
    await harness.sessions.queueAdd('old queued work', {
      mutationId: 'old_queue_add',
      queueItemId: 'old_queue_item',
    });
    vi.spyOn(oldQueue, 'pause')
      .mockResolvedValueOnce({ status: 'not_committed', mutationId: 'failed_old_pause' })
      .mockResolvedValueOnce({ status: 'not_committed', mutationId: 'failed_old_pause' });

    await expect(harness.sessions.pauseQueue()).rejects.toThrow('failed_old_pause');
    await expect(
      harness.sessions.runWhenIdleForSession(
        'session-a',
        () => harness.workspace.createSession({ name: 'next' }),
      ),
    ).resolves.toMatchObject({ kind: 'activated', session: { id: 'session-b' } });
    harness.sessions.publishCurrentState(true);

    const newController = harness.workspace.getActiveController();
    await expect(harness.sessions.submitPrompt('new session prompt')).resolves.toEqual({ accepted: true });
    newController.release();
    await waitFor(() => newController.getActiveRun() === undefined);

    await expect(
      harness.sessions.runWhenIdleForSession(
        'session-b',
        () => harness.workspace.resumeSession('session-a'),
      ),
    ).resolves.toMatchObject({ kind: 'activated', session: { id: 'session-a' } });
    harness.sessions.publishCurrentState(true);
    harness.sessions.drainQueueIfReady();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ queueItemId: 'old_queue_item', status: 'queued' }],
    });
    expect(harness.workspace.getActiveController().submitted).toEqual([]);
    await harness.workspace.close();
  });

  it('makes Review activity visible before a competing session transition enters admission', async () => {
    const harness = await createHarness({ createSessionIds: ['session-a', 'session-b'] });

    const reviewAdmission = harness.sessions.runWhenIdleForSession('session-a', async () => {
      harness.runtime.dispatch({ type: 'review.started', runId: 'review-1' });
    });
    const transition = harness.sessions.runWhenIdleForSession(
      'session-a',
      () => harness.workspace.createSession({ name: 'next' }),
    );

    await expect(reviewAdmission).resolves.toBeUndefined();
    await expect(transition).rejects.toThrow('run or Queue drain is active');
    expect(harness.workspace.getActiveSnapshot().id).toBe('session-a');
    harness.runtime.dispatch({ type: 'review.finished' });
    await harness.workspace.close();
  });

  it('queues a Skill when Queue drain wins admission before Provider startup', async () => {
    const runningGate = deferred<void>();
    let blockRunning = false;
    const queueIo = createMemoryQueueIo(async (filePath, buffer) => {
      if (!blockRunning || !filePath.includes('queue-v2')) return;
      const state = JSON.parse(buffer.toString('utf8')) as { items?: Array<{ status?: string }> };
      if (!state.items?.some((item) => item.status === 'running')) return;
      blockRunning = false;
      runningGate.resolve();
      await runningGate.release;
    });
    const harness = await createHarness({ queueIo });
    await harness.workspace.getActiveQueue().pause();
    await harness.sessions.queueAdd('queued prompt');
    blockRunning = true;
    await harness.sessions.queueRun();
    await runningGate.entered;
    expect(harness.runtime.getSnapshot().queue.draining).toBe(true);
    expect(harness.controller.submitted).toEqual([]);

    const prepare = vi.fn(async () => ({
      status: 'ready' as const,
      launch: {
        kind: 'shared' as const,
        invocation: sharedInvocation('commit'),
        catalog: sharedCatalog(),
      },
    }));
    const admission = harness.sessions.admitSkillCommand({
      sessionId: 'session-a',
      payload: {
        kind: 'skill',
        name: 'commit',
        sourceId: 'bundled:commit',
        rawArguments: '',
        argv: [],
      },
      identity: { mutationId: 'drain_skill', queueItemId: 'drain_skill' },
      validate: vi.fn(),
      prepare,
    });
    expect(prepare).not.toHaveBeenCalled();
    runningGate.unblock();
    await expect(admission).resolves.toEqual({ accepted: true, disposition: 'queued' });
    expect(prepare).not.toHaveBeenCalled();

    await waitFor(() => harness.controller.submitted.length === 1);
    harness.controller.release();
    await waitFor(() => harness.workspace.getActiveQueue().snapshot().paused);
    await harness.workspace.close();
  });

  it('pauses a queued Skill when the effective source no longer matches and never starts the child', async () => {
    const changed = isolatedDefinition('user:test', 'c'.repeat(64));
    const harness = await createHarness({
      resolveQueuedSkill: async () => ({
        status: 'ready',
        launch: { kind: 'isolated', invocation: isolatedInvocation(changed), definition: changed },
      }),
    });
    await harness.workspace.getActiveQueue().pause();
    await harness.sessions.queueAddSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '',
      argv: [],
    });

    await harness.sessions.queueRun();
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('skill_source_mismatch') === true);

    expect(harness.controller.submittedSkills).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot()).toMatchObject({
      paused: true,
      items: [{ status: 'queued', payload: { kind: 'skill', sourceId: 'project:test' } }],
    });
    await harness.workspace.close();
  });

  it('freezes a running Skill without queue.fail when the parent archive gate freezes during resolution', async () => {
    const controllerReady = deferred<ControlledController>();
    const harness = await createHarness({
      resolveQueuedSkill: async () => {
        const controller = await controllerReady.release;
        controller.blockArchive();
        return {
          status: 'rejected',
          code: 'skill_missing',
          message: 'Skill disappeared after Queue start.',
        };
      },
    });
    controllerReady.unblock(harness.controller);
    const queue = harness.workspace.getActiveQueue();
    const fail = vi.spyOn(queue, 'fail');
    await queue.pause();
    await harness.sessions.queueAddSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '',
      argv: [],
    });

    await harness.sessions.queueRun();
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('archive_io_uncertain') === true);

    expect(queue.snapshot()).toMatchObject({
      paused: true,
      items: [{ status: 'running', payload: { kind: 'skill', name: 'test' } }],
    });
    expect(fail).not.toHaveBeenCalled();
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).toContain('Queue drain paused');
    expect(harness.runtime.getSnapshot().commandOutputs.at(-1)?.content).toContain('archive_io_uncertain');
    await expect(harness.sessions.queueRun()).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });
    await harness.workspace.close();
  });

  it('durably pauses an item with an unknown restored Agent mode before any Provider call', async () => {
    const harness = await createHarness();
    const queue = harness.workspace.getActiveQueue();
    await queue.pause();
    await queue.add('future mode', 'future' as AgentMode, {
      mutationId: 'future_add',
      queueItemId: 'future_item',
    });
    harness.sessions.publishCurrentState();

    await harness.sessions.queueRun();
    await waitFor(() => harness.runtime.getSnapshot().commandOutputs.at(-1)?.content.includes('unsupported_agent_mode') === true);

    expect(harness.controller.submitted).toEqual([]);
    expect(queue.snapshot()).toMatchObject({
      paused: true,
      items: [{ status: 'queued', agentMode: 'future' }],
    });
    await harness.workspace.close();
  });

  it('does not start Provider before running read-back or start the next item before complete read-back', async () => {
    const runningGate = deferred<void>();
    const completeGate = deferred<void>();
    let blockRunning = false;
    let blockComplete = false;
    const queueIo = createMemoryQueueIo(async (filePath, buffer) => {
        if (filePath.includes('queue-v2')) {
          const state = JSON.parse(buffer.toString('utf8')) as {
            items?: Array<{ status?: string; payload?: { text?: string } }>;
          };
          if (blockRunning && state.items?.some((item) => item.status === 'running')) {
            blockRunning = false;
            runningGate.resolve();
            await runningGate.release;
          }
          if (
            blockComplete &&
            state.items?.length === 1 &&
            state.items[0]?.status === 'queued' &&
            state.items[0]?.payload?.text === 'second'
          ) {
            blockComplete = false;
            completeGate.resolve();
            await completeGate.release;
          }
        }
    });
    const harness = await createHarness({ queueIo });
    await harness.workspace.getActiveQueue().pause();
    await harness.sessions.queueAdd('first');
    await harness.sessions.queueAdd('second');

    blockRunning = true;
    const run = harness.sessions.queueRun();
    await runningGate.entered;
    expect(harness.controller.submitted).toEqual([]);
    expect(harness.workspace.getActiveQueue().snapshot().items[0]?.status).toBe('queued');
    runningGate.unblock();
    await run;
    await waitFor(() => harness.controller.submitted.length === 1);

    blockComplete = true;
    harness.controller.release();
    await completeGate.entered;
    expect(harness.controller.submitted).toHaveLength(1);
    expect(harness.workspace.getActiveQueue().snapshot().items[0]?.status).toBe('running');
    completeGate.unblock();
    await waitFor(() => harness.controller.submitted.length === 2);
    harness.controller.release();
    await waitFor(() => harness.runtime.getSnapshot().queue.count === 0 && !harness.runtime.getSnapshot().queue.draining);
    await harness.workspace.close();
  });
});

async function createHarness(options: {
  storageRoot?: string;
  failText?: string;
  stopEndsIdle?: boolean;
  archiveBlocked?: boolean;
  completionStatus?: 'idle' | 'error';
  skillArchiveUncertain?: boolean;
  onAgentModeChanged?: (mode: AgentMode) => void | Promise<void>;
  resolveQueuedSkill?: AppSessionRuntimeOptions['resolveQueuedSkill'];
  queueIo?: SessionQueueFileIo;
  createSessionIds?: readonly string[];
  loadSession?: (filePath: string) => Promise<RestoredSession>;
} = {}) {
  const root = options.storageRoot ?? await mkdtemp(join(tmpdir(), 'agentcode-app-session-'));
  if (options.storageRoot === undefined) roots.push(root);
  let controller: ControlledController | undefined;
  let sessionIdIndex = 0;
  const workspace = await SessionWorkspace.open<ControlledController>({
    storageRoot: root,
    selectedPermissionMode: 'normal',
    createSessionId: () => options.createSessionIds?.[sessionIdIndex++] ?? 'session-a',
    ...(options.loadSession !== undefined ? { loadSession: options.loadSession } : {}),
    createQueue: (sessionId: string) => SessionQueueStore.open({
      storageRoot: root,
      sessionId,
      io: options.queueIo ?? createMemoryQueueIo(),
    }),
    createController: ({ session }) => {
      controller = new ControlledController(
        session.agentMode,
        options.failText,
        options.stopEndsIdle ?? false,
        options.archiveBlocked ?? false,
        options.completionStatus ?? 'idle',
        options.skillArchiveUncertain ?? false,
      );
      return controller;
    },
  });
  const runtime = new AppRuntime({
    mode: workspace.getActiveSnapshot().agentMode,
    session: workspace.getActiveSnapshot(),
    chat: workspace.getActiveController().getState(),
  });
  const sessions = new AppSessionRuntime(runtime, workspace, {
    ...(options.onAgentModeChanged !== undefined ? { onAgentModeChanged: options.onAgentModeChanged } : {}),
    ...(options.resolveQueuedSkill !== undefined ? { resolveQueuedSkill: options.resolveQueuedSkill } : {}),
  });
  return { root, workspace, runtime, sessions, controller: controller! };
}

class ControlledController implements RuntimeSessionController {
  readonly submitted: Array<{ text: string; mode: AgentMode }> = [];
  readonly submittedOptions: SubmitUserTextOptions[] = [];
  readonly submittedSkills: Array<{
    invocation: SkillInvocation;
    definition: SkillDefinition;
    options: SubmitUserTextOptions;
  }> = [];
  private state: ChatSessionState;
  private activeRunId: string | undefined;
  private releaseTurn: (() => void) | undefined;
  private stopped = false;

  constructor(
    mode: AgentMode,
    private readonly failText?: string,
    private readonly stopEndsIdle = false,
    private archiveBlocked = false,
    private readonly completionStatus: 'idle' | 'error' = 'idle',
    private readonly skillArchiveUncertain = false,
  ) {
    this.state = { messages: [], status: 'idle', mode };
  }

  getState(): ChatSessionState {
    return structuredClone(this.state);
  }

  getActiveRun(): { id: string; phase: 'streaming' } | undefined {
    return this.activeRunId === undefined ? undefined : { id: this.activeRunId, phase: 'streaming' };
  }

  assertExecutionReady(): void {
    if (this.archiveBlocked) throw new ArchiveIoUncertainError();
  }

  blockArchive(): void {
    this.archiveBlocked = true;
  }

  async *submitUserText(text: string, options: SubmitUserTextOptions = {}): AsyncIterable<ChatSessionEvent> {
    if (text === this.failText) throw new Error('start failed');
    this.submitted.push({ text, mode: this.state.mode });
    this.submittedOptions.push({ ...options });
    this.activeRunId = `run-${this.submitted.length}`;
    this.state = { ...this.state, status: 'streaming' };
    yield { type: 'state.changed', state: this.getState() };
    await new Promise<void>((resolve) => {
      this.releaseTurn = resolve;
    });
    this.activeRunId = undefined;
    this.state = {
      ...this.state,
      status: this.stopped && !this.stopEndsIdle ? 'stopped' : this.completionStatus,
    };
    this.stopped = false;
    yield { type: 'state.changed', state: this.getState() };
  }

  async *submitSkillInvocation(
    invocation: SkillInvocation,
    definition: SkillDefinition,
    options: SubmitUserTextOptions = {},
  ): AsyncGenerator<ChatSessionEvent, SkillInvocationSubmissionResult, undefined> {
    this.submittedSkills.push({ invocation, definition, options: { ...options } });
    this.activeRunId = invocation.skillRunId;
    this.state = { ...this.state, status: 'streaming' };
    yield { type: 'state.changed', state: this.getState() };
    if (this.skillArchiveUncertain) {
      this.activeRunId = undefined;
      this.state = {
        ...this.state,
        status: 'error',
        lastError: new ArchiveIoUncertainError().publicError,
      };
      yield { type: 'state.changed', state: this.getState() };
      return { status: 'rejected', message: 'Child Skill archive state is uncertain.' };
    }
    await new Promise<void>((resolve) => {
      this.releaseTurn = resolve;
    });
    this.activeRunId = undefined;
    this.stopped = false;
    this.state = { ...this.state, status: 'idle' };
    yield { type: 'state.changed', state: this.getState() };
    const activity = {
      type: 'skill.run.completed' as const,
      recordId: `terminal-${invocation.skillRunId}`,
      name: definition.name,
      sourceId: definition.source.sourceId,
      packageHash: definition.packageHash,
      skillRunId: invocation.skillRunId,
      childArchiveRef: `children/${invocation.skillRunId}.jsonl`,
      summary: 'done',
      fallback: false,
      createdAt: 1,
    };
    return {
      status: 'committed',
      result: {
        status: 'completed',
        summary: 'done',
        fallback: false,
        childArchiveRef: activity.childArchiveRef,
        activity,
      },
    };
  }

  release(): void {
    this.releaseTurn?.();
    this.releaseTurn = undefined;
  }

  async steer(): Promise<SessionControlAcceptance> {
    return this.activeRunId === undefined ? { accepted: false, reason: 'no_active_run' } : { accepted: true };
  }

  async recordExternalSteer(_runId: string, text: string): Promise<RecordedSteerAcceptance> {
    return {
      accepted: true,
      guidance: { id: 'steer-1', text, createdAt: 1 },
    };
  }

  async stopRun(): Promise<SessionControlAcceptance> {
    if (this.activeRunId === undefined) return { accepted: false, reason: 'no_active_run' };
    this.stopped = true;
    this.release();
    return { accepted: true };
  }

  setAgentMode(mode: AgentMode): ChatSessionEvent {
    this.state = { ...this.state, mode };
    return { type: 'state.changed', state: this.getState() };
  }

  async *compactContext(): AsyncIterable<ChatSessionEvent> {
    yield { type: 'state.changed', state: this.getState() };
  }

  getContextStatus() {
    return { estimatedTokens: 0, contextWindow: 1_000, compaction: 'ready' };
  }

  async persistReviewResult(): Promise<void> {}

  close(): void {}
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function isolatedDefinition(sourceId: string, packageHash: string): SkillDefinition {
  return {
    name: 'test',
    description: 'test',
    body: 'Run tests.',
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: 'isolated',
    visibleTools: [],
    history: 'none',
    placeholders: [],
    source: {
      scope: sourceId.startsWith('project:') ? 'project-agentcode' : 'user-agentcode',
      sourceId,
      relativePackagePath: 'test',
      label: sourceId,
    },
    definitionHash: 'a'.repeat(64),
    packageHash,
    resources: [],
  };
}

function isolatedInvocation(definition: SkillDefinition): SkillInvocation {
  return {
    skillRunId: 'skill-run-1',
    name: definition.name,
    sourceId: definition.source.sourceId,
    packageHash: definition.packageHash,
    providerContent: 'Run tests.\n\nArguments: --changed',
    uiText: '/skill test --changed',
    rawArguments: '--changed',
    argv: ['--changed'],
    trigger: 'user',
  };
}

function sharedInvocation(providerContent: string): SkillInvocation {
  return {
    skillRunId: 'shared-run-1',
    name: 'commit',
    sourceId: 'bundled:commit',
    packageHash: 'c'.repeat(64),
    providerContent,
    uiText: '/commit message',
    rawArguments: 'message',
    argv: ['message'],
    trigger: 'user',
  };
}

function sharedCatalog(generation = 1): SkillCatalogSnapshot {
  return {
    generation,
    effectiveByName: new Map(),
    shadowed: [],
    quarantined: [],
    diagnostics: [],
    catalogPromptItems: [],
    watchState: 'ready',
  };
}

function deferred<T>(): {
  entered: Promise<void>;
  release: Promise<T>;
  resolve: () => void;
  unblock: (value?: T) => void;
} {
  let resolveEntered!: () => void;
  let resolveRelease!: (value: T) => void;
  return {
    entered: new Promise<void>((resolve) => {
      resolveEntered = resolve;
    }),
    release: new Promise<T>((resolve) => {
      resolveRelease = resolve;
    }),
    resolve: () => resolveEntered(),
    unblock: (value?: T) => resolveRelease(value as T),
  };
}

function createMemoryQueueIo(
  beforeRead?: (filePath: string, buffer: Buffer) => void | Promise<void>,
): SessionQueueFileIo {
  const files = new Map<string, Buffer>();
  type MemoryHandle = { readonly filePath: string };
  return {
    ensureDirectory: async (_root, directory) => {
      await mkdir(directory, { recursive: true });
      return directory;
    },
    listFileNames: async (directory) => [...files.keys()]
      .filter((filePath) => dirname(filePath) === directory)
      .map((filePath) => basename(filePath)),
    openExclusive: async (filePath) => {
      if (files.has(filePath)) {
        const error = new Error('exclusive target exists') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      files.set(filePath, Buffer.alloc(0));
      return { filePath } as unknown as FileHandle;
    },
    write: async (handle, buffer, offset, length, position) => {
      const filePath = (handle as unknown as MemoryHandle).filePath;
      const current = files.get(filePath) ?? Buffer.alloc(0);
      const next = Buffer.alloc(Math.max(current.length, position + length));
      current.copy(next);
      buffer.copy(next, position, offset, offset + length);
      files.set(filePath, next);
      return { bytesWritten: length };
    },
    sync: async () => undefined,
    close: async () => undefined,
    syncDirectory: async () => undefined,
    read: async (_root, filePath, maxBytes) => {
      const buffer = files.get(filePath);
      if (buffer === undefined) return undefined;
      await beforeRead?.(filePath, buffer);
      return {
        buffer: Buffer.from(buffer.subarray(0, maxBytes)),
        truncated: buffer.length > maxBytes,
        canonicalPath: filePath,
        fingerprint: { size: buffer.length, mtimeMs: 0, dev: 0, ino: 0 },
      };
    },
    syncPath: async (filePath) => {
      if (!files.has(filePath)) throw new Error(`Missing Queue generation: ${filePath}`);
    },
    removeFile: async (filePath) => {
      files.delete(filePath);
    },
  };
}
