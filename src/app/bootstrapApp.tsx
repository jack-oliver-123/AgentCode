import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Instance, render } from 'ink';
import type React from 'react';

import { createBuiltinCommandRegistry } from '../commands/builtins/index.js';
import { CommandCompletionService } from '../commands/completion.js';
import { CommandContextBuilder } from '../commands/context.js';
import { CommandDispatcher } from '../commands/dispatcher.js';
import { CommandParser } from '../commands/parser.js';
import {
  CompositeCommandRegistryView,
  SkillCommandRegistry,
  type SkillCommandSnapshot,
} from '../commands/skillRegistry.js';
import { type LoadConfigOptions, loadConfig } from '../config/loadConfig.js';
import type { McpServerEntry } from '../config/mcpSchema.js';
import { lookupContextWindow } from '../context/contextWindow.js';
import { initMcpManager } from '../mcp/McpManager.js';
import { createHttpTransport } from '../mcp/transport/HttpTransport.js';
import { createStdioTransport } from '../mcp/transport/StdioTransport.js';
import type { McpTransport } from '../mcp/transport/types.js';
import type { McpManagerInitResult } from '../mcp/types.js';
import { AutoNoteWriter, type AutoNoteWriterOptions, type AutoNoteWriterPort } from '../notes/AutoNoteWriter.js';
import { createProvider } from '../providers/createProvider.js';
import { ChatSessionController, type ChatSessionControllerOptions } from '../session/ChatSessionController.js';
import { pickSession } from '../session/ResumeSelector.js';
import { SessionArchive, type SessionArchiveOptions, type SessionArchivePort } from '../session/SessionArchive.js';
import { type SessionCleanerOptions, maybeClean } from '../session/SessionCleaner.js';
import { getGitContext } from '../system-prompt/getGitContext.js';
import { loadDynamicModules } from '../system-prompt/index.js';
import {
  createEditFileTool,
  createGlobFilesTool,
  createReadFileTool,
  createRunCommandTool,
  createSearchCodeTool,
  createWriteFileTool,
} from '../tools/builtins/index.js';
import { createMcpSearchTool } from '../tools/builtins/mcpSearchTools.js';
import type { PermissionChecker } from '../tools/permissions/types.js';
import { createCompositeRegistry, createDefaultToolRegistry, createStaticRegistry } from '../tools/registry.js';
import { assertOrdinaryToolDefinitions } from '../tools/scopedRegistry.js';
import { App } from '../tui/App.js';
import { createPermissionPromptCoordinator } from '../tui/permissionPromptCoordinator.js';
import { InteractionCoordinator, type InteractionRequest } from './interaction/InteractionCoordinator.js';
import { type MemoryIndexSnapshot, MemoryManager, memoryDeleteFingerprint } from './memory/MemoryManager.js';
import { PermissionManager, type PermissionRuleView } from './permissions/PermissionManager.js';
import { ReviewRunner, type ReviewRunnerOptions } from './review/ReviewRunner.js';
import { freezeReviewTarget, validateFrozenReviewTarget } from './review/targetFreeze.js';
import { AppCommandExecutor, type SkillCommandRuntimePort } from './runtime/AppCommandExecutor.js';
import { AppRuntime } from './runtime/AppRuntime.js';
import {
  AppSessionRuntime,
  type QueuedSkillResolution,
  type RuntimeSessionController,
} from './runtime/AppSessionRuntime.js';
import { InputRouter, type RouteAcceptance } from './runtime/InputRouter.js';
import type { SkillRuntimeSnapshot } from './runtime/types.js';
import type { SessionQueueStore } from './session/SessionQueueStore.js';
import { SessionWorkspace, type WorkspaceSessionSummary } from './session/SessionWorkspace.js';
import { SkillCatalog } from './skills/SkillCatalog.js';
import { SkillPackageReader } from './skills/SkillPackageReader.js';
import { SkillPrivateStore, type SkillPrivateStoreOpenOptions } from './skills/SkillPrivateStore.js';
import { SkillPromptRenderer } from './skills/SkillPromptRenderer.js';
import { SkillRunController, type SkillRunControllerOptions } from './skills/SkillRunController.js';
import { SkillSessionRuntime, type SkillSessionRuntimeOptions } from './skills/SkillSessionRuntime.js';
import { SkillWatcher, type SkillWatcherOpenOptions, type SkillWatcherState } from './skills/SkillWatcher.js';
import { type ResolveBundledSkillRootOptions, resolveBundledSkillRoot } from './skills/bundledRoot.js';
import type { SkillCatalogSnapshot, SkillDefinition, SkillInvocation, SkillSessionSnapshot } from './skills/types.js';
import { StatusService } from './status/StatusService.js';

export type RenderApp = (node: React.ReactNode) => Instance;

export interface BootstrapAppOptions extends LoadConfigOptions {
  fetch?: typeof fetch;
  renderApp?: RenderApp;
  resumeMode?: boolean;
  bundledSkillRoot?: string;
}

export interface BootstrapSkillWatcherPort {
  readonly state: SkillWatcherState;
  reload(): Promise<void>;
  dispose(): Promise<void>;
}

