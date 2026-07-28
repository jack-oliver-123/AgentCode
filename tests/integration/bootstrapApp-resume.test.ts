import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { type BootstrapDependencies, bootstrapApp } from '../../src/app/bootstrapApp.js';
import { SessionQueueStore } from '../../src/app/session/SessionQueueStore.js';
import type { SkillCatalog } from '../../src/app/skills/SkillCatalog.js';
import { SkillPrivateStore, type SkillPrivateStoreOpenOptions } from '../../src/app/skills/SkillPrivateStore.js';
import { SkillWatcher } from '../../src/app/skills/SkillWatcher.js';
import type { StatusService } from '../../src/app/status/StatusService.js';
import type { ProviderEvent } from '../../src/providers/types.js';
import { ChatSessionController, type ChatSessionControllerOptions } from '../../src/session/ChatSessionController.js';
import {
  SessionArchive,
  type SessionArchiveFileIo,
  type SessionArchivePort,
} from '../../src/session/SessionArchive.js';
import { type RestoredSession, loadSession } from '../../src/session/SessionRestore.js';
import type { WindowsAclPort } from '../../src/shared/windowsAcl.js';
import type { ToolDefinition } from '../../src/tools/types.js';
import type { AppProps } from '../../src/tui/App.js';
import { FakeProvider } from '../helpers/FakeProvider.js';
import { createTempWorkspace, writeAgentConfig } from '../helpers/tempConfig.js';

