import { Writable } from 'node:stream';

import { Box, render, renderToString, Text, type Instance, useStdout } from 'ink';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { bootstrapApp } from '../../../src/app/bootstrapApp.js';
import { AppRuntime } from '../../../src/app/runtime/AppRuntime.js';
import type { InputRouteResult } from '../../../src/app/runtime/InputRouter.js';
import { parseCliArgs, runCli } from '../../../src/cli/main.js';
import type { AgentConfig, ResolvedConfig } from '../../../src/config/schema.js';
import { ChatSessionController } from '../../../src/session/ChatSessionController.js';
import type { ChatMessage, ChatSessionDraft } from '../../../src/session/types.js';
import { AgentCodeError } from '../../../src/shared/errors.js';
import { App, getTerminalLayoutRows } from '../../../src/tui/App.js';
import { removeLastGrapheme } from '../../../src/tui/components/InputPane.js';
import { TranscriptPane } from '../../../src/tui/components/TranscriptPane.js';
import {
  createPermissionPromptCoordinator,
  type PermissionPromptCoordinator,
} from '../../../src/tui/permissionPromptCoordinator.js';
import { FakeProvider } from '../../helpers/FakeProvider.js';
import { createTempWorkspace, writeAgentConfig } from '../../helpers/tempConfig.js';

vi.mock('is-in-ci', () => ({ default: false }));