export interface BootstrapDependencies {
  createCommandRegistry?: typeof createBuiltinCommandRegistry;
  loadDynamicModules?: typeof loadDynamicModules;
  pickSession?: typeof pickSession;
  maybeClean?: (cwd: string, options?: SessionCleanerOptions) => Promise<void>;
  createSessionArchive?: (options: SessionArchiveOptions) => SessionArchivePort;
  createAutoNoteWriter?: (options: AutoNoteWriterOptions) => AutoNoteWriterPort;
  createController?: (options: ChatSessionControllerOptions) => RuntimeSessionController;
  createReviewRunner?: (options: ReviewRunnerOptions) => ReviewRunner;
  freezeReviewTarget?: typeof freezeReviewTarget;
  resolveBundledSkillRoot?: (options?: ResolveBundledSkillRootOptions) => Promise<string>;
  openSkillCatalog?: typeof SkillCatalog.open;
  openSkillWatcher?: (options: SkillWatcherOpenOptions) => Promise<BootstrapSkillWatcherPort>;
  openSkillPrivateStore?: (options: SkillPrivateStoreOpenOptions) => Promise<SkillPrivateStore>;
  createSkillRunController?: (options: SkillRunControllerOptions) => SkillRunController;
  createSkillSessionRuntime?: (options: SkillSessionRuntimeOptions) => SkillSessionRuntime;
  createSessionQueue?: (sessionId: string) => Promise<SessionQueueStore>;
  initMcpManager?: typeof initMcpManager;
}

function createDefaultTransport(entry: McpServerEntry): McpTransport {
  return entry.type === 'stdio' ? createStdioTransport(entry) : createHttpTransport(entry);
}

