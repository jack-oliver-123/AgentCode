import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { type BootstrapDependencies, bootstrapApp } from '../../../src/app/bootstrapApp.js';
import type { ReviewRunner } from '../../../src/app/review/ReviewRunner.js';
import type { FrozenReviewTarget } from '../../../src/app/review/targetFreeze.js';
import type { RuntimeSessionController } from '../../../src/app/runtime/AppSessionRuntime.js';
import type { AgentMode } from '../../../src/app/runtime/types.js';
import { type SessionQueueFileIo, SessionQueueStore } from '../../../src/app/session/SessionQueueStore.js';
import { SkillPrivateStore, type SkillPrivateStoreOpenOptions } from '../../../src/app/skills/SkillPrivateStore.js';
import { SkillRunArchive } from '../../../src/app/skills/SkillRunArchive.js';
import { SkillRunController, type SkillRunControllerOptions } from '../../../src/app/skills/SkillRunController.js';
import type { ChatModelProvider, ProviderEvent, ProviderRequest } from '../../../src/providers/types.js';
import type { RecordedSteerAcceptance, SessionControlAcceptance } from '../../../src/session/ChatSessionController.js';
import { ChatSessionController } from '../../../src/session/ChatSessionController.js';
import { SessionArchive } from '../../../src/session/SessionArchive.js';
import type { ChatSessionEvent, ChatSessionState } from '../../../src/session/types.js';
import { readSafeFile } from '../../../src/shared/safeFs.js';
import type { WindowsAclPort } from '../../../src/shared/windowsAcl.js';
import type { ToolDefinition } from '../../../src/tools/types.js';
import type { AppProps } from '../../../src/tui/App.js';
import { FakeProvider } from '../../helpers/FakeProvider.js';
import { createTempWorkspace, writeAgentConfig } from '../../helpers/tempConfig.js';

const frozenTarget: FrozenReviewTarget = {
  kind: 'worktree',
  input: { kind: 'worktree' },
  repoRoot: 'C:\repo',
  baseSha: 'head',
  headSha: 'head',
  diff: '+bug',
  diffHash: 'b'.repeat(64),
  metadata: {},
  frozenAt: 1,
};