describe('TUI App', () => {
  it('renders model, config source, cwd, status, and empty input prompt', () => {
    const controller = createController(new FakeProvider([]));

    const output = renderToString(createTestApp(controller, { cwd: '/workspace/demo' }));

    expect(output).toContain('AgentCode');
    expect(output).toMatch(/model:\s*test-model/);
    expect(output).toMatch(/provider:\s*openai/);
    expect(output).toMatch(/config:\s*project/);
    expect(output).toMatch(/cwd:\s*demo/);
    expect(output).toContain('ready');
    expect(output).toContain('Ready for a new AgentCode conversation');
    expect(output).toContain('Ask AgentCode about this project');
    expect(output).toContain('Enter send');
  });

  it('有活动权限请求时渲染 PermissionPrompt 替代输入框', () => {
    const coordinator = createPermissionPromptCoordinator();
    void coordinator.askPermission(
      {
        toolName: 'run_command',
        toolRisk: 'execute',
        parsedArguments: { command: 'npm install' },
        cwd: '/workspace',
      },
      '[execute] run_command: npm install',
    );
    const controller = createController(new FakeProvider([]));

    const output = renderToString(createTestApp(controller, { permissionPromptCoordinator: coordinator }));

    expect(output).toContain('权限请求');
    expect(output).toContain('[execute]');
    expect(output).toContain('Ask AgentCode about this project');
    expect(output).toContain('Type / for runtime controls');
    coordinator.dispose();
  });

  it('renders completed transcript from ChatSessionController state', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'Hello from model' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider);
    await drain(controller.submitUserText('Hello'));

    const output = renderToString(createTestApp(controller));

    expect(output).toContain('▌');
    expect(output).toContain('Hello');
    expect(output).toContain('AgentCode');
    expect(output).toContain('Hello from model');
    expect(output).not.toContain('You:');
    expect(output).not.toContain('AgentCode:');
  });

  it('keeps input available for Steer and Queue while a response is streaming', async () => {
    const provider = new FakeProvider([{ type: 'response.complete' }], { holdBeforeEvents: true });
    const controller = createController(provider);
    const turn = controller.submitUserText('Hello')[Symbol.asyncIterator]();
    await turn.next();

    try {
      const output = renderToString(createTestApp(controller));

      expect(output).toContain('generating');
      expect(output).toContain('Waiting for model response');
      expect(output).not.toContain('Thinking');
      expect(output).toContain('Steer this run or queue the next task');
      expect(output).toContain('Enter steer');
    } finally {
      provider.release();
      await turn.next();
      await turn.next();
    }
  });

  it('hides thinking text by default and shows it only when enabled', () => {
    const draft: ChatSessionDraft = {
      id: 'draft-1',
      visibleText: 'visible answer',
      thinkingText: 'hidden reasoning',
      activity: { type: 'thinking' },
    };
    const hiddenOutput = renderToString(<TranscriptPane messages={[]} draft={draft} showThinking={false} />);
    const visibleOutput = renderToString(<TranscriptPane messages={[]} draft={draft} showThinking={true} />);

    expect(hiddenOutput).toContain('visible answer');
    expect(hiddenOutput).not.toContain('hidden reasoning');
    expect(visibleOutput).toContain('hidden reasoning');
  });

  it('does not mention thinking status when thinking text is hidden', () => {
    const draft: ChatSessionDraft = {
      id: 'draft-1',
      visibleText: '',
      thinkingText: 'hidden reasoning',
      activity: { type: 'thinking' },
    };

    const hiddenOutput = renderToString(<TranscriptPane messages={[]} draft={draft} showThinking={false} />);

    expect(hiddenOutput).toContain('Waiting for model response');
    expect(hiddenOutput).not.toContain('Thinking');
    expect(hiddenOutput).not.toContain('hidden reasoning');
  });

  it('renders tool activity without raw tool result details', () => {
    const draft: ChatSessionDraft = {
      id: 'draft-tool',
      visibleText: '',
      thinkingText: '',
      activity: { type: 'tool', toolName: 'read_file' },
    };

    const output = renderToString(<TranscriptPane messages={[]} draft={draft} showThinking={false} />);

    expect(output).toContain('Using read_file');
    expect(output).not.toContain('Waiting for the first token');
    expect(output).not.toContain('argumentsText');
    expect(output).not.toContain('sk-test-tui-secret');
  });

  it('keeps transcript bounded to the latest messages', () => {
    const messages = createTranscriptMessages(10);

    const output = renderToString(<TranscriptPane messages={messages} showThinking={false} />);

    expect(output).toContain('2 earlier messages hidden');
    expect(output).not.toContain('message 0');
    expect(output).toContain('message 9');
  });

  it('reserves transcript space for the active streaming draft', () => {
    const messages = createTranscriptMessages(8);

    const output = renderToString(
      <TranscriptPane
        messages={messages}
        draft={{ id: 'draft-1', visibleText: 'latest draft token', thinkingText: '', activity: { type: 'thinking' } }}
        showThinking={false}
      />,
    );

    expect(output).toContain('3 earlier messages hidden');
    expect(output).not.toContain('message 0');
    expect(output).toContain('message 7');
    expect(output).toContain('latest draft token');
  });

  it('keeps the newest streaming draft text visible when truncating long output', () => {
    const output = renderToString(
      <TranscriptPane
        messages={[]}
        draft={{
          id: 'draft-1',
          visibleText: `${'older '.repeat(220)}latest-token`,
          thinkingText: '',
          activity: { type: 'thinking' },
        }}
        showThinking={false}
      />,
    );

    expect(output).toContain('latest-token');
  });

  it('keeps the newest transcript rows intact when terminal height is constrained', () => {
    const messages: ChatMessage[] = [
      {
        id: 'old-user',
        role: 'user',
        parts: [{ type: 'text', text: 'OLD-USER-FRAGMENT '.repeat(50) }],
        createdAt: 1,
      },
      {
        id: 'old-assistant',
        role: 'assistant',
        parts: [
          {
            type: 'text',
            text: Array.from({ length: 12 }, (_value, index) => `OLD-ASSISTANT-${index}`).join('\n'),
          },
        ],
        createdAt: 2,
      },
      {
        id: 'latest-user',
        role: 'user',
        parts: [{ type: 'text', text: 'LATEST-USER-MARKER' }],
        createdAt: 3,
      },
    ];

    const output = renderToString(
      <Box flexDirection="column" height={12} width={40} overflowY="hidden">
        <TranscriptPane
          messages={messages}
          draft={{
            id: 'draft-1',
            visibleText: [
              ...Array.from({ length: 12 }, (_value, index) => `CURRENT-DRAFT-LINE-${index}`),
              'LATEST-DRAFT-MARKER',
            ].join('\n'),
            thinkingText: '',
            activity: { type: 'thinking' },
          }}
          showThinking={false}
        />
      </Box>,
      { columns: 40 },
    );

    const latestUserLine = output.split('\n').find((line) => line.includes('LATEST-USER-MARKER'));
    const latestDraftLine = output.split('\n').find((line) => line.includes('LATEST-DRAFT-MARKER'));
    expect(latestUserLine).toBeDefined();
    expect(latestUserLine).not.toContain('OLD-');
    expect(latestDraftLine).toBeDefined();
    expect(latestDraftLine).not.toContain('OLD-');
    expect(output.split('\n')).toHaveLength(12);
  });

  it('keeps the latest user visible beside a long completed assistant message', () => {
    const messages: ChatMessage[] = [
      {
        id: 'old-user',
        role: 'user',
        parts: [{ type: 'text', text: 'OLD-USER-MARKER' }],
        createdAt: 1,
      },
      {
        id: 'old-assistant',
        role: 'assistant',
        parts: [{ type: 'text', text: 'OLD-ANSWER-MARKER\n'.repeat(8) }],
        createdAt: 2,
      },
      {
        id: 'latest-user',
        role: 'user',
        parts: [{ type: 'text', text: 'LATEST-USER-MARKER' }],
        createdAt: 3,
      },
      {
        id: 'latest-assistant',
        role: 'assistant',
        parts: [
          {
            type: 'text',
            text: [
              ...Array.from({ length: 12 }, (_value, index) => `CURRENT-ANSWER-LINE-${index}`),
              'LATEST-ANSWER-MARKER',
            ].join('\n'),
          },
        ],
        createdAt: 4,
      },
    ];

    const output = renderToString(
      <Box flexDirection="column" height={12} width={40} overflowY="hidden">
        <TranscriptPane messages={messages} showThinking={false} />
      </Box>,
      { columns: 40 },
    );

    expect(output).toContain('LATEST-USER-MARKER');
    expect(output).toContain('LATEST-ANSWER-MARKER');
    expect(output).not.toContain('OLD-');
    expect(output.split('\n')).toHaveLength(12);
  });

  it('does not enter Ink fullscreen clearing when a fake TTY rerenders a long transcript', async () => {
    const initialMessages: ChatMessage[] = [
      {
        id: 'first-user',
        role: 'user',
        parts: [{ type: 'text', text: 'FIRST-QUESTION-MARKER' }],
        createdAt: 1,
      },
      {
        id: 'first-assistant',
        role: 'assistant',
        parts: [
          {
            type: 'text',
            text: Array.from({ length: 40 }, (_value, index) => `FIRST-ANSWER-LINE-${index}`).join('\n'),
          },
        ],
        createdAt: 2,
      },
    ];
    const updatedMessages: ChatMessage[] = [
      ...initialMessages,
      {
        id: 'latest-user',
        role: 'user',
        parts: [{ type: 'text', text: 'LATEST-USER-MARKER' }],
        createdAt: 3,
      },
    ];
    const draft: ChatSessionDraft = {
      id: 'latest-draft',
      visibleText: 'LATEST-DRAFT-MARKER',
      thinkingText: '',
      activity: { type: 'thinking' },
    };
    const fakeTty = createFakeTty(100, 30);
    const instance = render(<FakeTtyTranscriptApp messages={initialMessages} />, {
      stdout: fakeTty.stdout,
      patchConsole: false,
      exitOnCtrlC: false,
      maxFps: 1000,
    });

    try {
      await waitForInkRender();
      const writesBeforeRerender = fakeTty.writes.length;
      expect(writesBeforeRerender).toBeGreaterThan(0);
      instance.rerender(<FakeTtyTranscriptApp messages={updatedMessages} draft={draft} />);
      await waitForInkRender();

      const rerenderOutput = fakeTty.writes.slice(writesBeforeRerender).join('');
      expect(rerenderOutput).not.toContain('\u001B[2J\u001B[3J\u001B[H');
      expect(rerenderOutput).toContain('LATEST-USER-MARKER');
      expect(rerenderOutput).toContain('LATEST-DRAFT-MARKER');
      expect(rerenderOutput).toContain('COMPOSER-MARKER');
      expect(Math.max(...fakeTty.writes.map(countRenderedLines))).toBeLessThanOrEqual(30);
    } finally {
      instance.unmount();
      instance.cleanup();
    }
  });

  it('removes the last grapheme instead of the last UTF-16 code unit', () => {
    expect(removeLastGrapheme('hello😀')).toBe('hello');
    expect(removeLastGrapheme('hello👨‍👩‍👧‍👦')).toBe('hello');
  });

  it('renders public errors from controller state', async () => {
    const provider = new FakeProvider([
      {
        type: 'response.error',
        error: {
          code: 'provider_error',
          message: 'Provider failed safely',
          retryable: false,
        },
      },
    ]);
    const controller = createController(provider);
    await drain(controller.submitUserText('Hello'));

    const output = renderToString(createTestApp(controller));

    expect(output).toContain('Error (provider_error): Provider failed safely');
    expect(output).toContain('Fix the issue, then send another message');
  });
});