export async function bootstrapApp(
  options: BootstrapAppOptions = {},
  dependencies: BootstrapDependencies = {},
): Promise<Instance> {
  const { cwd, fetch, homeDir, renderApp = render } = options;
  const runtimeCwd = cwd ?? process.cwd();
  const runtimeHomeDir = homeDir ?? homedir();
  const resolvedConfig = await loadConfig({ cwd: runtimeCwd, homeDir: runtimeHomeDir });
  const projectRoot = resolvedConfig.source === 'project' ? dirname(dirname(resolvedConfig.path)) : runtimeCwd;
  const provider = createProvider({
    config: resolvedConfig.config,
    ...(fetch !== undefined ? { fetch } : {}),
  });

  const loadModules = dependencies.loadDynamicModules ?? loadDynamicModules;
  const selectSession = dependencies.pickSession ?? pickSession;
  const cleanSessions = dependencies.maybeClean ?? maybeClean;
  const createArchive = dependencies.createSessionArchive ?? ((archiveOptions) => new SessionArchive(archiveOptions));
  const createNoteWriter = dependencies.createAutoNoteWriter ?? ((writerOptions) => new AutoNoteWriter(writerOptions));
  const createController =
    dependencies.createController ?? ((controllerOptions) => new ChatSessionController(controllerOptions));
  const createReviewRunner = dependencies.createReviewRunner ?? ((reviewOptions) => new ReviewRunner(reviewOptions));
  const createCommandRegistry = dependencies.createCommandRegistry ?? createBuiltinCommandRegistry;
  const resolveSkillRoot = dependencies.resolveBundledSkillRoot ?? resolveBundledSkillRoot;
  const openSkillCatalog = dependencies.openSkillCatalog ?? SkillCatalog.open;
  const openSkillWatcher = dependencies.openSkillWatcher ?? SkillWatcher.open;
  const openSkillPrivateStore = dependencies.openSkillPrivateStore ?? SkillPrivateStore.open;
  const createSkillRunController =
    dependencies.createSkillRunController ?? ((skillOptions) => new SkillRunController(skillOptions));
  const createSkillSessionRuntime =
    dependencies.createSkillSessionRuntime ?? ((skillOptions) => new SkillSessionRuntime(skillOptions));
  const initializeMcpManager = dependencies.initMcpManager ?? initMcpManager;

  const modulesPromise = loadModules(projectRoot, runtimeHomeDir);
  void cleanSessions(projectRoot).catch((error) => console.warn('[SessionCleaner] 后台清理失败', error));
  const restoredSession = options.resumeMode === true ? await selectSession(projectRoot) : null;
  const systemPromptRegistry = await modulesPromise;
  const permissionPromptCoordinator = createPermissionPromptCoordinator();

  let acquiredMcp: Awaited<ReturnType<typeof createToolEnvironment>> | undefined;
  let skillWatcher: BootstrapSkillWatcherPort | undefined;
  let startedSessionRuntime: AppSessionRuntime | undefined;
  let startedWorkspace: SessionWorkspace<RuntimeSessionController> | undefined;
  try {
    const mcp = await createToolEnvironment(
      resolvedConfig.config.mcpServers,
      permissionPromptCoordinator.dispose,
      initializeMcpManager,
    );
    acquiredMcp = mcp;
    assertOrdinaryToolDefinitions(mcp.toolRegistry.list());
    const bundledRoot = await resolveSkillRoot({
      ...(options.bundledSkillRoot === undefined ? {} : { injectedRoot: options.bundledSkillRoot }),
    });
    const packageReader = new SkillPackageReader();
    const skillCatalog = await openSkillCatalog({
      projectRoot,
      homeDir: runtimeHomeDir,
      bundledRoot,
      toolRegistry: mcp.toolRegistry,
      packageReader,
    });
    let catalogSnapshot = skillCatalog.snapshot;
    let watcherState: SkillWatcherState = {
      status: 'ready',
      handleCount: 0,
      pollingTargetCount: 0,
      reloadCount: 0,
      maxConcurrentReloads: 0,
      blockAllBundledSkills: false,
      blockedBundledSkillNames: Object.freeze([]),
    };
    const skillRuntimeByController = new WeakMap<RuntimeSessionController, SkillSessionRuntime>();
    const skillRefs: {
      appRuntime?: AppRuntime;
      workspace?: SessionWorkspace<RuntimeSessionController>;
      inputRouter?: InputRouter;
      commands?: SkillCommandRegistry;
    } = {};
    const publishedCatalog = (): SkillCatalogSnapshot => withWatcherState(catalogSnapshot, watcherState);
    const activeSkillSession = (): SkillSessionRuntime | undefined => {
      const workspace = skillRefs.workspace;
      return workspace === undefined ? undefined : skillRuntimeByController.get(workspace.getActiveController());
    };
    const publishSkillState = (): void => {
      const snapshot = publishedCatalog();
      const commands = skillRefs.commands;
      if (commands !== undefined) commands.publish(snapshot);
      skillRefs.inputRouter?.resetCompletion();
      const workspace = skillRefs.workspace;
      const appRuntime = skillRefs.appRuntime;
      const sessionSkills = activeSkillSession();
      if (workspace !== undefined && appRuntime !== undefined && sessionSkills !== undefined) {
        appRuntime.dispatch({
          type: 'skills.changed',
          sessionId: workspace.getActiveSnapshot().id,
          skills: toSkillRuntimeSnapshot(snapshot, commands?.capture(), sessionSkills.snapshot),
        });
      }
    };
    skillWatcher = await openSkillWatcher({
      catalog: skillCatalog,
      onPublished: (snapshot, state) => {
        catalogSnapshot = snapshot;
        watcherState = state;
        publishSkillState();
      },
    });
    watcherState = skillWatcher.state;

    const commandRegistryRef: { current?: CompositeCommandRegistryView } = {};
    const skillCommandsRef: { current?: SkillCommandRegistry } = {};
    const coreCommandRegistry = createCommandRegistry({
      getCommandRegistry: () => {
        if (commandRegistryRef.current === undefined) {
          throw new Error('Composite command registry is not initialized.');
        }
        return commandRegistryRef.current;
      },
      getSkillCommands: () => skillCommandsRef.current,
    });
    const skillCommands = new SkillCommandRegistry(coreCommandRegistry);
    const commandRegistry = new CompositeCommandRegistryView(coreCommandRegistry, skillCommands);
    skillCommandsRef.current = skillCommands;
    commandRegistryRef.current = commandRegistry;
    skillRefs.commands = skillCommands;
    publishSkillState();

    const autoNoteWriter = resolvedConfig.config.autoNotesEnabled
      ? createNoteWriter({
          provider,
          model: resolvedConfig.config.model,
          timeoutMs: resolvedConfig.config.request.timeoutMs,
          cwd: projectRoot,
          homeDir: runtimeHomeDir,
        })
      : undefined;

    const runtimeRef: { current?: AppRuntime } = {};
    const permissionManagerRef: { current?: PermissionManager } = {};
    let latestRules: readonly PermissionRuleView[] = [];
    const initialAgentMode = 'default' as const;
    const permissionManager = await PermissionManager.open({
      selectedMode: resolvedConfig.config.permissionMode,
      agentMode: initialAgentMode,
      cwd: projectRoot,
      homeDir: runtimeHomeDir,
      askPermission: permissionPromptCoordinator.askPermission,
      onAudit: async (event) => {
        runtimeRef.current?.dispatch({
          type: 'audit.appended',
          event: {
            id: `permission-${event.generation}-${event.createdAt}`,
            operation: event.operation,
            createdAt: event.createdAt,
            data: { ...event },
          },
        });
        const manager = permissionManagerRef.current;
        if (manager !== undefined) {
          runtimeRef.current?.dispatch({ type: 'permission.changed', permissions: manager.snapshot() });
          latestRules = await manager.getRuleViews();
        }
      },
    });
    permissionManagerRef.current = permissionManager;

    const promptRenderer = new SkillPromptRenderer();
    const requireSkillSession = (sessionId: string): SkillSessionRuntime => {
      const workspace = skillRefs.workspace;
      if (workspace === undefined || workspace.getActiveSnapshot().id !== sessionId) {
        throw new Error(`Active session changed before Skill execution: ${sessionId}.`);
      }
      const runtime = skillRuntimeByController.get(workspace.getActiveController());
      if (runtime === undefined) throw new Error('Skill session runtime is unavailable.');
      return runtime;
    };
    const prepareSkillInvocation = async (input: {
      readonly operationId: string;
      readonly sessionId: string;
      readonly agentMode: 'default' | 'plan';
      readonly definition: SkillDefinition;
      readonly rawArguments: string;
      readonly argv: readonly string[];
      readonly uiText: string;
    }): Promise<QueuedSkillResolution> => {
      const catalog = publishedCatalog();
      const current = catalog.effectiveByName.get(input.definition.name);
      if (current === undefined) {
        const quarantined = catalog.quarantined.some((candidate) => candidate.name === input.definition.name);
        return {
          status: 'rejected',
          code: quarantined ? 'skill_quarantined' : 'skill_missing',
          message: quarantined
            ? `Skill "${input.definition.name}" is quarantined.`
            : `Skill "${input.definition.name}" is unavailable.`,
        };
      }
      if (
        current.source.sourceId !== input.definition.source.sourceId ||
        current.packageHash !== input.definition.packageHash
      ) {
        return {
          status: 'rejected',
          code: 'skill_source_mismatch',
          message: `Skill "${input.definition.name}" changed before invocation.`,
        };
      }

      const runtime = requireSkillSession(input.sessionId);
      if (current.execution === 'isolated') {
        const binding = promptRenderer.renderInvocationBinding({
          definition: current,
          rawArguments: input.rawArguments,
          argv: input.argv,
          trigger: 'user',
        });
        if (!binding.ok) {
          return {
            status: 'rejected',
            code: 'skill_quarantined',
            message: 'Skill invocation arguments exceed the configured limit.',
          };
        }
        const invocation: SkillInvocation = Object.freeze({
          skillRunId: stableSkillId('run', input.sessionId, input.operationId, current.name),
          name: current.name,
          sourceId: current.source.sourceId,
          packageHash: current.packageHash,
          providerContent: binding.content,
          uiText: input.uiText,
          rawArguments: input.rawArguments,
          argv: Object.freeze([...input.argv]),
          trigger: 'user',
        });
        return { status: 'ready', launch: { kind: 'isolated', invocation, definition: current } };
      }

      const runId = stableSkillId('prepare', input.sessionId, input.operationId, current.name);
      try {
        await runtime.beginTopLevelRun({
          runId,
          catalog,
          mode: input.agentMode,
          ordinaryToolRegistry: mcp.toolRegistry,
          modelContextTokens: lookupContextWindow(resolvedConfig.config.model),
        });
        const prepared = await runtime.prepareSharedInvocation({
          runId,
          name: current.name,
          operationId: input.operationId,
          rawArguments: input.rawArguments,
          argv: input.argv,
          uiText: input.uiText,
          trigger: 'user',
        });
        if (prepared.status === 'prepared') {
          return {
            status: 'ready',
            launch: {
              kind: 'shared',
              invocation: prepared.invocation,
              catalog,
            },
          };
        }
        if (prepared.status === 'not_committed' || prepared.status === 'uncertain') {
          return {
            status: 'rejected',
            code: 'skill_persistence_failed',
            message: 'Skill activation was not durably committed.',
          };
        }
        if (!('code' in prepared)) {
          return {
            status: 'rejected',
            code: 'skill_persistence_failed',
            message: 'Skill activation completed without an invocation binding.',
          };
        }
        return {
          status: 'rejected',
          code:
            prepared.code === 'skill_not_found'
              ? 'skill_missing'
              : prepared.code === 'stale_skill_definition'
                ? 'skill_source_mismatch'
                : 'skill_quarantined',
          message: prepared.message,
        };
      } catch (error) {
        return {
          status: 'rejected',
          code: 'skill_persistence_failed',
          message: errorMessage(error),
        };
      } finally {
        runtime.endTopLevelRun(runId);
        publishSkillState();
      }
    };

    const workspace = await SessionWorkspace.open<RuntimeSessionController>({
      storageRoot: projectRoot,
      selectedPermissionMode: resolvedConfig.config.permissionMode,
      ...(dependencies.createSessionQueue === undefined ? {} : { createQueue: dependencies.createSessionQueue }),
      createController: async ({ session, restored }) => {
        const sessionArchive = createArchive({
          sessionsDir: join(projectRoot, '.agentcode', 'sessions'),
          resume: {
            sessionId: session.id,
            ...(restored?.source?.repairOffset !== undefined && restored.source.expectedFile !== undefined
              ? { repairOffset: restored.source.repairOffset, expectedFile: restored.source.expectedFile }
              : {}),
          },
        });
        const privateRoot = join(projectRoot, '.agentcode', 'skill-workspaces', session.id);
        const privateStore = await openSkillPrivateStore({
          safeRoot: projectRoot,
          root: privateRoot,
          reader: packageReader,
        });
        const sessionSkillRuntimeRef: { current?: SkillSessionRuntime } = {};
        const skillRunController = createSkillRunController({
          provider,
          mainModel: resolvedConfig.config.model,
          mainContextWindowTokens: lookupContextWindow(resolvedConfig.config.model),
          ordinaryToolRegistry: mcp.toolRegistry,
          workspaceRoot: privateRoot,
          thinking: resolvedConfig.config.thinking,
          createToolContext: (signal) => ({
            cwd: runtimeCwd,
            timeoutMs: resolvedConfig.config.request.timeoutMs,
            secrets: [resolvedConfig.config.apiKey],
            maxOutputBytes: 64 * 1024,
            ...(signal === undefined ? {} : { signal }),
            permissionChecker: createSessionPermissionChecker(permissionManager),
            assertCanExecute: () => {
              if (sessionSkillRuntimeRef.current === undefined) {
                throw new Error('Skill session runtime is not initialized.');
              }
              sessionSkillRuntimeRef.current.assertExecutionReady();
            },
          }),
        });
        const sessionSkillRuntime = createSkillSessionRuntime({
          sessionId: session.id,
          archive: sessionArchive,
          getCatalogSnapshot: publishedCatalog,
          packageReader,
          privateStore,
          promptRenderer,
          skillRunController,
          ...(restored?.activities === undefined ? {} : { restoredActivities: restored.activities }),
        });
        sessionSkillRuntimeRef.current = sessionSkillRuntime;
        const controller = createController({
          provider,
          config: resolvedConfig.config,
          toolRegistry: mcp.toolRegistry,
          cwd: runtimeCwd,
          toolTimeoutMs: resolvedConfig.config.request.timeoutMs,
          systemPromptRegistry,
          askPermission: permissionPromptCoordinator.askPermission,
          expireApprovals: () => permissionPromptCoordinator.expireAll(),
          homeDir: runtimeHomeDir,
          sessionArchive,
          agentMode: session.agentMode,
          permissionMode: session.selectedPermissionMode,
          permissionManager,
          skillSessionRuntime: sessionSkillRuntime,
          skillRunController,
          readSkillResource: (definition, input) =>
            sessionSkillRuntime.readDefinitionResource(definition, input.path, input.mode, input.assertCanExecute),
          ...(autoNoteWriter !== undefined ? { autoNoteWriter } : {}),
          ...(restored !== undefined
            ? {
                initialProviderContext: restored.providerContext,
                initialMessages: restored.messages,
                ...(restored.activities !== undefined ? { initialActivities: restored.activities } : {}),
              }
            : {}),
        });
        skillRuntimeByController.set(controller, sessionSkillRuntime);
        return controller;
      },
      ...(restoredSession !== null ? { initial: { restored: restoredSession } } : {}),
    });
    startedWorkspace = workspace;

    await permissionManager.activateSession(workspace.getActiveSnapshot().id);
    await permissionManager.setSelectedMode(workspace.getActiveSnapshot().selectedPermissionMode, { confirmed: true });
    await permissionManager.setModeCap({ agentMode: workspace.getActiveSnapshot().agentMode, reviewActive: false });

    skillRefs.workspace = workspace;
    const initialSkillSession = requireSkillSession(workspace.getActiveSnapshot().id);

    const appRuntime = new AppRuntime({
      mode: workspace.getActiveSnapshot().agentMode,
      session: workspace.getActiveSnapshot(),
      queue: toRuntimeQueue(workspace),
      permissions: permissionManager.snapshot(),
      skills: toSkillRuntimeSnapshot(publishedCatalog(), skillCommands.capture(), initialSkillSession.snapshot),
      chat: workspace.getActiveController().getState(),
    });
    runtimeRef.current = appRuntime;
    skillRefs.appRuntime = appRuntime;
    const sessionRuntime = new AppSessionRuntime(appRuntime, workspace, {
      onAgentModeChanged: async (mode) => {
        await permissionManager.setModeCap({
          agentMode: mode,
          reviewActive: appRuntime!.getSnapshot().run.reviewActive,
        });
        appRuntime!.dispatch({ type: 'permission.changed', permissions: permissionManager.snapshot() });
      },
      getSkillRuntimeSnapshot: (controller) => {
        const runtime = skillRuntimeByController.get(controller);
        return runtime === undefined
          ? undefined
          : toSkillRuntimeSnapshot(publishedCatalog(), skillCommands.capture(), runtime.snapshot);
      },
      resolveQueuedSkill: async (payload, input) => {
        const catalog = publishedCatalog();
        const definition = catalog.effectiveByName.get(payload.name);
        if (definition === undefined) {
          return {
            status: 'rejected',
            code: catalog.quarantined.some((candidate) => candidate.name === payload.name)
              ? 'skill_quarantined'
              : 'skill_missing',
            message: `Queued Skill "${payload.name}" is unavailable.`,
          };
        }
        if (definition.source.sourceId !== payload.sourceId) {
          return {
            status: 'rejected',
            code: 'skill_source_mismatch',
            message: `Queued Skill "${payload.name}" changed source.`,
          };
        }
        return prepareSkillInvocation({
          operationId: input.queueItemId,
          sessionId: workspace.getActiveSnapshot().id,
          agentMode: input.agentMode,
          definition,
          rawArguments: payload.rawArguments,
          argv: payload.argv,
          uiText: renderQueuedSkillUiText(payload.name, payload.rawArguments),
        });
      },
    });
    startedSessionRuntime = sessionRuntime;
    const unsubscribePermissionRuntime = permissionPromptCoordinator.subscribe(() => {
      const run = appRuntime!.getSnapshot().run;
      if (run.phase === 'idle') return;
      const awaitingPermission = permissionPromptCoordinator.getSnapshot() !== undefined;
      const controllerRun = workspace.getActiveController().getActiveRun();
      appRuntime!.dispatch({
        type: 'run.changed',
        run: {
          ...run,
          phase: awaitingPermission
            ? 'awaiting_permission'
            : (controllerRun?.phase ?? (run.reviewActive ? 'streaming' : 'idle')),
        },
      });
    });
    const memoryManager = new MemoryManager({
      cwd: projectRoot,
      homeDir: runtimeHomeDir,
      autoNotesEnabled: resolvedConfig.config.autoNotesEnabled,
    });
    const statusService = new StatusService({
      getAppSnapshot: appRuntime.getSnapshot,
      cwd: runtimeCwd,
      provider: {
        protocol: resolvedConfig.config.protocol,
        model: resolvedConfig.config.model,
        thinkingEnabled: resolvedConfig.config.thinking.enabled,
      },
      getContextStatus: () => workspace.getActiveController().getContextStatus(),
      getMemoryStatus: async () => (await memoryManager.list()).status,
      probeGit: async () => {
        const git = await getGitContext(projectRoot);
        if (git === undefined) throw new Error('Git unavailable');
        return { branch: git.branch, dirty: git.dirty ?? false };
      },
      probeMcp: async () => summarizeMcp(mcp.initResults),
      config: { source: resolvedConfig.source, path: resolvedConfig.path },
    });

    let latestSessions: readonly WorkspaceSessionSummary[] = await workspace.listSessions();
    let latestMemory: MemoryIndexSnapshot = await memoryManager.list();
    latestRules = await permissionManager.getRuleViews();
    const contextBuilder = new CommandContextBuilder({
      getAppSnapshot: appRuntime.getSnapshot,
      getSessionSnapshot: () => workspace.getActiveSnapshot(),
      getQueueSnapshot: () => workspace.getActiveQueue().snapshot(),
      getPermissionSnapshot: () => permissionManager.snapshot(),
      getPermissionRules: async () => latestRules,
      getMemorySnapshot: async () => latestMemory,
      getSessionSnapshots: async () => latestSessions,
      getSkillSessionSnapshot: () => requireSkillSession(workspace.getActiveSnapshot().id).snapshot,
      getStatusSnapshot: async (operation) =>
        operation?.kind === 'status.open' ? statusService.getDetailedStatus() : undefined,
    });

    const reviewRunner = createReviewRunner({
      provider,
      model: resolvedConfig.config.model,
      toolRegistry: mcp.toolRegistry,
      createToolContext: (signal) => ({
        cwd: runtimeCwd,
        timeoutMs: resolvedConfig.config.request.timeoutMs,
        secrets: [resolvedConfig.config.apiKey],
        maxOutputBytes: 64 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      }),
      validateTarget: (target) => validateFrozenReviewTarget(target, { cwd: projectRoot }),
      persistResult: (result) => workspace.getActiveController().persistReviewResult(result.target.diffHash, result),
    });

    const commandExecutorRef: { current?: AppCommandExecutor } = {};
    const interactions = new InteractionCoordinator({
      getState: () => ({
        sessionId: workspace.getActiveSnapshot().id,
        activeRunExists: appRuntime!.getSnapshot().run.phase !== 'idle' || appRuntime!.getSnapshot().queue.draining,
        agentMode: appRuntime!.getSnapshot().mode,
        reviewActive: appRuntime!.getSnapshot().run.reviewActive,
      }),
      execute: (request, response) => {
        if (commandExecutorRef.current === undefined) throw new Error('Command executor is not initialized.');
        return commandExecutorRef.current.executeInteraction(request, response);
      },
      validateTarget: (request) => validateInteractionTarget(request, workspace, permissionManager, memoryManager),
      onClosed: (request) => {
        commandExecutorRef.current?.interactionClosed(request);
        appRuntime!.dispatch({ type: 'interaction.closed', id: request.id });
      },
    });
    const skillCommandRuntime: SkillCommandRuntimePort = {
      getCatalogSnapshot: publishedCatalog,
      prepareInvocation: prepareSkillInvocation,
      deactivate: async (input): Promise<RouteAcceptance> => {
        try {
          const runtime = requireSkillSession(input.sessionId);
          const results =
            'all' in input
              ? await runtime.deactivateAll({ operationId: input.operationId })
              : [await runtime.deactivate({ name: input.name, operationId: input.operationId })];
          publishSkillState();
          const failed = results.find((result) => result.status === 'not_committed' || result.status === 'uncertain');
          return failed === undefined
            ? { accepted: true }
            : { accepted: false, reason: 'Skill deactivation was not durably committed.' };
        } catch (error) {
          return { accepted: false, reason: errorMessage(error) };
        }
      },
      reload: async () => {
        await skillWatcher!.reload();
        catalogSnapshot = skillCatalog.snapshot;
        watcherState = skillWatcher!.state;
        publishSkillState();
        return publishedCatalog();
      },
    };
    const commandExecutor = new AppCommandExecutor({
      runtime: appRuntime,
      sessions: sessionRuntime,
      workspace,
      interactions,
      permissions: permissionManager,
      memory: memoryManager,
      freezeReviewTarget: (input, signal) =>
        (dependencies.freezeReviewTarget ?? freezeReviewTarget)(input, {
          cwd: projectRoot,
          ...(signal !== undefined ? { signal } : {}),
        }),
      reviewRunner,
      skills: skillCommandRuntime,
      refreshCompletionSources: async (source) => {
        if (source === 'sessions') latestSessions = await workspace.listSessions();
        if (source === 'memory') latestMemory = await memoryManager.list();
        if (source === 'permissions') latestRules = await permissionManager.getRuleViews();
        if (source === 'sessions' || source === 'skills') skillRefs.inputRouter?.resetCompletion();
      },
    });
    commandExecutorRef.current = commandExecutor;
    const dispatcher = new CommandDispatcher({ contextBuilder, executor: commandExecutor });
    const completion = new CommandCompletionService(commandRegistry, {
      sessions: () => latestSessions,
      memory: () => latestMemory,
      permissionRules: () => latestRules,
      skills: () => skillCommands.catalog,
      activeSkills: () => activeSkillSession()?.snapshot.activeShared.map(({ name }) => name) ?? [],
      capture: () => {
        const capturedSkills = skillCommands.capture();
        return {
          generation: capturedSkills.generation,
          registry: new CompositeCommandRegistryView(coreCommandRegistry, capturedSkills),
          skills: capturedSkills.catalog,
          activeSkills: Object.freeze(activeSkillSession()?.snapshot.activeShared.map(({ name }) => name) ?? []),
        };
      },
    });
    const inputRouter = new InputRouter({
      parser: new CommandParser(commandRegistry),
      dispatcher,
      workspace: sessionRuntime,
      reviewSteer: (text) => commandExecutor.steerReview(text),
      getAppSnapshot: appRuntime.getSnapshot,
      complete: (text, direction) => completion.complete(text, direction),
      getCompletionCandidates: (text) => completion.candidates(text),
      resetCompletion: () => completion.reset(),
      toggleMode: async () => {
        const next = appRuntime!.getSnapshot().mode === 'plan' ? 'default' : 'plan';
        await sessionRuntime.setAgentMode(next);
        return { accepted: true };
      },
      onCommandResult: (result) => {
        if (result.kind === 'completed') {
          appRuntime!.dispatch({ type: 'command.error.cleared' });
        } else {
          appRuntime!.dispatch({
            type: 'command.error',
            error: { code: result.error.code, message: result.error.message, at: Date.now() },
          });
        }
      },
      onAccepted: () => appRuntime!.dispatch({ type: 'command.error.cleared' }),
      onError: (error) => {
        const code =
          typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'input_rejected';
        appRuntime!.dispatch({
          type: 'command.error',
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
            at: Date.now(),
          },
        });
      },
    });
    skillRefs.inputRouter = inputRouter;
    publishSkillState();

    let disposePromise: Promise<void> | undefined;
    const disposeApp = (): Promise<void> => {
      disposePromise ??= Promise.allSettled([
        Promise.resolve().then(() => commandExecutor.dispose()),
        Promise.resolve().then(() => unsubscribePermissionRuntime()),
        Promise.resolve().then(() => interactions.expire(() => true, 'expired')),
        Promise.resolve().then(() => skillWatcher!.dispose()),
        Promise.resolve().then(() => sessionRuntime.dispose()),
        Promise.resolve().then(() => mcp.dispose()),
      ]).then(() => undefined);
      return disposePromise;
    };

    const app = renderApp(
      <App
        runtime={appRuntime}
        inputRouter={inputRouter}
        statusService={statusService}
        resolvedConfig={resolvedConfig}
        cwd={runtimeCwd}
        permissionPromptCoordinator={permissionPromptCoordinator}
        interactionCoordinator={interactions}
        onDispose={disposeApp}
      />,
    );
    return withAsyncAppDisposal(app, disposeApp);
  } catch (error) {
    await Promise.allSettled([
      Promise.resolve().then(() => skillWatcher?.dispose()),
      Promise.resolve().then(() =>
        startedSessionRuntime !== undefined ? startedSessionRuntime.dispose() : startedWorkspace?.close(),
      ),
      Promise.resolve().then(() =>
        acquiredMcp !== undefined ? acquiredMcp.dispose() : permissionPromptCoordinator.dispose(),
      ),
    ]);
    throw error;
  }
}