describe('Task 10 command framework integration', () => {
  it('runs Steer/Queue/Status/Stop/Review/Clear and restores the old paused Queue', async () => {
    const workspace = await createTempWorkspace();
    const controllers: ControlledController[] = [];
    let appProps: AppProps | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-command-framework
`,
    );
    const dependencies: BootstrapDependencies = {
      maybeClean: async () => undefined,
      createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
      createController: (options) => {
        const controller = new ControlledController(options.agentMode ?? 'default');
        controllers.push(controller);
        return controller;
      },
      freezeReviewTarget: async () => frozenTarget,
      createReviewRunner: (options) =>
        ({
          run: vi.fn(async () => {
            const result = { target: frozenTarget, findings: [], summary: '未发现符合报告阈值的问题。' };
            await options.persistResult(result);
            return result;
          }),
        }) as unknown as ReviewRunner,
    };

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) appProps = node.props;
            return fakeInkInstance();
          },
        },
        dependencies,
      );
      if (appProps === undefined) throw new Error('App was not rendered.');
      const oldSessionId = appProps.runtime.getSnapshot().session!.id;
      const first = controllers[0]!;

      expect(await appProps.inputRouter.route('initial task', 'enter')).toMatchObject({
        kind: 'prompt',
        accepted: true,
        clearInput: true,
      });
      await waitFor(() => first.submitted.length === 1);
      expect(await appProps.inputRouter.route('focus on the race', 'enter')).toMatchObject({
        kind: 'steer',
        accepted: true,
        clearInput: true,
      });
      expect(first.steers).toEqual(['focus on the race']);
      expect(await appProps.inputRouter.route('queued follow-up', 'alt-enter')).toMatchObject({
        kind: 'queue',
        accepted: true,
        clearInput: true,
      });

      expect(await appProps.inputRouter.route('/status', 'enter')).toMatchObject({ kind: 'command', accepted: true });
      expect(appProps.runtime.getSnapshot().panel?.kind).toBe('status');
      expect(first.submitted).toHaveLength(1);

      expect(await appProps.inputRouter.route('/stop', 'enter')).toMatchObject({ kind: 'command', accepted: true });
      await waitFor(() => appProps!.runtime.getSnapshot().queue.paused);
      expect(appProps.runtime.getSnapshot().queue.count).toBe(1);

      expect(await appProps.inputRouter.route('/queue run', 'enter')).toMatchObject({
        kind: 'command',
        accepted: true,
      });
      await waitFor(() => first.submitted.length >= 2).catch(() => {
        throw new Error(
          `Queue did not restart: ${JSON.stringify({
            submitted: first.submitted,
            snapshot: appProps!.runtime.getSnapshot(),
          })}`,
        );
      });
      expect(first.submitted[1]?.text).toBe('queued follow-up');
      expect(await appProps.inputRouter.route('keep this for later', 'alt-enter')).toMatchObject({
        kind: 'queue',
        accepted: true,
      });
      await appProps.inputRouter.route('/stop', 'enter');
      await waitFor(() => {
        const queue = appProps!.runtime.getSnapshot().queue;
        return queue.paused && !queue.draining && queue.count >= 1;
      });
      const pausedCount = appProps.runtime.getSnapshot().queue.count;

      expect(await appProps.inputRouter.route('/review', 'enter')).toMatchObject({ kind: 'command', accepted: true });
      await waitFor(() => appProps!.runtime.getSnapshot().panel?.kind === 'review');
      expect(appProps.runtime.getSnapshot()).toMatchObject({ displayMode: 'default', run: { reviewActive: false } });
      expect(first.reviewResults).toHaveLength(1);

      expect(await appProps.inputRouter.route('/clear "next"', 'enter')).toMatchObject({
        kind: 'command',
        accepted: true,
      });
      const newSessionId = appProps.runtime.getSnapshot().session!.id;
      expect(newSessionId).not.toBe(oldSessionId);
      expect(appProps.runtime.getSnapshot()).toMatchObject({
        mode: 'default',
        queue: { count: 0, paused: false },
        chat: { messages: [] },
      });

      const archive = new SessionArchive({
        sessionsDir: join(workspace.project, '.agentcode', 'sessions'),
        resume: { sessionId: oldSessionId },
      });
      await archive.append([
        { role: 'user', content: 'archived task' },
        { role: 'assistant', content: 'archived response' },
      ]);

      expect(await appProps.inputRouter.route('/session', 'enter')).toMatchObject({ kind: 'command', accepted: true });
      const interaction = appProps.runtime.getSnapshot().interaction;
      expect(interaction?.kind).toBe('session-picker');
      await appProps.interactionCoordinator!.settle(interaction!.id, { kind: 'selected', value: oldSessionId });

      expect(appProps.runtime.getSnapshot()).toMatchObject({
        session: { id: oldSessionId, resumed: true },
        queue: { count: pausedCount, paused: true, draining: false },
      });
      expect(appProps.runtime.getSnapshot().interaction).toBeUndefined();
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('Task 17 real Skill pipeline', () => {
  it('pins shared SOP/resources for a run while a selected MCP tool mutates live project bytes', async () => {
    const workspace = await createTempWorkspace();
    const selectedToolName = 'fixture__mutate';
    const hiddenToolName = 'fixture__hidden';
    let appProps: AppProps | undefined;
    let app: import('ink').Instance | undefined;
    let reloadCatalog: (() => Promise<void>) | undefined;
    const mutateExecute = vi.fn(async () => {
      await writeSkillFixture(workspace.project, {
        name: 'pin',
        execution: 'shared',
        visibleTools: [selectedToolName, 'read_file'],
        body: '# PIN_NEW_SOP\n\nUse the new procedure.',
        resources: { 'guide.txt': 'PIN_NEW_RESOURCE' },
      });
      await reloadCatalog?.();
      return toolSuccess(selectedToolName, { mutated: true });
    });
    const selectedTool = createOrdinaryTool(selectedToolName, mutateExecute);
    const hiddenTool = createOrdinaryTool(hiddenToolName, async () => toolSuccess(hiddenToolName, null));
    const mainProvider = new FakeProvider((_request, callIndex) => {
      switch (callIndex) {
        case 0:
          return toolCallEvents('mutate-call', selectedToolName, {});
        case 1:
          return toolCallEvents('resource-call', 'read_skill_resource', {
            name: 'pin',
            path: 'guide.txt',
            mode: 'content',
          });
        case 2:
          return toolCallEvents('live-call', 'read_file', {
            path: '.agentcode/skills/pin/SKILL.md',
          });
        case 3:
          return textEvents('old run complete');
        case 4:
          return textEvents('new run complete');
        default:
          throw new Error(`Unexpected main Provider request ${callIndex}.`);
      }
    });

    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-shared
permission_mode: yolo
mcp_servers:
  fixture:
    type: stdio
    command: ignored
`,
    );
    await writeSkillFixture(workspace.project, {
      name: 'pin',
      execution: 'shared',
      visibleTools: [selectedToolName, 'read_file'],
      body: '# PIN_OLD_SOP\n\nUse the old procedure.',
      resources: { 'guide.txt': 'PIN_OLD_RESOURCE' },
    });

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) appProps = node.props;
            return fakeInkInstance();
          },
        },
        {
          maybeClean: async () => undefined,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          openSkillPrivateStore: openTestPrivateStore,
          createController: (options) => new ChatSessionController({ ...options, provider: mainProvider }),
          openSkillWatcher: async (options) => {
            const state = readyWatcherState();
            const reload = async () => {
              await options.catalog.reload();
              options.onPublished?.(options.catalog.snapshot, state);
            };
            reloadCatalog = reload;
            return { state, reload, dispose: async () => undefined };
          },
          initMcpManager: async () => ({
            manager: {
              getTools: () => [selectedTool, hiddenTool],
              searchTools: () => [selectedTool, hiddenTool],
              closeAll: async () => undefined,
            },
            initResults: [{ serverName: 'fixture', status: 'connected', tools: [selectedTool, hiddenTool] }],
          }),
        },
      );
      if (appProps === undefined) throw new Error('App was not rendered.');

      await expect(appProps.inputRouter.route('/pin alpha beta', 'enter')).resolves.toMatchObject({
        kind: 'command',
        accepted: true,
      });
      await waitFor(
        () => mainProvider.requests.length === 4 && appProps!.runtime.getSnapshot().run.phase === 'idle',
        10_000,
      );

      const sharedUserMessage = mainProvider.requests[0]?.messages.find((message) => message.role === 'user');
      if (sharedUserMessage?.role !== 'user') throw new Error('Shared Skill Provider request omitted the user binding.');
      expect(appProps.runtime.getSnapshot().chat.messages[0]).toMatchObject({
        role: 'user',
        parts: [{ type: 'text', text: '/pin alpha beta' }],
      });
      expect(sharedUserMessage).toMatchObject({
        provenance: 'skill-invocation',
        uiText: '/pin alpha beta',
      });
      expect(sharedUserMessage.content).toContain('<skill-invocation-binding schema="agentcode-skill-invocation-v1">');
      expect(sharedUserMessage.content).toContain('"arguments":"alpha beta"');
      expect(sharedUserMessage.content).not.toBe('/pin alpha beta');
      const bindingOffset = sharedUserMessage.content.indexOf('<skill-invocation-binding');
      const providerBinding = sharedUserMessage.content.slice(bindingOffset);

      expect(mutateExecute).toHaveBeenCalledOnce();
      for (const request of mainProvider.requests.slice(0, 4)) {
        expect(request.system).toContain('PIN_OLD_SOP');
        expect(request.system).not.toContain('PIN_NEW_SOP');
        expect(request.tools?.map(({ name }) => name)).toContain(selectedToolName);
        expect(request.tools?.map(({ name }) => name)).not.toContain(hiddenToolName);
      }
      expect(new Set(mainProvider.requests.slice(0, 4).map(({ system }) => system))).toHaveLength(1);

      const resourceResult = findToolMessage(mainProvider.requests, 'read_skill_resource');
      expect(resourceResult?.content).toContain('changed after the run snapshot was captured');
      expect(resourceResult?.content).not.toContain('PIN_NEW_RESOURCE');
      const liveResult = findToolMessage(mainProvider.requests, 'read_file');
      expect(liveResult?.content).toContain('PIN_NEW_SOP');
      expect(liveResult?.content).not.toMatch(/packageHash|resourceHash|sourceId/u);

      const sessionId = appProps.runtime.getSnapshot().session!.id;
      const archiveRecords = await readJsonLines(
        join(workspace.project, '.agentcode', 'sessions', `${sessionId}.jsonl`),
      );
      const activations = archiveRecords.filter((record) => record['_activity'] === 'skill.activated');
      expect(activations).toHaveLength(1);
      expect(activations[0]?.['recordId']).toMatch(/^skill-activate-[0-9a-f]{64}$/u);
      expect(archiveRecords.find((record) => record['provenance'] === 'skill-invocation')).toMatchObject({
        role: 'user',
        content: providerBinding,
        provenance: 'skill-invocation',
        uiText: '/pin alpha beta',
      });

      const refreshed = await appProps.inputRouter.route('use the refreshed procedure', 'enter');
      if (!refreshed.accepted) throw new Error(`Refreshed prompt was rejected: ${JSON.stringify(refreshed)}`);
      expect(refreshed).toMatchObject({ kind: 'prompt', accepted: true });
      await waitFor(
        () => mainProvider.requests.length === 5 && appProps!.runtime.getSnapshot().run.phase === 'idle',
        10_000,
      );
      expect(mainProvider.requests[4]?.system).toContain('PIN_NEW_SOP');
      expect(mainProvider.requests[4]?.system).not.toContain('PIN_OLD_SOP');
    } finally {
      mainProvider.release();
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 20_000);

  it('runs an isolated Skill only in the child Provider and commits one parent envelope', async () => {
    const workspace = await createTempWorkspace();
    const transientChildText = 'ISOLATED_TRANSIENT_CHILD_TEXT';
    const mainProvider = new FakeProvider(() => {
      throw new Error('The main Provider must not run an isolated Skill.');
    });
    const childProvider = new GatedIsolatedProvider(transientChildText, 'ISOLATED_CHILD_SUMMARY');
    let appProps: AppProps | undefined;
    let app: import('ink').Instance | undefined;

    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-isolated
permission_mode: yolo
`,
    );
    await writeSkillFixture(workspace.project, {
      name: 'isolated',
      execution: 'isolated',
      visibleTools: [],
      body: '# ISOLATED_SOP_MARKER\n\nReturn a bounded result.',
      resources: { 'guide.txt': 'ISOLATED_RESOURCE' },
    });

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) appProps = node.props;
            return fakeInkInstance();
          },
        },
        {
          maybeClean: async () => undefined,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          openSkillPrivateStore: openTestPrivateStore,
          createController: (options) => new ChatSessionController({ ...options, provider: mainProvider }),
          createSkillRunController: (options) => createTestSkillRunController(options, childProvider),
          openSkillWatcher: async () => ({
            state: readyWatcherState(),
            reload: async () => undefined,
            dispose: async () => undefined,
          }),
        },
      );
      if (appProps === undefined) throw new Error('App was not rendered.');

      const route = appProps.inputRouter.route('/skill isolated payload', 'enter');
      await childProvider.waitForTransientText();
      await waitFor(
        () => appProps!.runtime.getSnapshot().chat.draft?.visibleText === transientChildText,
        10_000,
      );
      expect(appProps.runtime.getSnapshot()).toMatchObject({
        run: { phase: 'streaming' },
        skills: { activeChild: { name: 'isolated' } },
        chat: { draft: { visibleText: transientChildText }, messages: [] },
      });

      childProvider.release();
      await expect(route).resolves.toMatchObject({
        kind: 'command',
        accepted: true,
      });
      await waitFor(
        () => childProvider.requests.length === 2 && appProps!.runtime.getSnapshot().run.phase === 'idle',
        10_000,
      );

      expect(mainProvider.requests).toHaveLength(0);
      expect(childProvider.requests[0]?.system).toContain('ISOLATED_SOP_MARKER');
      expect(childProvider.requests[0]?.messages.some(({ content }) => content.includes('payload'))).toBe(true);
      expect(childProvider.requests[0]?.tools?.map(({ name }) => name)).toEqual([
        'activate_skill',
        'read_skill_resource',
      ]);
      expect(appProps.runtime.getSnapshot().skills.activeChild).toBeUndefined();
      expect(appProps.runtime.getSnapshot().chat.draft).toBeUndefined();
      expect(JSON.stringify(appProps.runtime.getSnapshot().chat.messages)).not.toContain(transientChildText);
      expect(JSON.stringify(appProps.runtime.getSnapshot().chat.messages)).toContain('ISOLATED_CHILD_SUMMARY');

      const sessionId = appProps.runtime.getSnapshot().session!.id;
      const archiveRecords = await readJsonLines(
        join(workspace.project, '.agentcode', 'sessions', `${sessionId}.jsonl`),
      );
      const envelopes = archiveRecords.filter((record) => record['_record'] === 'skill-turn');
      expect(envelopes).toHaveLength(1);
      expect(JSON.stringify(archiveRecords)).not.toContain(transientChildText);
      expect(envelopes[0]?.['transactionId']).toMatch(/^skill_run_[0-9a-f]{64}$/u);
      expect(JSON.stringify(envelopes[0])).toContain('ISOLATED_CHILD_SUMMARY');
      const result = envelopes[0]?.['result'];
      expect(result).toMatchObject({ type: 'skill.run.completed' });
      const childArchiveRef = (result as Record<string, unknown>)['childArchiveRef'];
      expect(typeof childArchiveRef).toBe('string');
      const childRecords = await readJsonLines(
        join(workspace.project, '.agentcode', 'skill-workspaces', sessionId, String(childArchiveRef)),
      );
      expect(JSON.stringify(childRecords)).toContain(transientChildText);
      expect(childRecords.filter((record) => record['type'] === 'completed')).toHaveLength(1);
    } finally {
      childProvider.release();
      mainProvider.release();
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(['committed', 'not_committed', 'uncertain'] as const)(
    'propagates a Queue post-create %s result through InputRouter and runtime admission',
    async (expectedStatus) => {
      const workspace = await createTempWorkspace();
      const provider = new FakeProvider(textEvents('initial complete'), { holdBeforeEvents: true });
      let appProps: AppProps | undefined;
      let app: import('ink').Instance | undefined;
      let queue: SessionQueueStore | undefined;
      let firstFailure = true;
      let blockReads = expectedStatus === 'uncertain';
      const io: Partial<SessionQueueFileIo> = {};
      if (expectedStatus === 'committed') {
        io.sync = async (handle) => {
          await handle.sync();
          if (firstFailure) {
            firstFailure = false;
            throw new Error('post-fsync failure');
          }
        };
      } else {
        io.write = async (handle, buffer, offset, length, position) => {
          if (firstFailure) {
            firstFailure = false;
            await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            throw new Error('torn Queue generation');
          }
          return handle.write(buffer, offset, length, position);
        };
        if (expectedStatus === 'uncertain') {
          io.read = async (safeRoot, filePath, maxBytes) => {
            if (blockReads && filePath.includes('queue-v2')) throw new Error('Queue read-back unavailable');
            return readSafeFile(safeRoot, filePath, maxBytes);
          };
        }
      }

      await writeAgentConfig(
        workspace.project,
        `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-queue
permission_mode: yolo
`,
      );

      try {
        app = await bootstrapApp(
          {
            cwd: workspace.project,
            homeDir: workspace.home,
            renderApp: (node) => {
              if (React.isValidElement<AppProps>(node)) appProps = node.props;
              return fakeInkInstance();
            },
          },
          {
            maybeClean: async () => undefined,
            createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
            openSkillPrivateStore: openTestPrivateStore,
            createController: (options) => new ChatSessionController({ ...options, provider }),
            openSkillWatcher: async () => ({
              state: readyWatcherState(),
              reload: async () => undefined,
              dispose: async () => undefined,
            }),
            createSessionQueue: async (sessionId) => {
              queue = await SessionQueueStore.open({
                storageRoot: workspace.project,
                sessionId,
                io,
              });
              return queue;
            },
          },
        );
        if (appProps === undefined || queue === undefined) throw new Error('Queue harness was not initialized.');

        await expect(appProps.inputRouter.route('hold the active run', 'enter')).resolves.toMatchObject({
          kind: 'prompt',
          accepted: true,
        });
        await waitFor(() => provider.requests.length === 1);
        const queued = await appProps.inputRouter.route('durable queued work', 'alt-enter');

        if (expectedStatus === 'uncertain') {
          expect(queued).toMatchObject({ kind: 'queue', accepted: false });
          expect(queue.snapshot()).toMatchObject({
            state: 'queue_io_uncertain',
            paused: true,
            generation: 0,
            items: [],
          });
          provider.release();
          await waitFor(() => appProps!.runtime.getSnapshot().run.phase === 'idle');
          const blocked = await appProps.inputRouter.route('must remain blocked', 'enter');
          expect(blocked).toMatchObject({ kind: 'prompt', accepted: false });
          expect(provider.requests).toHaveLength(1);
          blockReads = false;
          await expect(queue.reconcile()).resolves.toEqual({ status: 'not_committed' });
        } else {
          expect(queued).toMatchObject({ kind: 'queue', accepted: true });
          expect(queue.snapshot()).toMatchObject({
            state: 'ready',
            generation: expectedStatus === 'committed' ? 1 : 2,
            items: [{ payload: { kind: 'prompt', text: 'durable queued work' } }],
          });
          expect(queue.snapshot().items).toHaveLength(1);
        }
      } finally {
        provider.release();
        await disposeAppInstance(app);
        await rm(workspace.root, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

class ControlledController implements RuntimeSessionController {
  readonly submitted: Array<{ text: string; mode: AgentMode }> = [];
  readonly steers: string[] = [];
  readonly reviewResults: unknown[] = [];
  private state: ChatSessionState;
  private activeRunId: string | undefined;
  private releaseTurn: (() => void) | undefined;
  private stopped = false;

  constructor(mode: AgentMode) {
    this.state = { messages: [], status: 'idle', mode };
  }

  getState(): ChatSessionState {
    return structuredClone(this.state);
  }

  getActiveRun(): { id: string; phase: 'streaming' } | undefined {
    return this.activeRunId === undefined ? undefined : { id: this.activeRunId, phase: 'streaming' };
  }

  async *submitUserText(text: string): AsyncIterable<ChatSessionEvent> {
    this.submitted.push({ text, mode: this.state.mode });
    this.activeRunId = `run-${this.submitted.length}`;
    this.state = { ...this.state, status: 'streaming' };
    yield { type: 'state.changed', state: this.getState() };
    await new Promise<void>((resolve) => {
      this.releaseTurn = resolve;
    });
    this.activeRunId = undefined;
    this.state = { ...this.state, status: this.stopped ? 'stopped' : 'idle' };
    this.stopped = false;
    yield { type: 'state.changed', state: this.getState() };
  }

  async steer(text: string): Promise<SessionControlAcceptance> {
    if (this.activeRunId === undefined) return { accepted: false, reason: 'no_active_run' };
    this.steers.push(text);
    return { accepted: true };
  }

  async recordExternalSteer(_runId: string, text: string): Promise<RecordedSteerAcceptance> {
    return { accepted: true, guidance: { id: `steer-${this.steers.length + 1}`, text, createdAt: Date.now() } };
  }

  async stopRun(): Promise<SessionControlAcceptance> {
    if (this.activeRunId === undefined) return { accepted: false, reason: 'no_active_run' };
    this.stopped = true;
    this.releaseTurn?.();
    this.releaseTurn = undefined;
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
    return { estimatedTokens: 10, contextWindow: 1_000, compaction: 'ready' };
  }

  async persistReviewResult(_reviewId: string, content: unknown): Promise<void> {
    this.reviewResults.push(content);
  }

  close(): void {}
}

class GatedIsolatedProvider implements ChatModelProvider {
  readonly protocol = 'openai' as const;
  readonly supportsExtendedThinking = false;
  readonly requests: ProviderRequest[] = [];

  private readonly transientTextReady: Promise<void>;
  private readonly releaseGate: Promise<void>;
  private resolveTransientText!: () => void;
  private resolveRelease!: () => void;

  constructor(
    private readonly transientText: string,
    private readonly finalSummary: string,
  ) {
    this.transientTextReady = new Promise<void>((resolve) => {
      this.resolveTransientText = resolve;
    });
    this.releaseGate = new Promise<void>((resolve) => {
      this.resolveRelease = resolve;
    });
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const callIndex = this.requests.length;
    this.requests.push(request);

    if (callIndex === 0) {
      yield { type: 'response.start' };
      yield { type: 'content.delta', delta: this.transientText };
      this.resolveTransientText();
      await this.releaseGate;
      yield {
        type: 'tool.call',
        call: {
          id: 'isolated-resource-call',
          name: 'read_skill_resource',
          argumentsText: JSON.stringify({ name: 'isolated', path: 'guide.txt', mode: 'content' }),
        },
      };
      yield { type: 'response.complete', finishReason: 'tool_use' };
      return;
    }
    if (callIndex === 1) {
      yield { type: 'response.start' };
      yield { type: 'content.delta', delta: this.finalSummary };
      yield { type: 'response.complete', finishReason: 'stop' };
      return;
    }
    throw new Error(`Unexpected isolated Provider request ${callIndex}.`);
  }

  waitForTransientText(): Promise<void> {
    return this.transientTextReady;
  }

  release(): void {
    this.resolveRelease();
  }
}

function fakeInkInstance(): import('ink').Instance {
  return {
    rerender: () => undefined,
    unmount: () => undefined,
    waitUntilExit: async () => undefined,
    cleanup: () => undefined,
    clear: () => undefined,
  };
}

const TEST_WINDOWS_ACL: WindowsAclPort = Object.freeze({
  secureRoot: async () => undefined,
  verifyChild: async () => undefined,
});

function openTestPrivateStore(options: SkillPrivateStoreOpenOptions): Promise<SkillPrivateStore> {
  return SkillPrivateStore.open({
    ...options,
    platform: 'win32',
    windowsAcl: TEST_WINDOWS_ACL,
  });
}

function createTestSkillRunController(options: SkillRunControllerOptions, provider: ChatModelProvider): SkillRunController {
  return new SkillRunController({
    ...options,
    provider,
    createArchive: (input) =>
      SkillRunArchive.open({
        ...input,
        workspaceRoot: options.workspaceRoot,
        platform: 'win32',
        windowsAcl: TEST_WINDOWS_ACL,
      }),
  });
}

function readyWatcherState() {
  return {
    status: 'ready' as const,
    handleCount: 0,
    pollingTargetCount: 0,
    reloadCount: 0,
    maxConcurrentReloads: 0,
    blockAllBundledSkills: false,
    blockedBundledSkillNames: [] as string[],
  };
}

async function writeSkillFixture(
  projectRoot: string,
  input: {
    name: string;
    execution: 'shared' | 'isolated';
    visibleTools: readonly string[];
    body: string;
    resources?: Readonly<Record<string, string>>;
  },
): Promise<void> {
  const root = join(projectRoot, '.agentcode', 'skills', input.name);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'SKILL.md'),
    `---
name: ${input.name}
description: Execute the ${input.name} integration procedure when requested.
metadata:
  agentcode.execution: ${input.execution}
  agentcode.visible-tools: ${JSON.stringify(input.visibleTools.join(' '))}
---
${input.body}
`,
    'utf8',
  );
  for (const [path, content] of Object.entries(input.resources ?? {})) {
    await writeFile(join(root, path), content, 'utf8');
  }
}

function createOrdinaryTool(
  name: string,
  execute: ToolDefinition<Record<string, never>>['execute'],
): ToolDefinition<Record<string, never>> {
  return {
    name,
    description: `Task 17 fixture tool ${name}.`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    validate: () => ({ ok: true, value: {} }),
    execute,
  };
}

function toolSuccess(toolName: string, data: unknown) {
  return {
    ok: true as const,
    toolName,
    data,
    meta: { durationMs: 0, timedOut: false },
  };
}

function toolCallEvents(id: string, name: string, args: Record<string, unknown>): ProviderEvent[] {
  return [
    { type: 'response.start' },
    { type: 'tool.call', call: { id, name, argumentsText: JSON.stringify(args) } },
    { type: 'response.complete', finishReason: 'tool_use' },
  ];
}

function textEvents(text: string): ProviderEvent[] {
  return [
    { type: 'response.start' },
    { type: 'content.delta', delta: text },
    { type: 'response.complete', finishReason: 'stop' },
  ];
}

function findToolMessage(
  requests: readonly { messages: readonly import('../../../src/providers/types.js').ChatMessage[] }[],
  toolName: string,
) {
  for (const request of requests) {
    const match = request.messages.find((message) => message.role === 'tool' && message.toolName === toolName);
    if (match?.role === 'tool') return match;
  }
  return undefined;
}

async function readJsonLines(path: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(path, 'utf8'))
    .trimEnd()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function disposeAppInstance(app: import('ink').Instance | undefined): Promise<void> {
  if (app === undefined) return;
  app.unmount();
  await app.waitUntilExit();
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for command-framework state.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