describe('bootstrapApp', () => {
  it.each(['openai', 'anthropic'] as const)(
    'loads %s config and renders the app',
    async (protocol) => {
      const workspace = await createTempWorkspace();
      await writeAgentConfig(
        workspace.project,
        `
protocol: ${protocol}
model: ${protocol === 'openai' ? 'gpt-4.1' : 'claude-opus-4-8'}
base_url: ${protocol === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com'}
api_key: sk-test-bootstrap-secret
`,
      );
      let renderedNode: React.ReactNode | undefined;

      const app = await bootstrapApp({
        cwd: workspace.project,
        homeDir: workspace.home,
        renderApp: (node) => {
          renderedNode = node;
          return createFakeInkInstance();
        },
      });

      expect(app).toBeDefined();
      expect(React.isValidElement(renderedNode)).toBe(true);
      if (React.isValidElement<{ resolvedConfig: ResolvedConfig }>(renderedNode)) {
        expect(renderedNode.props.resolvedConfig.config.protocol).toBe(protocol);
        expect(renderedNode.props.resolvedConfig.source).toBe('project');
      }
      app.unmount();
      await app.waitUntilExit();
    },
    15_000,
  );
});

describe('runCli', () => {
  it('只把精确的 --resume 参数解析为恢复模式', () => {
    expect(parseCliArgs(['--resume'])).toEqual({ resumeMode: true });
    expect(parseCliArgs(['--resume=true'])).toEqual({ resumeMode: true });
    expect(parseCliArgs(['--resume=1'])).toEqual({ resumeMode: true });
    expect(parseCliArgs(['--resume=false', 'resume'])).toEqual({ resumeMode: false });
    expect(parseCliArgs(['--resume=0'])).toEqual({ resumeMode: false });
    expect(parseCliArgs(['--no-resume'])).toEqual({ resumeMode: false });
    expect(parseCliArgs(['resume'])).toEqual({ resumeMode: false });
  });

  it('returns a safe non-zero exit code when bootstrap fails', async () => {
    const stderrChunks: string[] = [];
    const exitCode = await runCli({
      bootstrap: async () => {
        throw new AgentCodeError({
          code: 'config_error',
          message: 'bad api_key=sk-test-cli-secret',
          retryable: false,
        });
      },
      stderr: createCapturingStderr(stderrChunks),
    });

    const stderr = stderrChunks.join('');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('AgentCode failed to start (config_error)');
    expect(stderr).not.toContain('sk-test-cli-secret');
    expect(stderr).toContain('<redacted>');
  });

  it('redacts JSON-shaped secrets from unexpected startup errors', async () => {
    const stderrChunks: string[] = [];
    const exitCode = await runCli({
      bootstrap: async () => {
        throw new Error('{"api_key":"redact-me","authorization":"Digest foo, response=secret-digest-value"}');
      },
      stderr: createCapturingStderr(stderrChunks),
    });

    const stderr = stderrChunks.join('');
    expect(exitCode).toBe(1);
    expect(stderr).not.toContain('redact-me');
    expect(stderr).not.toContain('secret-digest-value');
    expect(stderr).toContain('<redacted>');
  });
});