function withWatcherState(snapshot: SkillCatalogSnapshot, watcher: SkillWatcherState): SkillCatalogSnapshot {
  const watchState = watcher.status === 'ready' || watcher.status === 'reloading'
    ? watcher.status
    : 'degraded';
  const blockedNames = new Set(watcher.blockedBundledSkillNames);
  const retainedDefinitions = [...snapshot.effectiveByName].filter(
    ([, definition]) =>
      definition.source.scope !== 'bundled' || (!watcher.blockAllBundledSkills && !blockedNames.has(definition.name)),
  );
  const filtered = retainedDefinitions.length !== snapshot.effectiveByName.size;
  const effectiveByName = filtered ? new ImmutableSkillDefinitionMap(retainedDefinitions) : snapshot.effectiveByName;
  const diagnostics =
    watcher.lastError === undefined
      ? snapshot.diagnostics
      : Object.freeze([
          ...snapshot.diagnostics,
          Object.freeze({
            code: 'watch_degraded',
            severity: 'warning' as const,
            message: watcher.lastError,
            recoverable: true,
          }),
          ...(watcher.blockAllBundledSkills || blockedNames.size > 0
            ? [
                Object.freeze({
                  code: 'bundled_skill_invalid',
                  severity: 'error' as const,
                  message: watcher.lastError,
                  recoverable: true,
                }),
              ]
            : []),
        ]);
  return Object.freeze({
    ...snapshot,
    effectiveByName,
    catalogPromptItems: filtered
      ? Object.freeze(snapshot.catalogPromptItems.filter((item) => effectiveByName.has(item.name)))
      : snapshot.catalogPromptItems,
    diagnostics,
    watchState,
  });
}