describe('bootstrapApp task09 resume 编排', { timeout: 30_000 }, () => {
  it('AC7: project-rules 加载后再初始化恢复上下文，并在 render 前完成全部接线', async () => {
    const workspace = await createTempWorkspace();
    const events: string[] = [];
    const restored = createRestoredSession();
    let capturedOptions: ChatSessionControllerOptions | undefined;
    let archiveResume: unknown;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-resume
`,
    );
    await writeFile(join(workspace.project, 'AGENTCODE.md'), 'TASK09_RULE_MARKER', 'utf8');

    const contextManager = {
      onTokenUsage: () => undefined,
      onMessagesAppended: () => {
        const rules = capturedOptions?.systemPromptRegistry?.find((module) => module.id === 'project-rules');
        expect(rules?.content).toContain('TASK09_RULE_MARKER');
        events.push('context-appended');
      },
      offloadToolResults: async () => undefined,
      compact: async () => ({ outcome: 'skipped', reason: 'below_threshold', attempts: 0 }),
    } as any;
    const dependencies: BootstrapDependencies = {
      pickSession: async () => {
        events.push('session-picked');
        return restored;
      },
      maybeClean: async () => undefined,
      createSessionArchive: (options) => {
        archiveResume = options.resume;
        return createStrictArchivePort();
      },
      createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
      createController: (options) => {
        capturedOptions = options;
        events.push('controller-created');
        return new ChatSessionController({ ...options, contextManager });
      },
    };
    let app: import('ink').Instance | undefined;

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          resumeMode: true,
          renderApp: (node) => {
            expect(React.isValidElement(node)).toBe(true);
            events.push('render');
            return createFakeInkInstance();
          },
        },
        dependencies,
      );

      expect(capturedOptions?.initialProviderContext).toEqual(restored.providerContext);
      expect(capturedOptions?.initialMessages).toEqual(restored.messages);
      expect(archiveResume).toEqual({
        sessionId: '20260102-030405-abcd',
        repairOffset: 123,
        expectedFile: { size: 456, mtimeMs: 789, dev: 1, ino: 2 },
      });
      expect(events).toEqual(['session-picked', 'controller-created', 'context-appended', 'render']);
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('无 resumeMode 时不调用选择器，清理器保持 fire-and-forget', async () => {
    const workspace = await createTempWorkspace();
    const pickSession = vi.fn(async () => createRestoredSession());
    const cleanerGate = new Promise<void>(() => undefined);
    let capturedOptions: ChatSessionControllerOptions | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-new
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: () => createFakeInkInstance(),
        },
        {
          pickSession,
          maybeClean: () => cleanerGate,
          createSessionArchive: createStrictArchivePort,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          createController: (options) => {
            capturedOptions = options;
            return new ChatSessionController(options);
          },
        },
      );

      expect(pickSession).not.toHaveBeenCalled();
      expect(capturedOptions?.initialProviderContext).toBeUndefined();
      expect(capturedOptions?.initialMessages).toBeUndefined();
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('从项目子目录启动时仍把根目录用于规则和会话持久化', async () => {
    const workspace = await createTempWorkspace();
    let loadedCwd: string | undefined;
    let sessionsDir: string | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-nested
`,
    );
    try {
      app = await bootstrapApp(
        {
          cwd: workspace.nestedProjectDirectory,
          homeDir: workspace.home,
          renderApp: () => createFakeInkInstance(),
        },
        {
          loadDynamicModules: async (cwd) => {
            loadedCwd = cwd;
            return [];
          },
          maybeClean: async () => undefined,
          createSessionArchive: (options) => {
            sessionsDir = options.sessionsDir;
            return createStrictArchivePort();
          },
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
        },
      );

      expect(loadedCwd).toBe(workspace.project);
      expect(sessionsDir).toBe(join(workspace.project, '.agentcode', 'sessions'));
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('restores the session Queue as paused without automatically starting it', async () => {
    const workspace = await createTempWorkspace();
    const restored = createRestoredSession();
    const queue = await SessionQueueStore.open({
      storageRoot: workspace.project,
      sessionId: restored.source!.sessionId,
    });
    await queue.add('pending after restart', 'plan');
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-queue
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          resumeMode: true,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          pickSession: async () => restored,
          maybeClean: async () => undefined,
          createSessionArchive: createStrictArchivePort,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
        },
      );

      expect(renderedNode?.props.runtime.getSnapshot()).toMatchObject({
        session: { id: restored.source!.sessionId, resumed: true },
        queue: { count: 1, paused: true, draining: false },
      });
      expect(queue.snapshot().items[0]).toMatchObject({
        payload: { kind: 'prompt', text: 'pending after restart' },
        agentMode: 'plan',
      });
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('treats command registry startup conflicts as fatal before rendering', async () => {
    const workspace = await createTempWorkspace();
    const renderApp = vi.fn(() => createFakeInkInstance());
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-registry
`,
    );

    try {
      await expect(
        bootstrapApp(
          {
            cwd: workspace.project,
            homeDir: workspace.home,
            renderApp,
          },
          {
            createCommandRegistry: () => {
              throw new Error('command registry conflict');
            },
          },
        ),
      ).rejects.toThrow('command registry conflict');
      expect(renderApp).not.toHaveBeenCalled();
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('keeps connected MCP tools while reporting an independently failed server', async () => {
    const workspace = await createTempWorkspace();
    const remoteTool = createMcpTool('connected__remote');
    const closeAll = vi.fn(async () => undefined);
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-mcp-partial
mcp_servers:
  connected:
    type: stdio
    command: ignored-connected
  failed:
    type: stdio
    command: ignored-failed
`,
    );
    await writeSkill(workspace.project, 'remote', remoteTool.name);

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          initMcpManager: async () => ({
            manager: {
              getTools: () => [remoteTool],
              searchTools: () => [remoteTool],
              closeAll,
            },
            initResults: [
              { serverName: 'connected', status: 'connected', tools: [remoteTool] },
              { serverName: 'failed', status: 'failed', tools: [], warning: 'injected connection failure' },
            ],
          }),
        },
      );

      expect(renderedNode?.props.runtime.getSnapshot().skills.counts).toMatchObject({
        available: 4,
        quarantined: 0,
      });
      await expect((renderedNode?.props.statusService as StatusService).getDetailedStatus()).resolves.toMatchObject({
        mcp: { status: 'available', configured: 2, connected: 1, failed: 1 },
      });
    } finally {
      await disposeAppInstance(app);
      expect(closeAll).toHaveBeenCalledOnce();
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('keeps the MCP tool universe frozen across Skill reloads and refreshes it only after restart', async () => {
    const workspace = await createTempWorkspace();
    const newTool = createMcpTool('server__new_tool');
    const closeAll = vi.fn(async () => undefined);
    const initialize = vi.fn(async () => ({
      manager: {
        getTools: () => currentTools,
        searchTools: () => [...currentTools],
        closeAll,
      },
      initResults: [{ serverName: 'server', status: 'connected' as const, tools: [...currentTools] }],
    }));
    let currentTools: readonly ToolDefinition[] = [];
    let watcher: SkillWatcher | undefined;
    let firstNode: React.ReactElement<AppProps> | undefined;
    let secondNode: React.ReactElement<AppProps> | undefined;
    let firstApp: import('ink').Instance | undefined;
    let secondApp: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-mcp-restart
mcp_servers:
  server:
    type: stdio
    command: ignored
`,
    );
    await writeSkill(workspace.project, 'new-tool', newTool.name);

    try {
      firstApp = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) firstNode = node;
            return createFakeInkInstance();
          },
        },
        {
          initMcpManager: initialize,
          openSkillPrivateStore: openTestPrivateStore,
          openSkillWatcher: async (options) => {
            watcher = await SkillWatcher.open(options);
            return watcher;
          },
        },
      );
      expect(firstNode?.props.runtime.getSnapshot().skills.counts).toMatchObject({
        available: 3,
        quarantined: 1,
      });

      currentTools = [newTool];
      await watcher!.reload();
      expect(firstNode?.props.runtime.getSnapshot().skills.counts).toMatchObject({
        available: 3,
        quarantined: 1,
      });
      expect(initialize).toHaveBeenCalledOnce();
      await disposeAppInstance(firstApp);
      firstApp = undefined;

      secondApp = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) secondNode = node;
            return createFakeInkInstance();
          },
        },
        { initMcpManager: initialize, openSkillPrivateStore: openTestPrivateStore },
      );
      expect(secondNode?.props.runtime.getSnapshot().skills.counts).toMatchObject({
        available: 4,
        quarantined: 0,
      });
      expect(initialize).toHaveBeenCalledTimes(2);
    } finally {
      await disposeAppInstance(firstApp);
      await disposeAppInstance(secondApp);
      expect(closeAll).toHaveBeenCalledTimes(initialize.mock.calls.length);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('rolls back MCP connections and signal listeners when tool registry construction fails', async () => {
    const workspace = await createTempWorkspace();
    const reservedTool = createMcpTool('activate_skill');
    const closeAll = vi.fn(async () => undefined);
    const renderApp = vi.fn(() => createFakeInkInstance());
    const signalCounts = {
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
    };
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-mcp-rollback
mcp_servers:
  collision:
    type: stdio
    command: ignored
`,
    );

    try {
      await expect(
        bootstrapApp(
          { cwd: workspace.project, homeDir: workspace.home, renderApp },
          {
            initMcpManager: async () => ({
              manager: {
                getTools: () => [reservedTool],
                searchTools: () => [reservedTool],
                closeAll,
              },
              initResults: [{ serverName: 'collision', status: 'connected', tools: [reservedTool] }],
            }),
            maybeClean: async () => undefined,
          },
        ),
      ).rejects.toThrow('reserved control tool name "activate_skill"');
      expect(renderApp).not.toHaveBeenCalled();
      expect(closeAll).toHaveBeenCalledOnce();
      expect(process.listenerCount('SIGINT')).toBe(signalCounts.sigint);
      expect(process.listenerCount('SIGTERM')).toBe(signalCounts.sigterm);
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('loads the published bundled catalog when user and project Skill roots are absent', async () => {
    const workspace = await createTempWorkspace();
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-skills
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        { openSkillWatcher: openManualWatcher },
      );

      expect(renderedNode?.props.runtime.getSnapshot().skills).toMatchObject({
        catalogGeneration: 1,
        counts: { available: 3, active: 0, quarantined: 0 },
        watchState: 'ready',
      });
      await expect(renderedNode?.props.inputRouter.route('/commit', 'tab')).resolves.toMatchObject({
        kind: 'completion',
        input: '/commit ',
      });
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('treats injected missing and invalid bundled roots as fatal before rendering', async () => {
    const workspace = await createTempWorkspace();
    const packageRoot = join(workspace.root, 'invalid-bundled-package');
    const invalidSkillsRoot = join(packageRoot, 'skills');
    await mkdir(join(invalidSkillsRoot, 'broken'), { recursive: true });
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'agentcode' }), 'utf8');
    await writeFile(join(invalidSkillsRoot, 'broken', 'SKILL.md'), 'not frontmatter', 'utf8');
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-fatal-skills
`,
    );
    const renderApp = vi.fn(() => createFakeInkInstance());

    try {
      await expect(
        bootstrapApp(
          {
            cwd: workspace.project,
            homeDir: workspace.home,
            bundledSkillRoot: join(workspace.root, 'missing-package', 'skills'),
            renderApp,
          },
          { maybeClean: async () => undefined },
        ),
      ).rejects.toMatchObject({ code: 'bundled_skill_root_missing' });
      await expect(
        bootstrapApp(
          {
            cwd: workspace.project,
            homeDir: workspace.home,
            bundledSkillRoot: invalidSkillsRoot,
            renderApp,
          },
          { maybeClean: async () => undefined },
        ),
      ).rejects.toMatchObject({ code: 'bundled_skill_invalid' });
      expect(renderApp).not.toHaveBeenCalled();
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('publishes watcher catalog changes to runtime commands and resets completion', async () => {
    const workspace = await createTempWorkspace();
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let publishWatcherSnapshot: (() => void) | undefined;
    let publishWatcherState: ((status: 'ready' | 'reloading') => void) | undefined;
    let reloadCatalog: (() => Promise<unknown>) | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-watch
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          openSkillWatcher: async (watcherOptions) => {
            const watcherState = {
              status: 'ready' as const,
              handleCount: 0,
              pollingTargetCount: 0,
              reloadCount: 0,
              maxConcurrentReloads: 0,
              blockAllBundledSkills: false,
              blockedBundledSkillNames: [],
            };
            publishWatcherSnapshot = () => watcherOptions.onPublished?.(watcherOptions.catalog.snapshot, watcherState);
            publishWatcherState = (status) => watcherOptions.onPublished?.(
              watcherOptions.catalog.snapshot,
              { ...watcherState, status },
            );
            reloadCatalog = () => watcherOptions.catalog.reload();
            return {
              state: watcherState,
              reload: async () => {
                await watcherOptions.catalog.reload();
                watcherOptions.onPublished?.(watcherOptions.catalog.snapshot, watcherState);
              },
              dispose: async () => undefined,
            };
          },
        },
      );
      const resetCompletion = vi.spyOn(renderedNode!.props.inputRouter, 'resetCompletion');
      publishWatcherState?.('reloading');
      expect(renderedNode?.props.runtime.getSnapshot().skills.watchState).toBe('reloading');
      await writeSkill(workspace.project, 'lint');
      await reloadCatalog?.();
      publishWatcherSnapshot?.();

      expect(resetCompletion).toHaveBeenCalled();
      expect(renderedNode?.props.runtime.getSnapshot().skills.counts.available).toBe(4);
      await expect(renderedNode?.props.inputRouter.route('/lint', 'tab')).resolves.toMatchObject({
        kind: 'completion',
        input: '/lint ',
      });
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('blocks all new bundled invocations after runtime damage and restores them after a valid reload', async () => {
    const workspace = await createTempWorkspace();
    const packageRoot = join(workspace.root, 'runtime-bundled-package');
    const bundledRoot = join(packageRoot, 'skills');
    const bundledSkill = join(bundledRoot, 'sample', 'SKILL.md');
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let watcher: SkillWatcher | undefined;
    let catalog: SkillCatalog | undefined;
    let app: import('ink').Instance | undefined;
    await mkdir(join(bundledRoot, 'sample'), { recursive: true });
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: 'agentcode' }), 'utf8');
    await writeSkillPackage(bundledRoot, 'sample');
    await writeSkillPackage(bundledRoot, 'other');
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-runtime-bundled
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          bundledSkillRoot: bundledRoot,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          openSkillWatcher: async (options) => {
            catalog = options.catalog;
            watcher = await SkillWatcher.open({ ...options, debounceMs: 10, pollingMs: 25 });
            return watcher;
          },
        },
      );
      const stableSnapshot = catalog!.snapshot;
      expect(renderedNode?.props.runtime.getSnapshot().skills.counts.available).toBe(2);

      await writeFile(bundledSkill, 'not frontmatter', 'utf8');
      await watcher!.reload();

      expect(catalog!.snapshot).toBe(stableSnapshot);
      expect(catalog!.snapshot.effectiveByName.has('sample')).toBe(true);
      expect(renderedNode?.props.runtime.getSnapshot().skills).toMatchObject({
        counts: { available: 0 },
        watchState: 'degraded',
      });
      await expect(renderedNode?.props.inputRouter.route('/sample', 'enter')).resolves.toMatchObject({
        kind: 'error',
        accepted: false,
      });
      await expect(renderedNode?.props.inputRouter.route('/other', 'enter')).resolves.toMatchObject({
        kind: 'error',
        accepted: false,
      });

      await writeSkillPackage(bundledRoot, 'sample');
      await watcher!.reload();
      expect(renderedNode?.props.runtime.getSnapshot().skills).toMatchObject({
        counts: { available: 2 },
        watchState: 'ready',
      });
      await expect(renderedNode?.props.inputRouter.route('/sample', 'tab')).resolves.toMatchObject({
        kind: 'completion',
        input: '/sample ',
      });
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('keeps restored active Skills session-local and clears them by creating a fresh session', async () => {
    const workspace = await createTempWorkspace();
    const restored = createRestoredSession();
    restored.activities = [
      {
        type: 'skill.activated',
        recordId: 'restored-commit',
        name: 'commit',
        sourceId: 'bundled:commit:commit',
        packageHash: 'a'.repeat(64),
        createdAt: 1,
      },
    ];
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-session-skills
`,
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          resumeMode: true,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          pickSession: async () => restored,
          maybeClean: async () => undefined,
          createSessionArchive: createStrictArchivePort,
        },
      );

      expect(renderedNode?.props.runtime.getSnapshot().skills.activeNames).toEqual(['commit']);
      await expect(renderedNode?.props.inputRouter.route('/clear', 'enter')).resolves.toMatchObject({
        kind: 'command',
        accepted: true,
      });
      expect(renderedNode?.props.runtime.getSnapshot().skills).toMatchObject({
        counts: { active: 0 },
        activeNames: [],
      });
    } finally {
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('fails closed when a session private store cannot be established', async () => {
    const workspace = await createTempWorkspace();
    const renderApp = vi.fn(() => createFakeInkInstance());
    const secureRoot = vi.fn(async () => {
      throw new Error('private ACL rejected');
    });
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-private-store
`,
    );

    try {
      await expect(
        bootstrapApp(
          { cwd: workspace.project, homeDir: workspace.home, renderApp },
          {
            maybeClean: async () => undefined,
            openSkillPrivateStore: (options) =>
              SkillPrivateStore.open({
                ...options,
                platform: 'win32',
                windowsAcl: { secureRoot, verifyChild: async () => undefined },
              }),
          },
        ),
      ).rejects.toThrow('Unable to establish a private workspace ACL');
      expect(secureRoot).toHaveBeenCalledOnce();
      expect(renderApp).not.toHaveBeenCalled();
    } finally {
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it('awaits watcher disposal through the public unmount and waitUntilExit lifecycle', async () => {
    const workspace = await createTempWorkspace();
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((resolve) => {
      releaseDispose = resolve;
    });
    const disposeWatcher = vi.fn(() => disposeGate);
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-bootstrap-dispose
`,
    );

    try {
      const app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          openSkillWatcher: async () => ({
            state: {
              status: 'ready',
              handleCount: 0,
              pollingTargetCount: 0,
              reloadCount: 0,
              maxConcurrentReloads: 0,
              blockAllBundledSkills: false,
              blockedBundledSkillNames: [],
            },
            reload: async () => undefined,
            dispose: disposeWatcher,
          }),
        },
      );

      app.unmount();
      let settled = false;
      const disposal = app.waitUntilExit().then(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(disposeWatcher).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      releaseDispose();
      await disposal;
      expect(settled).toBe(true);
    } finally {
      releaseDispose();
      await rm(workspace.root, { recursive: true, force: true });
    }
  });

  it.each(['committed', 'not_committed', 'uncertain'] as const)(
    'arbitrates a stable Skill activity ID as %s and never appends a duplicate',
    async (expectedStatus) => {
      const workspace = await createTempWorkspace();
      const sessionsDir = join(workspace.project, '.agentcode', 'sessions');
      let firstFailure = true;
      let wroteTornBytes = false;
      let blockReads = expectedStatus === 'uncertain';
      const io: Partial<SessionArchiveFileIo> = {};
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
            wroteTornBytes = true;
            await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            throw new Error('torn archive record');
          }
          return handle.write(buffer, offset, length, position);
        };
        if (expectedStatus === 'uncertain') {
          io.read = async (handle, buffer, offset, length, position) => {
            if (blockReads && wroteTornBytes) throw new Error('archive read-back unavailable');
            return handle.read(buffer, offset, length, position);
          };
        }
      }
      const archive = new SessionArchive({
        sessionsDir,
        resume: { sessionId: '20260721-010203-abcd' },
        io,
      });
      const activity = {
        type: 'skill.activated' as const,
        recordId: 'stable_activity_task17',
        name: 'sample',
        sourceId: 'project-agentcode:sample:sample',
        packageHash: 'a'.repeat(64),
        createdAt: 1,
      };

      try {
        await expect(archive.appendActivity(activity)).resolves.toEqual({ status: expectedStatus });
        if (expectedStatus === 'uncertain') {
          expect(archive.state).toBe('archive_io_uncertain');
          await expect(archive.appendActivity(activity)).resolves.toEqual({ status: 'uncertain' });
          blockReads = false;
          await expect(archive.reconcile()).resolves.toEqual({ status: 'not_committed' });
        }
        await expect(archive.appendActivity(activity)).resolves.toEqual({ status: 'committed' });
        await expect(archive.appendActivity(activity)).resolves.toEqual({ status: 'committed' });
        const records = await readJsonLines(archive.filePath);
        expect(records.filter((record) => record['recordId'] === activity.recordId)).toHaveLength(1);
      } finally {
        await rm(workspace.root, { recursive: true, force: true });
      }
    },
  );

  it('preserves a complete unknown record while repairing a torn tail, appending, and restarting', async () => {
    const workspace = await createTempWorkspace();
    const sessionId = '20260721-020304-abcd';
    const sessionsDir = join(workspace.project, '.agentcode', 'sessions');
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const seed = new SessionArchive({ sessionsDir, resume: { sessionId } });
    let firstProps: AppProps | undefined;
    let firstApp: import('ink').Instance | undefined;
    let secondApp: import('ink').Instance | undefined;
    let restartedOptions: ChatSessionControllerOptions | undefined;
    const firstProvider = new FakeProvider(textEvents('CONTINUED_AFTER_REPAIR'));

    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-repair
permission_mode: yolo
`,
    );
    await seed.append([
      { role: 'user', content: 'seed question' },
      { role: 'assistant', content: 'seed answer' },
    ]);
    const knownBytes = await readFile(filePath);
    const unknownLine = Buffer.from(
      `${JSON.stringify({ _record: 'future-v99', opaque: { keep: 'BYTE_EXACT_UNKNOWN' } })}\n`,
      'utf8',
    );
    await appendFile(filePath, Buffer.concat([unknownLine, Buffer.from('{"torn":', 'utf8')]));
    const expectedPrefix = Buffer.concat([knownBytes, unknownLine]);
    const restored = await loadSession(filePath, workspace.project);
    expect(restored.source?.repairOffset).toBe(expectedPrefix.length);

    try {
      firstApp = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          resumeMode: true,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) firstProps = node.props;
            return createFakeInkInstance();
          },
        },
        {
          pickSession: async () => restored,
          maybeClean: async () => undefined,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          openSkillPrivateStore: openTestPrivateStore,
          openSkillWatcher: openManualWatcher,
          createController: (options) => new ChatSessionController({ ...options, provider: firstProvider }),
        },
      );
      if (firstProps === undefined) throw new Error('First resumed app was not rendered.');
      await expect(firstProps.inputRouter.route('continue after repair', 'enter')).resolves.toMatchObject({
        kind: 'prompt',
        accepted: true,
      });
      await vi.waitFor(() => {
        expect(firstProvider.requests).toHaveLength(1);
        expect(firstProps!.runtime.getSnapshot().run.phase).toBe('idle');
      }, { timeout: 5_000, interval: 25 });
      await disposeAppInstance(firstApp);
      firstApp = undefined;

      const repairedBytes = await readFile(filePath);
      expect(repairedBytes.subarray(0, expectedPrefix.length)).toEqual(expectedPrefix);
      expect(repairedBytes.toString('utf8')).not.toContain('{"torn":');
      expect(repairedBytes.toString('utf8')).toContain('CONTINUED_AFTER_REPAIR');

      const restoredAgain = await loadSession(filePath, workspace.project);
      secondApp = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          resumeMode: true,
          renderApp: () => createFakeInkInstance(),
        },
        {
          pickSession: async () => restoredAgain,
          maybeClean: async () => undefined,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          openSkillPrivateStore: openTestPrivateStore,
          openSkillWatcher: openManualWatcher,
          createController: (options) => {
            restartedOptions = options;
            return new ChatSessionController({ ...options, provider: new FakeProvider([]) });
          },
        },
      );
      expect(restartedOptions?.initialProviderContext).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'assistant', content: 'CONTINUED_AFTER_REPAIR' })]),
      );
    } finally {
      firstProvider.release();
      await disposeAppInstance(firstApp);
      await disposeAppInstance(secondApp);
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(['missing-root', 'existing-root'] as const)(
    'discovers a new Skill by polling only from a %s nearest parent',
    async (fixture) => {
      const workspace = await createTempWorkspace();
      let renderedNode: React.ReactElement<AppProps> | undefined;
      let watcher: SkillWatcher | undefined;
      let app: import('ink').Instance | undefined;
      const skillsRoot = join(workspace.project, '.agentcode', 'skills');
      if (fixture === 'existing-root') await mkdir(skillsRoot, { recursive: true });
      await writeAgentConfig(
        workspace.project,
        `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-poll
`,
      );

      try {
        app = await bootstrapApp(
          {
            cwd: workspace.project,
            homeDir: workspace.home,
            renderApp: (node) => {
              if (React.isValidElement<AppProps>(node)) renderedNode = node;
              return createFakeInkInstance();
            },
          },
          {
            maybeClean: async () => undefined,
            createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
            openSkillPrivateStore: openTestPrivateStore,
            openSkillWatcher: async (options) => {
              watcher = await SkillWatcher.open({
                ...options,
                backend: {
                  watch: () => ({ close: () => undefined }),
                },
                debounceMs: 5,
                pollingMs: 20,
              });
              return watcher;
            },
          },
        );
        await writeSkill(workspace.project, `polled-${fixture === 'missing-root' ? 'root' : 'package'}`);
        await vi.waitFor(
          () => {
            expect({
              available: renderedNode?.props.runtime.getSnapshot().skills.counts.available,
              watcher: watcher?.state,
            }).toMatchObject({ available: 4, watcher: { lastTrigger: 'poll' } });
          },
          { timeout: 15_000, interval: 10 },
        );
        const name = fixture === 'missing-root' ? 'polled-root' : 'polled-package';
        await expect(renderedNode?.props.inputRouter.route(`/${name}`, 'tab')).resolves.toMatchObject({
          kind: 'completion',
          input: `/${name} `,
        });
      } finally {
        await disposeAppInstance(app);
        await rm(workspace.root, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it('fails a materialized resource before returning a path when child ACL verification fails', async () => {
    const workspace = await createTempWorkspace();
    const provider = new FakeProvider((_request, callIndex) =>
      callIndex === 0
        ? toolCallEvents('materialize-call', 'read_skill_resource', {
            name: 'acl-child',
            path: 'secret.bin',
            mode: 'materialize',
          })
        : textEvents('handled ACL failure'),
    );
    const failingAcl: WindowsAclPort = {
      secureRoot: async () => undefined,
      verifyChild: async () => {
        throw new Error('unsafe child ACL');
      },
    };
    let renderedNode: React.ReactElement<AppProps> | undefined;
    let app: import('ink').Instance | undefined;
    await writeAgentConfig(
      workspace.project,
      `
protocol: openai
model: gpt-4.1
base_url: https://api.openai.com/v1
api_key: sk-test-task17-child-acl
permission_mode: yolo
`,
    );
    await writeSkill(workspace.project, 'acl-child', '');
    await writeFile(
      join(workspace.project, '.agentcode', 'skills', 'acl-child', 'secret.bin'),
      Buffer.from([0, 1, 2, 255]),
    );

    try {
      app = await bootstrapApp(
        {
          cwd: workspace.project,
          homeDir: workspace.home,
          renderApp: (node) => {
            if (React.isValidElement<AppProps>(node)) renderedNode = node;
            return createFakeInkInstance();
          },
        },
        {
          maybeClean: async () => undefined,
          createAutoNoteWriter: () => ({ maybeUpdate: async () => undefined }),
          openSkillWatcher: openManualWatcher,
          openSkillPrivateStore: (options) =>
            SkillPrivateStore.open({
              ...options,
              platform: 'win32',
              windowsAcl: failingAcl,
            }),
          createController: (options) => new ChatSessionController({ ...options, provider }),
        },
      );
      await expect(renderedNode?.props.inputRouter.route('/acl-child', 'enter')).resolves.toMatchObject({
        kind: 'command',
        accepted: true,
      });
      await vi.waitFor(() => {
        expect(provider.requests).toHaveLength(2);
        expect(renderedNode?.props.runtime.getSnapshot().run.phase).toBe('idle');
      });
      const toolMessage = provider.requests[1]?.messages.find(
        (message) => message.role === 'tool' && message.toolName === 'read_skill_resource',
      );
      expect(toolMessage?.content).toContain('Unable to verify a private child ACL');
      expect(toolMessage?.content).not.toContain(workspace.project);
    } finally {
      provider.release();
      await disposeAppInstance(app);
      await rm(workspace.root, { recursive: true, force: true });
    }
  }, 15_000);
});

function createRestoredSession(): RestoredSession {
  return {
    providerContext: [
      { role: 'user', content: '历史问题' },
      { role: 'assistant', content: '历史回答' },
    ],
    messages: [
      { id: 'old-user', role: 'user', parts: [{ type: 'text', text: '历史问题' }], createdAt: 1 },
      { id: 'old-agent', role: 'assistant', parts: [{ type: 'text', text: '历史回答' }], createdAt: 2 },
    ],
    source: {
      sessionId: '20260102-030405-abcd',
      filePath: '/project/.agentcode/sessions/20260102-030405-abcd.jsonl',
      repairOffset: 123,
      expectedFile: { size: 456, mtimeMs: 789, dev: 1, ino: 2 },
    },
  };
}

function createFakeInkInstance(): import('ink').Instance {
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

async function openManualWatcher() {
  return {
    state: {
      status: 'ready' as const,
      handleCount: 0,
      pollingTargetCount: 0,
      reloadCount: 0,
      maxConcurrentReloads: 0,
      blockAllBundledSkills: false,
      blockedBundledSkillNames: [] as string[],
    },
    reload: async () => undefined,
    dispose: async () => undefined,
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

async function readJsonLines(path: string): Promise<Array<Record<string, unknown>>> {
  return (await readFile(path, 'utf8'))
    .trimEnd()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createStrictArchivePort(): SessionArchivePort {
  return {
    append: async () => undefined,
    appendActivity: async () => ({ status: 'committed' as const }),
    appendSkillTurnEnvelope: async () => ({ status: 'committed' as const }),
    reconcile: async () => ({ status: 'committed' as const }),
    state: 'ready',
    assertReady: () => undefined,
  };
}

async function writeSkill(projectRoot: string, name: string, visibleTools = 'read_file'): Promise<void> {
  await writeSkillPackage(join(projectRoot, '.agentcode', 'skills'), name, visibleTools);
}

async function writeSkillPackage(skillsRoot: string, name: string, visibleTools = 'read_file'): Promise<void> {
  const root = join(skillsRoot, name);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'SKILL.md'),
    `---
name: ${name}
description: Run focused ${name} checks when project validation is needed.
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: "${visibleTools}"
---
# ${name}

Run the requested project checks.
`,
    'utf8',
  );
}

async function disposeAppInstance(app: import('ink').Instance | undefined): Promise<void> {
  if (app === undefined) return;
  app.unmount();
  await app.waitUntilExit();
}

function createMcpTool(name: string): ToolDefinition {
  return {
    name,
    description: `Injected MCP tool ${name}.`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    validate: (value) => ({ ok: true, value }),
    execute: async () => ({
      ok: true,
      toolName: name,
      data: null,
      meta: { durationMs: 0, timedOut: false },
    }),
  };
}