function createCapturingStderr(chunks: string[]): Pick<NodeJS.WriteStream, 'write'> {
  return {
    write(chunk: string | Uint8Array): boolean {
      chunks.push(String(chunk));
      return true;
    },
  };
}

function createFakeInkInstance(): Instance {
  return {
    rerender: () => undefined,
    unmount: () => undefined,
    waitUntilExit: async () => undefined,
    cleanup: () => undefined,
    clear: () => undefined,
  };
}

function createController(provider: FakeProvider, configOverrides: Partial<AgentConfig> = {}): ChatSessionController {
  let idCounter = 0;
  return new ChatSessionController({
    provider,
    config: createConfig(configOverrides),
    createId: (prefix) => `${prefix}-${++idCounter}`,
    now: () => 1234,
  });
}

function FakeTtyTranscriptApp({
  messages,
  draft,
}: {
  messages: ChatMessage[];
  draft?: ChatSessionDraft;
}): React.ReactElement {
  const { stdout } = useStdout();
  const terminalRows = stdout?.rows !== undefined && stdout.rows > 0 ? stdout.rows : undefined;
  return (
    <Box flexDirection="column" height={getTerminalLayoutRows(terminalRows)} overflowY="hidden">
      <TranscriptPane messages={messages} draft={draft} showThinking={false} />
      <Text>COMPOSER-MARKER</Text>
    </Box>
  );
}