class ImmutableSkillDefinitionMap implements ReadonlyMap<string, SkillDefinition> {
  readonly #map: Map<string, SkillDefinition>;

  constructor(entries: readonly (readonly [string, SkillDefinition])[]) {
    this.#map = new Map(entries);
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: string): SkillDefinition | undefined {
    return this.#map.get(key);
  }

  has(key: string): boolean {
    return this.#map.has(key);
  }

  entries(): MapIterator<[string, SkillDefinition]> {
    return this.#map.entries();
  }

  keys(): MapIterator<string> {
    return this.#map.keys();
  }

  values(): MapIterator<SkillDefinition> {
    return this.#map.values();
  }

  forEach(
    callbackfn: (value: SkillDefinition, key: string, map: ReadonlyMap<string, SkillDefinition>) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.#map) callbackfn.call(thisArg, value, key, this);
  }

  [Symbol.iterator](): MapIterator<[string, SkillDefinition]> {
    return this.entries();
  }

  get [Symbol.toStringTag](): string {
    return 'ImmutableSkillDefinitionMap';
  }
}

function withAsyncAppDisposal(instance: Instance, dispose: () => Promise<void>): Instance {
  return {
    rerender: (node) => instance.rerender(node),
    unmount: () => instance.unmount(),
    waitUntilExit: async () => {
      try {
        await instance.waitUntilExit();
      } finally {
        await dispose();
      }
    },
    cleanup: () => instance.cleanup(),
    clear: () => instance.clear(),
  };
}

function toSkillRuntimeSnapshot(
  catalog: SkillCatalogSnapshot,
  commands: SkillCommandSnapshot | undefined,
  session: SkillSessionSnapshot,
): SkillRuntimeSnapshot {
  const commandDiagnostics = commands?.catalog.diagnostics ?? [];
  const commandConflicts = commandDiagnostics.filter(({ code }) => code === 'short_command_conflict').length;
  const watchErrors = catalog.diagnostics.filter(({ code }) => code.startsWith('watch_')).length;
  return Object.freeze({
    catalogGeneration: catalog.generation,
    counts: Object.freeze({
      available: catalog.effectiveByName.size,
      active: session.activeShared.length,
      shadowed: catalog.shadowed.length,
      quarantined: catalog.quarantined.length,
      commandConflicts,
      watchErrors,
    }),
    activeNames: Object.freeze(session.activeShared.map(({ name }) => name)),
    watchState: catalog.watchState,
    ...(session.activeChild === undefined
      ? {}
      : { activeChild: Object.freeze({ name: session.activeChild.name, runId: session.activeChild.skillRunId }) }),
    ...(session.fault === undefined ? {} : { fault: session.fault }),
  });
}

function createSessionPermissionChecker(manager: PermissionManager): PermissionChecker {
  return {
    check: async (input) => (await manager.preflight(input)).decision,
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

function stableSkillId(kind: 'prepare' | 'run', sessionId: string, operationId: string, name: string): string {
  const digest = createHash('sha256')
    .update(sessionId)
    .update('\0')
    .update(operationId)
    .update('\0')
    .update(name)
    .digest('hex');
  return `skill_${kind}_${digest}`;
}

function renderQueuedSkillUiText(name: string, rawArguments: string): string {
  return rawArguments.length === 0 ? `/skill ${name}` : `/skill ${name} ${rawArguments}`;
}

async function createToolEnvironment(
  mcpServers: Awaited<ReturnType<typeof loadConfig>>['config']['mcpServers'],
  disposePermissionPrompts: () => void,
  initializeMcpManager: typeof initMcpManager = initMcpManager,
) {
  let toolRegistry = createDefaultToolRegistry();
  let initResults: McpManagerInitResult[] = [];
  if (mcpServers === undefined || Object.keys(mcpServers).length === 0) {
    let disposePromise: Promise<void> | undefined;
    return {
      toolRegistry,
      initResults,
      dispose: () => {
        disposePromise ??= Promise.resolve().then(() => disposePermissionPrompts());
        return disposePromise;
      },
    };
  }

  const initialized = await initializeMcpManager(mcpServers, createDefaultTransport);
  initResults = initialized.initResults;
  let disposePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    disposePromise ??= (async () => {
      process.off('SIGINT', cleanup);
      process.off('SIGTERM', cleanup);
      disposePermissionPrompts();
      await initialized.manager.closeAll();
    })();
    return disposePromise;
  };
  const cleanup = (): void => {
    void dispose();
  };
  try {
    const providerTools = createStaticRegistry([
      createReadFileTool(),
      createWriteFileTool(),
      createEditFileTool(),
      createRunCommandTool(),
      createGlobFilesTool(),
      createSearchCodeTool(),
      createMcpSearchTool(initialized.manager),
    ]);
    toolRegistry = createCompositeRegistry(
      providerTools,
      new Map(initialized.manager.getTools().map((tool) => [tool.name, tool])),
    );
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
    return { toolRegistry, initResults, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function summarizeMcp(results: readonly McpManagerInitResult[]): {
  configured: number;
  connected: number;
  failed: number;
} {
  return {
    configured: results.length,
    connected: results.filter((result) => result.status === 'connected').length,
    failed: results.filter((result) => result.status === 'failed').length,
  };
}

function toRuntimeQueue(workspace: SessionWorkspace<RuntimeSessionController>) {
  const queue = workspace.getActiveQueue().snapshot();
  return { count: queue.items.length, paused: queue.paused, draining: false, version: queue.version };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function validateInteractionTarget(
  request: InteractionRequest,
  workspace: SessionWorkspace<RuntimeSessionController>,
  permissions: PermissionManager,
  memory: MemoryManager,
): Promise<boolean> {
  if (request.kind === 'confirm-memory-delete') {
    try {
      const target = await memory.prepareDelete(request.scope, request.entry);
      return memoryDeleteFingerprint(target) === request.fingerprint;
    } catch {
      return false;
    }
  }
  if (request.kind === 'confirm-permission-remove' || request.kind === 'confirm-permission-mode') {
    return permissions.snapshot().generation === request.generation;
  }
  if (request.kind === 'confirm-queue-remove' || request.kind === 'confirm-queue-clear') {
    return workspace.getActiveQueue().snapshot().version === request.queueVersion;
  }
  return true;
}