function createFakeTty(columns: number, rows: number): { stdout: NodeJS.WriteStream; writes: string[] } {
  const writes: string[] = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(String(chunk));
      callback();
    },
  }) as Writable & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = rows;
  stdout.isTTY = true;
  return { stdout: stdout as unknown as NodeJS.WriteStream, writes };
}

function countRenderedLines(output: string): number {
  return output.length === 0 ? 0 : output.split('\n').length;
}

async function waitForInkRender(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function createTestApp(
  controller: ChatSessionController,
  options: {
    cwd?: string;
    resolvedConfig?: ResolvedConfig;
    permissionPromptCoordinator?: PermissionPromptCoordinator;
  } = {},
): React.ReactElement {
  const resolvedConfig = options.resolvedConfig ?? createResolvedConfig();
  const runtime = new AppRuntime({ mode: controller.getState().mode, chat: controller.getState() });
  runtime.dispatch({ type: 'chat.changed', state: controller.getState() });
  const inputRouter = {
    route: async (): Promise<InputRouteResult> => ({ kind: 'empty', accepted: false, clearInput: false }),
  };
  const statusService = {
    getStatusBar: () => {
      const snapshot = runtime.getSnapshot();
      const context = controller.getContextStatus();
      return {
        mode: snapshot.displayMode,
        runStatus: snapshot.run.phase,
        model: resolvedConfig.config.model,
        estimatedTokens: context.estimatedTokens,
        queueCount: snapshot.queue.count,
        queuePaused: snapshot.queue.paused,
        activeSkillCount: snapshot.skills.counts.active,
        activeSkillNames: snapshot.skills.activeNames,
        contextPercent:
          context.contextWindow <= 0 ? 0 : Math.round((context.estimatedTokens / context.contextWindow) * 100),
      };
    },
  };
  return (
    <App
      runtime={runtime}
      inputRouter={inputRouter}
      statusService={statusService}
      resolvedConfig={resolvedConfig}
      {...(options.cwd !== undefined ? { cwd: options.cwd } : {})}
      {...(options.permissionPromptCoordinator !== undefined
        ? { permissionPromptCoordinator: options.permissionPromptCoordinator }
        : {})}
    />
  );
}

function createTranscriptMessages(length: number): ChatMessage[] {
  return Array.from({ length }, (_value, index) => ({
    id: `message-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{ type: 'text', text: `message ${index}` }],
    createdAt: index,
  }));
}

function createResolvedConfig(configOverrides: Partial<AgentConfig> = {}): ResolvedConfig {
  return {
    source: 'project',
    path: '/project/.agentcode/config.yaml',
    config: createConfig(configOverrides),
  };
}

function createConfig(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    protocol: 'openai',
    model: 'test-model',
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test-tui-secret',
    thinking: {
      enabled: false,
    },
    request: {
      timeoutMs: 1000,
      headers: {},
    },
    ui: {
      showThinking: false,
    },
    permissionMode: 'normal',
    autoNotesEnabled: true,
    ...overrides,
  };
}

async function drain(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    // Drain all state updates.
  }
}
