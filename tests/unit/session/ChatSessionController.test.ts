import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createControlToolPort } from '../../../src/agent/ControlToolPort.internal.js';
import type { SkillRunEvent } from '../../../src/agent/types.js';
import { PermissionManager } from '../../../src/app/permissions/PermissionManager.js';
import type {
  SkillRunControllerPort,
  SkillRunControllerRequest,
  SkillRunControllerResult,
} from '../../../src/app/skills/SkillRunController.js';
import {
  type SkillSessionRuntimePort,
  SkillSessionTransitionError,
} from '../../../src/app/skills/SkillSessionRuntime.js';
import type { SkillDefinition, SkillInvocation } from '../../../src/app/skills/types.js';
import type { AgentConfig } from '../../../src/config/schema.js';
import type { ChatModelProvider, ProviderEvent, ProviderRequest } from '../../../src/providers/types.js';
import {
  ChatSessionController,
  type ChatSessionControllerOptions,
} from '../../../src/session/ChatSessionController.js';
import {
  ArchiveIoUncertainError,
  SessionArchive,
  type SessionArchivePort,
  type SkillTurnEnvelopeInput,
} from '../../../src/session/SessionArchive.js';
import { loadSession } from '../../../src/session/SessionRestore.js';
import type { ChatSessionState } from '../../../src/session/types.js';
import type { ToolDefinition, ToolExecutionContext, ToolRegistry } from '../../../src/tools/types.js';
import { FakeProvider } from '../../helpers/FakeProvider.js';

describe('ChatSessionController', () => {
  it('在输入进入 transcript 前准备 Skill run，并用 pinned runtime environment 发起 Provider 请求', async () => {
    const beginTopLevelRun = vi.fn(async () => ({}));
    const endTopLevelRun = vi.fn();
    const resolveEnvironment = vi.fn(({ runId, iteration, model }) => ({
      runSnapshotId: runId,
      iteration,
      model,
      system: 'dynamic skill system',
      ordinaryToolRegistry: createEmptyTestRegistry(),
      providerDeclarations: [],
      skillExecutionModes: new Map(),
    }));
    const skillSessionRuntime = {
      snapshot: { sessionId: 'session-1', activeShared: [], lastUsedOrder: 0, generation: 0 },
      assertExecutionReady: vi.fn(),
      beginTopLevelRun,
      endTopLevelRun,
      resolveEnvironment,
    };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'done' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(
      provider,
      {},
      {
        skillSessionRuntime: skillSessionRuntime as unknown as SkillSessionRuntimePort,
      },
    );

    const states = await collectStates(controller.submitUserText('use skills'));

    expect(beginTopLevelRun).toHaveBeenCalledOnce();
    expect(beginTopLevelRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        mode: 'default',
        modelContextTokens: expect.any(Number),
      }),
    );
    expect(resolveEnvironment).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1', iteration: 1 }));
    expect(provider.requests[0]?.system).toBe('dynamic skill system');
    expect(states.at(-1)?.status).toBe('idle');
    expect(endTopLevelRun).toHaveBeenCalledWith('run-1');
  });

  it('Skill catalog reconcile 未提交时保留用户输入且不启动 Provider', async () => {
    const provider = new FakeProvider([{ type: 'response.complete' }]);
    const skillSessionRuntime = {
      snapshot: { sessionId: 'session-1', activeShared: [], lastUsedOrder: 0, generation: 0 },
      assertExecutionReady: vi.fn(),
      beginTopLevelRun: vi.fn(async () => {
        throw new SkillSessionTransitionError('Skill catalog reconciliation was not committed.');
      }),
      endTopLevelRun: vi.fn(),
      resolveEnvironment: vi.fn(),
    };
    const controller = createController(
      provider,
      {},
      {
        skillSessionRuntime: skillSessionRuntime as unknown as SkillSessionRuntimePort,
      },
    );

    const states = await collectStates(controller.submitUserText('do not consume'));

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'skill_persistence_not_committed', retryable: true },
    });
    expect(provider.requests).toEqual([]);
  });

  it('submits user text, streams assistant draft, and commits assistant only on completion', async () => {
    const provider = new FakeProvider([
      { type: 'response.start' },
      { type: 'content.delta', delta: 'Hel' },
      { type: 'content.delta', delta: 'lo' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider);

    const states = await collectStates(controller.submitUserText('Hi'));

    // 第一个状态: streaming 开始
    expect(states[0]).toMatchObject({
      status: 'streaming',
      messages: [{ role: 'user' }],
      draft: { visibleText: '', thinkingText: '' },
    });

    // 中间有 iteration.start 触发的重置，然后有 text deltas
    const draftTexts = states.map((s) => s.draft?.visibleText).filter((t) => t !== undefined && t !== '');
    expect(draftTexts).toContain('Hel');
    expect(draftTexts).toContain('Hello');

    const finalState = states.at(-1);
    expect(finalState).toMatchObject({
      status: 'idle',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Hello' }],
          meta: {
            model: 'test-model',
            provider: 'openai',
          },
        },
      ],
    });
    expect(finalState?.draft).toBeUndefined();
    expect(provider.requests[0]).toMatchObject({
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  it('sends only completed visible transcript on later turns', async () => {
    const provider = new FakeProvider([
      [
        { type: 'content.delta', delta: 'First answer' },
        { type: 'response.complete', finishReason: 'end_turn' },
      ],
      [
        { type: 'content.delta', delta: 'Second answer' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider);

    await collectStates(controller.submitUserText('First question'));
    await collectStates(controller.submitUserText('Second question'));

    expect(provider.requests[1]?.messages).toEqual([
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' },
    ]);
  });

  it('keeps thinking deltas in draft only and never commits them to transcript', async () => {
    const provider = new FakeProvider(
      [
        { type: 'thinking.delta', delta: 'hidden ' },
        { type: 'thinking.delta', delta: 'reasoning' },
        { type: 'content.delta', delta: 'visible answer' },
        { type: 'response.complete', finishReason: 'end_turn' },
      ],
      { protocol: 'anthropic', supportsExtendedThinking: true },
    );
    const controller = createController(provider, {
      protocol: 'anthropic',
      thinking: {
        enabled: true,
        budgetTokens: 1024,
      },
    });

    const states = await collectStates(controller.submitUserText('Think'));

    // thinking deltas 出现在 draft 中
    const thinkingStates = states.filter((s) => s.draft?.thinkingText && s.draft.thinkingText.length > 0);
    expect(thinkingStates.some((s) => s.draft?.thinkingText === 'hidden ')).toBe(true);
    expect(thinkingStates.some((s) => s.draft?.thinkingText === 'hidden reasoning')).toBe(true);

    // 最终 commit 的消息不含 thinking
    expect(states.at(-1)?.messages.at(-1)?.parts).toEqual([{ type: 'text', text: 'visible answer' }]);
    expect(JSON.stringify(states.at(-1)?.messages)).not.toContain('hidden reasoning');
  });

  it('agentMode=plan 从 plan 状态启动并仅向 provider 暴露 read 工具', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'Plan answer' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(
      provider,
      {},
      {
        agentMode: 'plan',
        toolRegistry: createTestToolRegistry(),
      },
    );

    expect(controller.getState().mode).toBe('plan');
    await collectStates(controller.submitUserText('Inspect the project'));

    expect(provider.requests[0]?.tools).toEqual([
      { name: 'test_tool', description: expect.any(String), inputSchema: expect.any(Object) },
    ]);
  });

  it('Agent mode 在 plan/default 间切换，普通提交不再解析 /do', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'Done' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { agentMode: 'plan' });

    expect(controller.toggleMode().state.mode).toBe('default');
    expect(controller.toggleMode().state.mode).toBe('plan');
    expect(controller.setAgentMode('default').state.mode).toBe('default');

    const states = await collectStates(controller.submitUserText('/do implement it'));
    expect(states[0]?.mode).toBe('default');
    expect(provider.requests[0]?.messages.at(-1)).toMatchObject({ role: 'user', content: '/do implement it' });
  });

  it('omits tool choice when tool execution is not enabled', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'Plain answer' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider);

    await collectStates(controller.submitUserText('Plain question'));

    // 无 toolRegistry 时 tools 为空数组（来自 empty registry）
    expect(provider.requests[0]?.tools).toEqual([]);
  });

  it('executes one tool call and sends the result to a second provider request', async () => {
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: {
            id: 'call-read-file',
            name: 'test_tool',
            argumentsText: '{"value":"hello"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'Tool result received' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { toolRegistry: createTestToolRegistry() });

    const states = await collectStates(controller.submitUserText('Use a tool'));
    const finalState = states.at(-1);

    // 验证有 tool activity 状态
    expect(
      states.some((state) => state.draft?.activity.type === 'tool' && state.draft.activity.toolName === 'test_tool'),
    ).toBe(true);

    expect(finalState?.status).toBe('idle');
    expect(finalState?.messages[0]).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'Use a tool' }] });
    // assistant message 包含 tool_use part + text part
    const assistantParts = finalState?.messages[1]?.parts ?? [];
    expect(assistantParts.some((p) => p.type === 'tool_use' && p.toolName === 'test_tool')).toBe(true);
    expect(assistantParts.at(-1)).toMatchObject({ type: 'text', text: 'Tool result received' });

    // Agent Loop 发起了两次 provider 请求
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]).toMatchObject({
      tools: [{ name: 'test_tool' }],
      toolChoice: 'auto',
    });
    // 第二次请求包含工具调用和结果
    expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
      {
        role: 'assistant',
        toolCalls: [
          {
            id: 'call-read-file',
            name: 'test_tool',
            argumentsText: '{"value":"hello"}',
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call-read-file',
        toolName: 'test_tool',
        isError: false,
      },
    ]);
    // 验证 secret 被 redacted
    expect(JSON.stringify(provider.requests[1])).not.toContain('sk-test-session-secret');
  });

  it('preserves assistant text emitted before a tool call in the provider continuation', async () => {
    const provider = new FakeProvider([
      [
        { type: 'content.delta', delta: 'I will inspect the file first.' },
        {
          type: 'tool.call',
          call: {
            id: 'call-with-prefix',
            name: 'test_tool',
            argumentsText: '{"value":"hello"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'Done' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { toolRegistry: createTestToolRegistry() });

    await collectStates(controller.submitUserText('Use a tool after text'));

    expect(provider.requests[1]?.messages.at(-2)).toMatchObject({
      role: 'assistant',
      content: 'I will inspect the file first.',
      toolCalls: [{ id: 'call-with-prefix' }],
    });
  });

  it('uses a generic activity label for unknown provider tool names', async () => {
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: {
            id: 'call-unknown',
            name: 'unknown {"argumentsText":"sk-test-session-secret"}',
            argumentsText: '{}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'Handled unknown tool' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { toolRegistry: createTestToolRegistry() });

    const states = await collectStates(controller.submitUserText('Use an unknown tool'));

    expect(
      states.some((state) => state.draft?.activity.type === 'tool' && state.draft.activity.toolName === 'tool'),
    ).toBe(true);
    expect(JSON.stringify(states)).not.toContain('sk-test-session-secret');
  });

  it('clears pre-tool thinking before streaming the final answer', async () => {
    const provider = new FakeProvider([
      [
        { type: 'thinking.delta', delta: 'first pass thought' },
        {
          type: 'tool.call',
          call: {
            id: 'call-thinking-tool',
            name: 'test_tool',
            argumentsText: '{"value":"hello"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'thinking.delta', delta: 'second pass thought' },
        { type: 'content.delta', delta: 'Final' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(
      provider,
      {
        protocol: 'anthropic',
        thinking: { enabled: true, budgetTokens: 1024 },
      },
      { toolRegistry: createTestToolRegistry() },
    );

    const states = await collectStates(controller.submitUserText('Think and use a tool'));

    // 在第二轮迭代开始时 thinkingText 被重置
    const finalStreamingState = states.find((state) => state.draft?.visibleText === 'Final');
    expect(finalStreamingState?.draft?.thinkingText).toBe('second pass thought');
    expect(finalStreamingState?.draft?.thinkingText).not.toContain('first pass thought');
  });

  it('feeds failed tool execution results back to the provider', async () => {
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: {
            id: 'call-failing-tool',
            name: 'test_tool',
            argumentsText: '{"value":"fail"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'I saw the tool failure' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { toolRegistry: createTestToolRegistry() });

    await collectStates(controller.submitUserText('Use a failing tool'));

    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
      role: 'tool',
      isError: true,
      content: expect.stringContaining('tool failed'),
    });
    const lastMsg = controller.getState().messages.at(-1);
    const textPart = lastMsg?.parts.find((p) => p.type === 'text');
    expect(textPart?.type === 'text' ? textPart.text : undefined).toBe('I saw the tool failure');
  });

  it('handles multi-step tool calls autonomously (Agent Loop)', async () => {
    const registry = createTestToolRegistry();
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: { id: 'call-first', name: 'test_tool', argumentsText: '{"value":"hello"}' },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        {
          type: 'tool.call',
          call: { id: 'call-second', name: 'test_tool', argumentsText: '{"value":"world"}' },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'Both tools executed' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { toolRegistry: registry });

    const states = await collectStates(controller.submitUserText('Use two tools'));

    const finalState = states.at(-1);
    expect(finalState?.status).toBe('idle');
    expect(finalState?.messages[0]).toMatchObject({ role: 'user' });
    // assistant message 包含 2 个 tool_use parts + text part
    const assistantParts = finalState?.messages[1]?.parts ?? [];
    expect(assistantParts.filter((p) => p.type === 'tool_use')).toHaveLength(2);
    expect(assistantParts.at(-1)).toMatchObject({ type: 'text', text: 'Both tools executed' });
    expect(registry.executions).toEqual(['hello', 'world']);
    expect(provider.requests).toHaveLength(3);
  });

  it('discards assistant draft on provider error and keeps the user message', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'partial' },
      {
        type: 'response.error',
        error: {
          code: 'provider_error',
          message: 'provider failed',
          retryable: false,
        },
      },
    ]);
    const controller = createController(provider);

    const states = await collectStates(controller.submitUserText('Question'));
    const finalState = states.at(-1);

    expect(finalState).toMatchObject({
      status: 'error',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Question' }] }],
      lastError: {
        code: 'provider_error',
        retryable: false,
      },
    });
    expect(finalState?.draft).toBeUndefined();
    expect(JSON.stringify(finalState?.messages)).not.toContain('partial');
  });

  it('includes failed user turns in later provider context without committing partial assistant text', async () => {
    const provider = new SequenceProvider([
      [
        { type: 'content.delta', delta: 'partial' },
        {
          type: 'response.error',
          error: {
            code: 'provider_error',
            message: 'failed',
            retryable: false,
          },
        },
      ],
      [
        { type: 'content.delta', delta: 'second answer' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider);

    await collectStates(controller.submitUserText('Failed question'));
    await collectStates(controller.submitUserText('Fresh question'));

    expect(provider.requests[1]?.messages).toEqual([
      { role: 'user', content: 'Failed question' },
      { role: 'user', content: 'Fresh question' },
    ]);
    expect(
      controller.getState().messages.map((message) => {
        const textPart = message.parts.find((p) => p.type === 'text');
        return textPart?.type === 'text' ? textPart.text : undefined;
      }),
    ).toEqual(['Failed question', 'Fresh question', 'second answer']);
  });

  it('prevents concurrent submissions while streaming', async () => {
    const provider = new FakeProvider([[{ type: 'response.complete' }]], { holdBeforeEvents: true });
    const controller = createController(provider);
    const firstTurn = controller.submitUserText('First')[Symbol.asyncIterator]();

    const firstState = await firstTurn.next();
    expect(firstState.value?.state.status).toBe('streaming');

    const concurrentStates = await collectStates(controller.submitUserText('Second'));
    expect(concurrentStates).toHaveLength(1);
    expect(concurrentStates[0]).toMatchObject({
      status: 'streaming',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'First' }] }],
      lastError: {
        code: 'provider_error',
        retryable: false,
      },
    });
    expect(provider.requests).toHaveLength(0);

    provider.release();
    // Drain remaining events
    let done = false;
    while (!done) {
      const result = await firstTurn.next();
      done = result.done ?? false;
    }
  });

  it('turns provider exceptions into public errors without committing the draft', async () => {
    const provider = new ThrowingProvider();
    const controller = createController(provider);

    const states = await collectStates(controller.submitUserText('Question'));
    const finalState = states.at(-1);

    expect(finalState).toMatchObject({
      status: 'error',
      messages: [{ role: 'user' }],
      lastError: {
        code: 'unknown_error',
        retryable: false,
      },
    });
    expect(finalState?.draft).toBeUndefined();
  });
});

class SequenceProvider implements ChatModelProvider {
  readonly protocol = 'openai';
  readonly supportsExtendedThinking = false;
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(private readonly eventSequences: ProviderEvent[][]) {}

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const events = this.eventSequences[this.index] ?? [];
    this.index += 1;

    for (const event of events) {
      yield event;
    }
  }
}

class ThrowingProvider extends FakeProvider {
  constructor() {
    super([]);
  }

  override async *stream(): AsyncIterable<ProviderEvent> {
    throw new Error('boom');
  }
}

interface TestToolRegistry extends ToolRegistry {
  executions: string[];
}

function createTestToolRegistry(): TestToolRegistry {
  const executions: string[] = [];
  const tool: ToolDefinition<{ value: string }> = {
    name: 'test_tool',
    description: 'Test tool for session controller tests.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        value: {
          type: 'string',
          description: 'Value to echo.',
        },
      },
      required: ['value'],
      additionalProperties: false,
    },
    validate(input: unknown) {
      if (typeof input === 'object' && input !== null && 'value' in input && typeof input.value === 'string') {
        return { ok: true, value: { value: input.value } };
      }

      return {
        ok: false,
        error: {
          code: 'invalid_arguments',
          message: 'value is required',
          retryable: true,
        },
      };
    },
    async execute(input: { value: string }, context: ToolExecutionContext) {
      executions.push(input.value);

      if (input.value === 'fail') {
        return {
          ok: false,
          toolName: 'test_tool',
          error: {
            code: 'tool_internal_error',
            message: 'tool failed',
            retryable: false,
          },
          meta: {
            durationMs: 0,
            timedOut: false,
          },
        };
      }

      return {
        ok: true,
        toolName: 'test_tool',
        data: {
          value: input.value,
          secret: context.secrets[0],
        },
        meta: {
          durationMs: 0,
          timedOut: false,
        },
      };
    },
  };

  return {
    executions,
    list: () => [tool],
    get: (name: string) => (name === tool.name ? tool : undefined),
    getProviderDeclarations: () => [
      {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
    ],
    filterByRisk: (allowedRisks) => {
      const allowed = new Set(allowedRisks);
      if (allowed.has(tool.risk)) {
        return {
          executions,
          list: () => [tool],
          get: (name: string) => (name === tool.name ? tool : undefined),
          getProviderDeclarations: () => [
            { name: tool.name, description: tool.description, inputSchema: tool.inputSchema },
          ],
          filterByRisk: () => createTestToolRegistry(),
        } as TestToolRegistry;
      }
      return {
        executions: [],
        list: () => [],
        get: () => undefined,
        getProviderDeclarations: () => [],
        filterByRisk: () =>
          ({
            executions: [],
            list: () => [],
            get: () => undefined,
            getProviderDeclarations: () => [],
            filterByRisk: () => ({}) as any,
          }) as any,
      } as any;
    },
  };
}

function createRegistryForTool(tool: ToolDefinition): ToolRegistry {
  return {
    list: () => [tool],
    get: (name) => (name === tool.name ? tool : undefined),
    getProviderDeclarations: () => [{ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }],
    filterByRisk: (allowedRisks) =>
      allowedRisks.includes(tool.risk) ? createRegistryForTool(tool) : createEmptyTestRegistry(),
  };
}

function createEmptyTestRegistry(): ToolRegistry {
  return {
    list: () => [],
    get: () => undefined,
    getProviderDeclarations: () => [],
    filterByRisk: () => createEmptyTestRegistry(),
  };
}

function createController(
  provider: ChatModelProvider,
  configOverrides: Partial<AgentConfig> = {},
  controllerOptions: Partial<Omit<ChatSessionControllerOptions, 'provider' | 'config' | 'createId' | 'now'>> = {},
): ChatSessionController {
  let idCounter = 0;
  return new ChatSessionController({
    provider,
    config: createConfig(configOverrides),
    createId: (prefix) => `${prefix}-${++idCounter}`,
    now: () => 1234,
    cwd: process.cwd(),
    buildSystemPrompt: () => ({ system: '', reminder: '', estimatedSystemTokens: 0 }),
    permissionMode: 'yolo',
    ...controllerOptions,
  });
}

function createConfig(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    protocol: 'openai',
    model: 'test-model',
    baseUrl: 'https://example.com/v1',
    apiKey: 'sk-test-session-secret',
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

async function collectStates(events: AsyncIterable<{ state: ChatSessionState }>): Promise<ChatSessionState[]> {
  const states: ChatSessionState[] = [];

  for await (const event of events) {
    states.push(event.state);
  }

  return states;
}

// ─────────────────────────────────────────────
// T5：ContextManager 集成先行测试
// ─────────────────────────────────────────────

describe('ChatSessionController - ContextManager 集成', () => {
  it('token.usage 事件触发 contextManager.onTokenUsage(totalPromptTokens)', async () => {
    const onTokenUsageCalls: number[] = [];
    const mockContextManager = createContextManagerMock({
      onTokenUsage: (totalPromptTokens) => {
        onTokenUsageCalls.push(totalPromptTokens);
      },
    });

    const provider = new FakeProvider([
      { type: 'response.start' },
      { type: 'response.usage', usage: { inputTokens: 1234, outputTokens: 0 } },
      { type: 'content.delta', delta: 'Hi' },
      { type: 'response.complete' },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    await collectStates(controller.submitUserText('test'));
    expect(onTokenUsageCalls).toContain(1234);
  });

  it('completeTurn 将完整工具 turn 的同一批 Provider 消息交给 ContextManager', async () => {
    const appendedCalls: unknown[][] = [];
    const mockContextManager = createContextManagerMock({
      onMessagesAppended: (messages) => {
        appendedCalls.push(messages as unknown[]);
      },
    });
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: {
            id: 'call-complete-turn',
            name: 'test_tool',
            argumentsText: '{"value":"complete"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'Reply' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(
      provider,
      {},
      {
        contextManager: mockContextManager,
        toolRegistry: createTestToolRegistry(),
      },
    );

    await collectStates(controller.submitUserText('Hello'));

    expect(appendedCalls).toHaveLength(1);
    expect(appendedCalls[0]).toMatchObject([
      { role: 'user', content: 'Hello' },
      {
        role: 'assistant',
        toolCalls: [{ id: 'call-complete-turn', name: 'test_tool' }],
      },
      {
        role: 'tool',
        toolCallId: 'call-complete-turn',
        toolName: 'test_tool',
      },
      { role: 'assistant', content: 'Reply' },
    ]);
    expectProviderContextUsesSameMessages(controller, appendedCalls[0] ?? []);
  });

  it('failTurn 将实际追加的 user Provider 消息交给 ContextManager', async () => {
    const appendedCalls: unknown[][] = [];
    const mockContextManager = createContextManagerMock({
      onMessagesAppended: (messages) => {
        appendedCalls.push(messages as unknown[]);
      },
    });

    const provider = new FakeProvider([
      { type: 'response.error', error: { code: 'provider_error', message: 'fail', retryable: false } },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    await collectStates(controller.submitUserText('Hello'));

    expect(appendedCalls).toEqual([[{ role: 'user', content: 'Hello' }]]);
    expectProviderContextUsesSameMessages(controller, appendedCalls[0] ?? []);
  });

  it('正常 turn 每轮按 offload -> compact(auto) -> AgentLoop 执行，并传入此前用户原文', async () => {
    const callOrder: string[] = [];
    const compactCalls: CompactionRequestForTest[] = [];
    const mockContextManager = createContextManagerMock({
      offloadToolResults: async () => {
        callOrder.push('offload');
      },
      compact: async (_messages, request) => {
        callOrder.push('compact');
        compactCalls.push(request);
        return { outcome: 'skipped', reason: 'below_threshold', attempts: 0 };
      },
    });

    const provider = new FakeProvider([
      [{ type: 'content.delta', delta: 'First reply' }, { type: 'response.complete' }],
      [{ type: 'content.delta', delta: 'Second reply' }, { type: 'response.complete' }],
      [{ type: 'content.delta', delta: 'Third reply' }, { type: 'response.complete' }],
    ]);
    const originalStream = provider.stream.bind(provider);
    (provider as any).stream = async function* (req: any) {
      callOrder.push('agentloop');
      yield* originalStream(req);
    };

    const controller = createController(provider, {}, { contextManager: mockContextManager });
    await collectStates(controller.submitUserText('First question'));
    await collectStates(controller.submitUserText('Second question'));
    await collectStates(controller.submitUserText('Third question'));

    expect(callOrder).toEqual([
      'offload',
      'compact',
      'agentloop',
      'offload',
      'compact',
      'agentloop',
      'offload',
      'compact',
      'agentloop',
    ]);
    expect(compactCalls).toEqual([
      { trigger: 'auto', originalUserMessages: ['First question'] },
      { trigger: 'auto', originalUserMessages: ['First question', 'Second question'] },
      { trigger: 'auto', originalUserMessages: ['First question', 'Second question', 'Third question'] },
    ]);
  });

  it('/compact 在任意水位都按 offload -> compact(manual) 执行且不进入 transcript', async () => {
    const callOrder: string[] = [];
    const compactCalls: CompactionRequestForTest[] = [];
    const mockContextManager = createContextManagerMock({
      offloadToolResults: async () => {
        callOrder.push('offload');
      },
      compact: async (_messages, request) => {
        callOrder.push('compact');
        compactCalls.push(request);
        return { outcome: 'compacted', level: 'normal', attempts: 1 };
      },
    });

    const provider = new FakeProvider([]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    const states = await collectStates(controller.compactContext());

    expect(callOrder).toEqual(['offload', 'compact']);
    expect(compactCalls).toEqual([{ trigger: 'manual', originalUserMessages: [] }]);
    expect(states.at(-1)).toMatchObject({ messages: [], notice: '上下文已压缩' });
    expect(provider.requests).toHaveLength(0);
  });

  it('keeps shared Skill UI text separate from Provider and archive binding content', async () => {
    const sessionArchive = {
      append: vi.fn(async () => undefined),
      appendActivity: vi.fn(async () => ({ status: 'committed' as const })),
    };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'done' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { sessionArchive });

    const states = await collectStates(
      controller.submitUserText('bound shared invocation', {
        uiText: '/commit message',
        provenance: 'skill-invocation',
      }),
    );

    expect(states[0]).toMatchObject({
      messages: [{ role: 'user', parts: [{ type: 'text', text: '/commit message' }] }],
    });
    expect(provider.requests[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: 'bound shared invocation',
      provenance: 'skill-invocation',
      uiText: '/commit message',
    });
    expect(sessionArchive.append).toHaveBeenCalledWith([
      {
        role: 'user',
        content: 'bound shared invocation',
        provenance: 'skill-invocation',
        uiText: '/commit message',
      },
      { role: 'assistant', content: 'done' },
    ]);
  });

  it.each([
    ['skill.run.completed', 'skill.run.completed'],
    ['skill.run.failed', 'skill.run.failed'],
    ['skill.run.stopped', 'skill.run.stopped'],
  ] as const)(
    'publishes committed model child lifecycle activity for %s in the current process',
    async (terminalType, expectedEvent) => {
      const sourceId = 'project-agentcode:test:test';
      const packageHash = 'a'.repeat(64);
      const startedActivity = {
        type: 'skill.run.started' as const,
        recordId: `model-child-started-${terminalType}`,
        name: 'test',
        sourceId,
        packageHash,
        skillRunId: 'model-child-1',
        childArchiveRef: 'archive/model-child-1.jsonl',
        createdAt: 10,
      };
      const terminalActivity =
        terminalType === 'skill.run.completed'
          ? {
              type: terminalType,
              recordId: `model-child-terminal-${terminalType}`,
              name: 'test',
              sourceId,
              packageHash,
              skillRunId: 'model-child-1',
              childArchiveRef: 'archive/model-child-1.jsonl',
              summary: 'child summary',
              fallback: false,
              createdAt: 11,
            }
          : {
              type: terminalType,
              recordId: `model-child-terminal-${terminalType}`,
              name: 'test',
              sourceId,
              packageHash,
              skillRunId: 'model-child-1',
              childArchiveRef: 'archive/model-child-1.jsonl',
              reason: terminalType === 'skill.run.failed' ? 'child failed' : 'child stopped',
              createdAt: 11,
            };
      const controlToolPort = createControlToolPort({
        activateSkill: async function* (call) {
          yield {
            type: 'skill.run.started' as const,
            skillRunId: 'model-child-1',
            name: 'test',
            packageHash,
            activity: startedActivity,
          };
          if (terminalType === 'skill.run.completed') {
            yield {
              type: terminalType,
              skillRunId: 'model-child-1',
              name: 'test',
              summary: 'child summary',
              fallback: false,
              activity: terminalActivity,
            };
          } else if (terminalType === 'skill.run.failed') {
            yield {
              type: terminalType,
              skillRunId: 'model-child-1',
              name: 'test',
              code: 'provider_error',
              message: 'child failed',
              activity: terminalActivity,
            };
          } else {
            yield {
              type: terminalType,
              skillRunId: 'model-child-1',
              name: 'test',
              reason: 'child stopped',
              activity: terminalActivity,
            };
          }
          return {
            ok: true as const,
            toolName: call.name,
            data: { name: 'test' },
            meta: { durationMs: 0, timedOut: false },
          };
        },
        readSkillResource: async function* (call) {
          return {
            ok: true as const,
            toolName: call.name,
            data: call.input,
            meta: { durationMs: 0, timedOut: false },
          };
        },
      });
      const skillSessionRuntime = {
        snapshot: { sessionId: 'session-1', activeShared: [], lastUsedOrder: 0, generation: 0 },
        assertExecutionReady: vi.fn(),
        beginTopLevelRun: vi.fn(async () => ({})),
        endTopLevelRun: vi.fn(),
        beginExplicitChild: vi.fn(),
        endExplicitChild: vi.fn(),
        resolveEnvironment: vi.fn(({ runId, iteration, model }) => ({
          runSnapshotId: runId,
          iteration,
          model,
          ordinaryToolRegistry: createEmptyTestRegistry(),
          controlToolPort,
          providerDeclarations: controlToolPort.getProviderDeclarations(),
          skillExecutionModes: new Map([['test', 'isolated' as const]]),
        })),
      };
      const provider = new FakeProvider([
        [
          {
            type: 'tool.call',
            call: { id: 'activate-child', name: 'activate_skill', argumentsText: '{"name":"test"}' },
          },
          { type: 'response.complete', finishReason: 'tool_calls' },
        ],
        [
          { type: 'content.delta', delta: 'parent done' },
          { type: 'response.complete', finishReason: 'stop' },
        ],
      ]);
      const controller = createController(
        provider,
        {},
        {
          skillSessionRuntime: skillSessionRuntime as unknown as SkillSessionRuntimePort,
        },
      );

      const states = await collectStates(controller.submitUserText('run child'));

      expect(
        states.at(-1)?.activities?.map((activity) => (activity.type === 'skill' ? activity.event : activity.type)),
      ).toEqual(['skill.run.started', expectedEvent]);
    },
  );

  it('archive_io_uncertain 在任何自动压缩或 Provider 前拒绝新 turn，并保留输入给调用方重试', async () => {
    const offloadToolResults = vi.fn(async () => undefined);
    const compact = vi.fn(async () => ({
      outcome: 'skipped' as const,
      reason: 'below_threshold' as const,
      attempts: 0,
    }));
    const contextManager = createContextManagerMock({ offloadToolResults, compact });
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'must not run' },
      { type: 'response.complete' },
    ]);
    const sessionArchive = {
      append: vi.fn(async () => undefined),
      assertReady: vi.fn(() => {
        throw new ArchiveIoUncertainError();
      }),
    };
    const controller = createController(provider, {}, { contextManager, sessionArchive });

    const states = await collectStates(controller.submitUserText('preserve this input'));

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'archive_io_uncertain', retryable: false },
    });
    expect(provider.requests).toEqual([]);
    expect(offloadToolResults).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(sessionArchive.append).not.toHaveBeenCalled();
  });

  it('archive_io_uncertain 在手动压缩依赖启动前失败并返回 typed error', async () => {
    const offloadToolResults = vi.fn(async () => undefined);
    const compact = vi.fn(async () => ({ outcome: 'compacted' as const, level: 'normal' as const, attempts: 1 }));
    const contextManager = createContextManagerMock({ offloadToolResults, compact });
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        contextManager,
        sessionArchive: {
          append: vi.fn(async () => undefined),
          assertReady: () => {
            throw new ArchiveIoUncertainError();
          },
        },
      },
    );

    const states = await collectStates(controller.compactContext());

    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'archive_io_uncertain', retryable: false },
    });
    expect(offloadToolResults).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
  });

  it('手动压缩进入 busy 后 archive 变为 uncertain 时停止后续依赖并发布 typed error', async () => {
    let blocked = false;
    const compact = vi.fn(async () => ({ outcome: 'compacted' as const, level: 'normal' as const, attempts: 1 }));
    const contextManager = createContextManagerMock({
      offloadToolResults: async (_messages, _signal, assertCanExecute) => {
        blocked = true;
        assertCanExecute?.();
      },
      compact,
    });
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        contextManager,
        sessionArchive: {
          append: vi.fn(async () => undefined),
          assertReady: () => {
            if (blocked) throw new ArchiveIoUncertainError();
          },
        },
      },
    );

    const states = await collectStates(controller.compactContext());

    expect(states.map((state) => state.status)).toEqual(['streaming', 'error']);
    expect(states.at(-1)).toMatchObject({ lastError: { code: 'archive_io_uncertain' } });
    expect(compact).not.toHaveBeenCalled();
  });

  it('自动压缩等待期间 archive 变为 uncertain 时不启动 Provider，并保留已接受的用户消息', async () => {
    let blocked = false;
    const compact = vi.fn(async () => ({
      outcome: 'skipped' as const,
      reason: 'below_threshold' as const,
      attempts: 0,
    }));
    const contextManager = createContextManagerMock({
      offloadToolResults: async (_messages, _signal, assertCanExecute) => {
        blocked = true;
        assertCanExecute?.();
      },
      compact,
    });
    const provider = new FakeProvider([{ type: 'response.complete' }]);
    const controller = createController(
      provider,
      {},
      {
        contextManager,
        sessionArchive: {
          append: vi.fn(async () => undefined),
          assertReady: () => {
            if (blocked) throw new ArchiveIoUncertainError();
          },
        },
      },
    );

    const states = await collectStates(controller.submitUserText('已接受但不能丢失'));

    expect(states.at(-1)).toMatchObject({
      status: 'error',
      messages: [{ role: 'user', parts: [{ type: 'text', text: '已接受但不能丢失' }] }],
      lastError: { code: 'archive_io_uncertain' },
    });
    expect(provider.requests).toEqual([]);
    expect(compact).not.toHaveBeenCalled();
  });

  it.each(['offload', 'compact'] as const)(
    '/compact 捕获 %s 异常、恢复非忙碌状态并返回失败 notice',
    async (failingDependency) => {
      let appendedCallCount = 0;
      const mockContextManager = createContextManagerMock({
        onMessagesAppended: () => {
          appendedCallCount++;
        },
        offloadToolResults: async () => {
          if (failingDependency === 'offload') {
            throw new Error('offload failed');
          }
        },
        compact: async () => {
          if (failingDependency === 'compact') {
            throw new Error('compact failed');
          }
          return { outcome: 'compacted', level: 'normal', attempts: 1 };
        },
      });
      const provider = new FakeProvider([]);
      const controller = createController(provider, {}, { contextManager: mockContextManager });

      const states = await collectStates(controller.compactContext());

      expect(states.at(-1)).toMatchObject({
        status: 'idle',
        messages: [],
        notice: '上下文压缩失败，请稍后重试',
      });
      expect(states.at(-1)?.draft).toBeUndefined();
      expect(provider.requests).toHaveLength(0);
      expect(appendedCallCount).toBe(0);
    },
  );

  it('/compact 压缩期间进入忙碌状态并拒绝并发普通提交', async () => {
    const compactStarted = createDeferred<void>();
    const compactResult = createDeferred<unknown>();
    let appendedCallCount = 0;
    const mockContextManager = createContextManagerMock({
      onMessagesAppended: () => {
        appendedCallCount++;
      },
      compact: async () => {
        compactStarted.resolve();
        return compactResult.promise;
      },
    });
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'must not run' },
      { type: 'response.complete' },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    const manualIterator = controller.compactContext()[Symbol.asyncIterator]();
    const firstEventPromise = manualIterator.next();
    const firstOutcome = await Promise.race([
      firstEventPromise.then((event) => ({ kind: 'event' as const, event })),
      compactStarted.promise.then(() => ({ kind: 'compact_started' as const })),
    ]);

    if (firstOutcome.kind === 'compact_started') {
      compactResult.resolve({ outcome: 'compacted', level: 'normal', attempts: 1 });
      await firstEventPromise;
      throw new Error('/compact must publish a busy state before awaiting ContextManager');
    }

    expect(firstOutcome.event.value?.state).toMatchObject({
      status: 'streaming',
      messages: [],
    });
    expect(firstOutcome.event.value?.state.draft).toBeUndefined();

    const finalEventPromise = manualIterator.next();
    await compactStarted.promise;
    const blockedStates = await collectStates(controller.submitUserText('concurrent message'));

    expect(blockedStates).toHaveLength(1);
    expect(blockedStates[0]).toMatchObject({
      status: 'streaming',
      messages: [],
      lastError: {
        code: 'provider_error',
        retryable: false,
      },
    });
    expect(provider.requests).toHaveLength(0);
    expect(appendedCallCount).toBe(0);

    compactResult.resolve({ outcome: 'compacted', level: 'normal', attempts: 1 });
    const finalEvent = await finalEventPromise;

    expect(finalEvent.value?.state).toMatchObject({
      status: 'idle',
      messages: [],
      notice: '上下文已压缩',
    });
    expect(finalEvent.value?.state.lastError).toBeUndefined();
    expect(controller.getState().lastError).toBeUndefined();
    expect(provider.requests).toHaveLength(0);
    expect(appendedCallCount).toBe(0);
    expect((await manualIterator.next()).done).toBe(true);
  });

  it.each([
    { label: 'success', rejects: false, notice: '上下文已压缩' },
    { label: 'dependency reject', rejects: true, notice: '上下文压缩失败，请稍后重试' },
  ] as const)('/compact $label 后恢复进入命令前的 error 状态与原始 lastError', async ({ rejects, notice }) => {
    const compactStarted = createDeferred<void>();
    const compactResult = createDeferred<unknown>();
    let appendedCallCount = 0;
    const mockContextManager = createContextManagerMock({
      onMessagesAppended: () => {
        appendedCallCount++;
      },
      compact: async (_messages, request) => {
        if (request.trigger === 'auto') {
          return { outcome: 'skipped', reason: 'below_threshold', attempts: 0 };
        }
        compactStarted.resolve();
        return compactResult.promise;
      },
    });
    const provider = new FakeProvider([
      {
        type: 'response.error',
        error: {
          code: 'provider_error',
          message: 'original turn failed',
          retryable: false,
        },
      },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    await collectStates(controller.submitUserText('failed turn'));
    const previousState = controller.getState();

    expect(previousState).toMatchObject({
      status: 'error',
      lastError: {
        code: 'provider_error',
        message: 'original turn failed',
        retryable: false,
      },
    });
    expect(appendedCallCount).toBe(1);

    const manualIterator = controller.compactContext()[Symbol.asyncIterator]();
    const busyEvent = await manualIterator.next();
    expect(busyEvent.value?.state).toMatchObject({
      status: 'streaming',
      lastError: previousState.lastError,
    });

    const finalEventPromise = manualIterator.next();
    await compactStarted.promise;
    await collectStates(controller.submitUserText('blocked while compacting'));
    if (rejects) {
      compactResult.reject(new Error('manual compact failed'));
    } else {
      compactResult.resolve({ outcome: 'compacted', level: 'normal', attempts: 1 });
    }
    const finalEvent = await finalEventPromise;

    expect(finalEvent.value?.state.status).toBe('error');
    expect(finalEvent.value?.state.lastError).toEqual(previousState.lastError);
    expect(finalEvent.value?.state.notice).toBe(notice);
    expect(controller.getState().status).toBe('error');
    expect(controller.getState().lastError).toEqual(previousState.lastError);
    expect(provider.requests).toHaveLength(1);
    expect(appendedCallCount).toBe(1);
    expect((await manualIterator.next()).done).toBe(true);
  });

  it('/compact 首个 busy event 后提前 return 会恢复原 error 状态且不执行命令依赖', async () => {
    let offloadCallCount = 0;
    let compactCallCount = 0;
    let appendedCallCount = 0;
    const mockContextManager = createContextManagerMock({
      onMessagesAppended: () => {
        appendedCallCount++;
      },
      offloadToolResults: async () => {
        offloadCallCount++;
      },
      compact: async () => {
        compactCallCount++;
        return { outcome: 'skipped', reason: 'below_threshold', attempts: 0 };
      },
    });
    const provider = new FakeProvider([
      {
        type: 'response.error',
        error: {
          code: 'provider_error',
          message: 'keep this error',
          retryable: false,
        },
      },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    await collectStates(controller.submitUserText('failed turn'));
    const previousState = controller.getState();
    const previousOffloadCalls = offloadCallCount;
    const previousCompactCalls = compactCallCount;
    const previousAppendedCalls = appendedCallCount;

    const manualIterator = controller.compactContext()[Symbol.asyncIterator]();
    const busyEvent = await manualIterator.next();
    expect(busyEvent.value?.state.status).toBe('streaming');

    await manualIterator.return?.(undefined);

    expect(controller.getState().status).toBe('error');
    expect(controller.getState().lastError).toEqual(previousState.lastError);
    expect(controller.getState().messages).toEqual(previousState.messages);
    expect(offloadCallCount).toBe(previousOffloadCalls);
    expect(compactCallCount).toBe(previousCompactCalls);
    expect(appendedCallCount).toBe(previousAppendedCalls);
    expect(provider.requests).toHaveLength(1);
  });

  it.each([
    {
      label: 'compacted',
      result: { outcome: 'compacted', level: 'normal', attempts: 1 },
      notice: '上下文已压缩',
    },
    {
      label: 'emergency_fallback',
      result: { outcome: 'emergency_fallback', level: 'emergency', attempts: 5 },
      notice: '上下文已紧急压缩，摘要失败后已使用机械兜底',
    },
    {
      label: 'no_history',
      result: { outcome: 'skipped', reason: 'no_history', attempts: 0 },
      notice: '没有可压缩的历史',
    },
    {
      label: 'failed',
      result: { outcome: 'failed', level: 'normal', attempts: 1 },
      notice: '上下文压缩失败，请稍后重试',
    },
  ] as const)('/compact 将 $label 映射为精确中文 notice', async ({ result, notice }) => {
    const mockContextManager = createContextManagerMock({
      compact: async () => result,
    });

    const provider = new FakeProvider([]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    const states = await collectStates(controller.compactContext());

    expect(states.at(-1)?.notice).toBe(notice);
  });

  it.each(['/compact', '/compress'])(
    '%s 直接提交时作为普通 user 文本进入 Provider，不触发 manual compact',
    async (text) => {
      const compactCalls: CompactionRequestForTest[] = [];
      const mockContextManager = createContextManagerMock({
        compact: async (_messages, request) => {
          compactCalls.push(request);
          return { outcome: 'skipped', reason: 'below_threshold', attempts: 0 };
        },
      });

      const provider = new FakeProvider([
        { type: 'content.delta', delta: 'ordinary reply' },
        { type: 'response.complete' },
      ]);
      const controller = createController(provider, {}, { contextManager: mockContextManager });
      const states = await collectStates(controller.submitUserText(text));

      expect(compactCalls).toEqual([{ trigger: 'auto', originalUserMessages: [text] }]);
      expect(provider.requests[0]?.messages.at(-1)).toEqual({ role: 'user', content: text });
      expect(states.at(-1)?.messages[0]).toMatchObject({
        role: 'user',
        parts: [{ type: 'text', text }],
      });
    },
  );

  it('Steer 在工具完成后的下一模型边界注入，不新增 turn，并先写入会话 activity', async () => {
    const toolStarted = createDeferred<void>();
    const releaseTool = createDeferred<void>();
    const tool: ToolDefinition = {
      name: 'read_file',
      description: 'read',
      risk: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      validate: () => ({ ok: true, value: {} }),
      execute: async () => {
        toolStarted.resolve();
        await releaseTool.promise;
        return { ok: true, toolName: 'read_file', data: 'ok', meta: { durationMs: 1, timedOut: false } };
      },
    };
    const sessionArchive = {
      append: vi.fn(async () => undefined),
      appendActivity: vi.fn(async () => undefined),
    };
    const provider = new FakeProvider([
      [
        { type: 'tool.call', call: { id: 'call-1', name: 'read_file', argumentsText: '{}' } },
        { type: 'response.complete' },
      ],
      [{ type: 'content.delta', delta: 'final' }, { type: 'response.complete' }],
    ]);
    const controller = createController(
      provider,
      {},
      {
        toolRegistry: createRegistryForTool(tool),
        sessionArchive,
      },
    );
    const statesPromise = collectStates(controller.submitUserText('initial task'));
    await toolStarted.promise;
    const turnIndexBeforeSteer = (controller as unknown as { turnIndex: number }).turnIndex;

    await expect(controller.steer('focus on the test')).resolves.toEqual({ accepted: true });
    expect((controller as unknown as { turnIndex: number }).turnIndex).toBe(turnIndexBeforeSteer);
    expect(sessionArchive.appendActivity).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'steer', text: 'focus on the test' }),
    );

    releaseTool.resolve();
    const states = await statesPromise;
    expect(provider.requests[1]?.messages.at(-1)).toEqual({
      role: 'user',
      content: '<steer-guidance>\n1. focus on the test\n</steer-guidance>',
      provenance: 'steer',
    });
    expect(states.at(-1)?.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it.each(['not_committed', 'uncertain'] as const)(
    'Steer activity 返回 $status 时不发布 guidance 或内存 activity',
    async (status) => {
      const provider = new FakeProvider([{ type: 'content.delta', delta: 'final' }, { type: 'response.complete' }], {
        holdBeforeEvents: true,
      });
      const sessionArchive = {
        append: vi.fn(async () => undefined),
        appendActivity: vi.fn(async () => ({ status })),
        assertReady: vi.fn(() => undefined),
      };
      const controller = createController(provider, {}, { sessionArchive });
      const statesPromise = collectStates(controller.submitUserText('initial task'));
      await vi.waitFor(() => expect(provider.requests).toHaveLength(1));

      await expect(controller.steer('must remain unaccepted')).resolves.toEqual({
        accepted: false,
        reason: 'persistence_failed',
      });
      expect(controller.getState().activities ?? []).toEqual([]);

      provider.release();
      await statesPromise;
    },
  );

  it.each(['not_committed', 'uncertain'] as const)(
    'Review activity 返回 $status 时拒绝发布 Review 结果',
    async (status) => {
      const controller = createController(
        new FakeProvider([]),
        {},
        {
          sessionArchive: {
            append: vi.fn(async () => undefined),
            appendActivity: vi.fn(async () => ({ status })),
            assertReady: vi.fn(() => undefined),
          },
        },
      );

      await expect(controller.persistReviewResult('review-blocked', { summary: 'must not publish' })).rejects.toThrow(
        /not committed|uncertain/i,
      );
      expect(controller.getState().activities ?? []).toEqual([]);
    },
  );

  it('rejects a Steer whose activity write finishes after the final consume boundary', async () => {
    const streamStarted = createDeferred<void>();
    const releaseProvider = createDeferred<void>();
    const steerPersisted = createDeferred<void>();
    const archivePersisted = createDeferred<void>();
    const provider: ChatModelProvider = {
      protocol: 'openai',
      supportsExtendedThinking: false,
      async *stream() {
        streamStarted.resolve();
        await releaseProvider.promise;
        yield { type: 'content.delta', delta: 'final' };
        yield { type: 'response.complete' };
      },
    };
    const sessionArchive = {
      append: vi.fn(() => archivePersisted.promise),
      appendActivity: vi.fn((activity: { type: string }) =>
        activity.type === 'steer' ? steerPersisted.promise : Promise.resolve(),
      ),
    };
    const controller = createController(provider, {}, { sessionArchive });
    const statesPromise = collectStates(controller.submitUserText('initial task'));
    await streamStarted.promise;

    const steerPromise = controller.steer('late guidance');
    await vi.waitFor(() => expect(sessionArchive.appendActivity).toHaveBeenCalledOnce());
    releaseProvider.resolve();
    await vi.waitFor(() => expect(sessionArchive.append).toHaveBeenCalledOnce());
    expect(controller.getState().status).toBe('streaming');

    steerPersisted.resolve();
    await expect(steerPromise).resolves.toEqual({ accepted: false, reason: 'run_ended' });
    expect(controller.getState().activities ?? []).toEqual([]);

    archivePersisted.resolve();
    await statesPromise;
  });

  it('passes the active Stop signal into automatic compaction before any Provider request', async () => {
    const compactStarted = createDeferred<AbortSignal>();
    const contextManager = createContextManagerMock({
      compact: async (_messages, _request, signal) => {
        if (signal === undefined) throw new Error('missing signal');
        compactStarted.resolve(signal);
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    const provider = new FakeProvider([]);
    const controller = createController(provider, {}, { contextManager });
    const statesPromise = collectStates(controller.submitUserText('compact first'));
    const signal = await compactStarted.promise;

    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    const states = await statesPromise;

    expect(signal.aborted).toBe(true);
    expect(provider.requests).toEqual([]);
    expect(states.at(-1)?.status).toBe('stopped');
  });

  it('Stop 取消 active run、使审批过期并把 turn 归档为 stopped', async () => {
    const streamStarted = createDeferred<void>();
    const requests: ProviderRequest[] = [];
    const provider: ChatModelProvider = {
      protocol: 'openai',
      supportsExtendedThinking: false,
      async *stream(request) {
        requests.push(request);
        streamStarted.resolve();
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve();
          else request.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };
    const expireApprovals = vi.fn(async () => undefined);
    const sessionArchive = {
      append: vi.fn(async () => undefined),
      appendActivity: vi.fn(async () => undefined),
    };
    const controller = createController(provider, {}, { expireApprovals, sessionArchive });
    const statesPromise = collectStates(controller.submitUserText('long task'));
    await streamStarted.promise;
    const runId = controller.getActiveRun()?.id;
    expect(runId).toBeDefined();

    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    const states = await statesPromise;

    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(expireApprovals).toHaveBeenCalledWith(runId);
    expect(sessionArchive.appendActivity).toHaveBeenCalledWith(expect.objectContaining({ type: 'run.stopped', runId }));
    expect(states.at(-1)).toMatchObject({
      status: 'stopped',
      messages: [{ role: 'user' }, { role: 'assistant', meta: { finishReason: 'stopped' } }],
    });
    expect(controller.getActiveRun()).toBeUndefined();
  });

  it('已生成但尚未执行的工具调用使用最新 permission generation 重新 preflight', async () => {
    const manager = await PermissionManager.open({
      selectedMode: 'yolo',
      agentMode: 'default',
      storage: { read: async () => undefined, write: async () => undefined },
    });
    const execute = vi.fn(async () => ({
      ok: true as const,
      toolName: 'write_file',
      data: 'written',
      meta: { durationMs: 1, timedOut: false },
    }));
    const tool: ToolDefinition = {
      name: 'write_file',
      description: 'write',
      risk: 'write',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      validate: () => ({ ok: true, value: {} }),
      execute,
    };
    const provider = new FakeProvider([
      [
        { type: 'tool.call', call: { id: 'write-1', name: 'write_file', argumentsText: '{}' } },
        { type: 'response.complete' },
      ],
      [{ type: 'content.delta', delta: 'denied safely' }, { type: 'response.complete' }],
    ]);
    const controller = createController(
      provider,
      {},
      {
        toolRegistry: createRegistryForTool(tool),
        permissionManager: manager,
      },
    );
    const iterator = controller.submitUserText('write something')[Symbol.asyncIterator]();
    let event = await iterator.next();
    while (!event.done && event.value.state.draft?.activity.type !== 'tool') {
      event = await iterator.next();
    }
    expect(event.done).toBe(false);

    await manager.setSelectedMode('strict');
    while (!(await iterator.next()).done) {
      // Drain the remaining controller events.
    }

    expect(manager.snapshot().generation).toBe(1);
    expect(execute).not.toHaveBeenCalled();
    expect(provider.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: 'tool', isError: true }));
  });

  it('loop.failed 的上下文过长 notice 建议使用 /compact', async () => {
    const mockContextManager = createContextManagerMock();

    const provider = new FakeProvider([
      {
        type: 'response.error',
        error: { code: 'provider_error', message: 'context length exceeded', retryable: false },
      },
    ]);
    const controller = createController(provider, {}, { contextManager: mockContextManager });
    const states = await collectStates(controller.submitUserText('test'));
    expect(states.at(-1)?.notice).toBe('上下文过长，请使用 /compact 压缩后继续');
  });
});

describe('ChatSessionController - task09 会话持久化集成', () => {
  it('恢复历史进入首轮 Provider 请求、TUI 和 ContextManager 原文账本', async () => {
    const appendedCalls: unknown[][] = [];
    const compactRequests: CompactionRequestForTest[] = [];
    const contextManager = createContextManagerMock({
      onMessagesAppended: (messages) => appendedCalls.push([...messages]),
      compact: async (_messages, request) => {
        compactRequests.push(request);
        return { outcome: 'skipped', reason: 'below_threshold', attempts: 0 };
      },
    });
    const provider = new FakeProvider([
      { type: 'content.delta', delta: '新回复' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const initialProviderContext = [
      { role: 'user' as const, content: '历史问题' },
      { role: 'assistant' as const, content: '历史回答' },
    ];
    const initialMessages = [
      { id: 'old-user', role: 'user' as const, parts: [{ type: 'text' as const, text: '历史问题' }], createdAt: 1 },
      {
        id: 'old-assistant',
        role: 'assistant' as const,
        parts: [{ type: 'text' as const, text: '历史回答' }],
        createdAt: 2,
      },
    ];
    const controller = createController(provider, {}, { contextManager, initialProviderContext, initialMessages });

    expect(controller.getState().messages).toEqual(initialMessages);
    expect(appendedCalls[0]).toEqual(initialProviderContext);

    await collectStates(controller.submitUserText('继续'));

    expect(provider.requests[0]?.messages.slice(0, 3)).toEqual([
      ...initialProviderContext,
      { role: 'user', content: '继续' },
    ]);
    expect(compactRequests[0]?.originalUserMessages).toEqual(['历史问题', '继续']);
  });

  it('归档完成前不发布最终 idle，归档收到本轮完整 Provider 批次', async () => {
    const archiveGate = createDeferred<void>();
    const sessionArchive = { append: vi.fn(() => archiveGate.promise) };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: '完成' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { sessionArchive });
    let settled = false;
    const statesPromise = collectStates(controller.submitUserText('开始')).then((states) => {
      settled = true;
      return states;
    });

    await vi.waitFor(() => expect(sessionArchive.append).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    expect(sessionArchive.append).toHaveBeenCalledWith([
      { role: 'user', content: '开始' },
      { role: 'assistant', content: '完成' },
    ]);

    archiveGate.resolve();
    const states = await statesPromise;
    expect(states.at(-1)?.status).toBe('idle');
  });

  it('最终普通归档在 precheck 后失败时不发布 assistant 成功或 idle', async () => {
    const sessionArchive = {
      append: vi.fn(async () => {
        throw new ArchiveIoUncertainError();
      }),
      assertReady: vi.fn(() => undefined),
    };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: '不能伪装成已提交' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { sessionArchive });

    const states = await collectStates(controller.submitUserText('开始'));

    expect(states.at(-1)).toMatchObject({
      status: 'error',
      messages: [{ role: 'user' }],
      lastError: { code: 'archive_io_uncertain' },
    });
    expect(states.at(-1)?.messages).toHaveLength(1);
  });

  it('keeps Stop authoritative while final archive persistence is still pending', async () => {
    const archiveGate = createDeferred<void>();
    const sessionArchive = {
      append: vi.fn(() => archiveGate.promise),
      appendActivity: vi.fn(async () => undefined),
    };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'complete response' },
      { type: 'response.complete' },
    ]);
    const controller = createController(provider, {}, { sessionArchive });
    const statesPromise = collectStates(controller.submitUserText('start'));
    await vi.waitFor(() => expect(sessionArchive.append).toHaveBeenCalledOnce());

    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    archiveGate.resolve();
    const states = await statesPromise;

    expect(states.at(-1)).toMatchObject({
      status: 'stopped',
      messages: [{ role: 'user' }, { role: 'assistant', meta: { finishReason: 'stopped' } }],
    });
  });

  it('keeps archive uncertainty authoritative when Stop races final turn persistence', async () => {
    const archiveEntered = createDeferred<void>();
    const archiveGate = createDeferred<void>();
    let archiveState: 'ready' | 'archive_io_uncertain' = 'ready';
    const sessionArchive = {
      append: vi.fn(async () => {
        archiveEntered.resolve();
        await archiveGate.promise;
        archiveState = 'archive_io_uncertain';
        throw new ArchiveIoUncertainError();
      }),
      assertReady: vi.fn(() => {
        if (archiveState === 'archive_io_uncertain') throw new ArchiveIoUncertainError();
      }),
    };
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'must not be published' },
      { type: 'response.complete' },
    ]);
    const controller = createController(provider, {}, { sessionArchive });
    const statesPromise = collectStates(controller.submitUserText('start'));
    await archiveEntered.promise;

    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    archiveGate.resolve();
    const states = await statesPromise;

    expect(states.at(-1)).toMatchObject({
      status: 'error',
      messages: [{ role: 'user' }],
      lastError: { code: 'archive_io_uncertain', retryable: false },
    });
    expect(states.at(-1)?.messages).toHaveLength(1);
  });

  it('restores typed Steer, Stop, and Review activities outside transcript turns', () => {
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        initialActivities: [
          { type: 'steer', id: 'steer-1', runId: 'run-1', text: 'focus', createdAt: 1 },
          { type: 'run.stopped', runId: 'run-1', createdAt: 2 },
          { type: 'review.result', reviewId: 'review-1', content: { summary: 'done', findings: [] }, createdAt: 3 },
        ],
      },
    );

    expect(controller.getState()).toMatchObject({
      messages: [],
      activities: [
        { id: 'steer-1', type: 'steer', text: 'focus', createdAt: 1 },
        { type: 'stopped', runId: 'run-1', createdAt: 2 },
        { type: 'review', reviewId: 'review-1', summary: 'done', findingCount: 0, createdAt: 3 },
      ],
    });
  });

  it('自动笔记不阻塞最终状态，并收到本轮 completion token 累积值', async () => {
    const never = new Promise<void>(() => undefined);
    const autoNoteWriter = { maybeUpdate: vi.fn(() => never) };
    const provider = new FakeProvider([
      { type: 'response.usage', usage: { inputTokens: 10, outputTokens: 125 } },
      { type: 'response.usage', usage: { inputTokens: 5, outputTokens: 100 } },
      { type: 'content.delta', delta: '```ts\nconst ok = true;\n```' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { autoNoteWriter });

    const states = await collectStates(controller.submitUserText('实现'));

    expect(states.at(-1)?.status).toBe('idle');
    expect(autoNoteWriter.maybeUpdate).toHaveBeenCalledWith({
      userText: '实现',
      assistantText: '```ts\nconst ok = true;\n```',
      completionTokens: 225,
    });
  });

  it('失败轮次的 completion token 不会污染下一次成功轮次', async () => {
    const autoNoteWriter = { maybeUpdate: vi.fn(async () => undefined) };
    const provider = new FakeProvider([
      [
        { type: 'response.usage', usage: { inputTokens: 10, outputTokens: 300 } },
        {
          type: 'response.error',
          error: { code: 'provider_error', message: 'first failed', retryable: false },
        },
      ],
      [
        { type: 'response.usage', usage: { inputTokens: 10, outputTokens: 10 } },
        { type: 'content.delta', delta: 'second ok' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = createController(provider, {}, { autoNoteWriter });

    await collectStates(controller.submitUserText('first'));
    await collectStates(controller.submitUserText('second'));

    expect(autoNoteWriter.maybeUpdate).toHaveBeenCalledTimes(1);
    expect(autoNoteWriter.maybeUpdate).toHaveBeenCalledWith({
      userText: 'second',
      assistantText: 'second ok',
      completionTokens: 10,
    });
  });
});

interface CompactionRequestForTest {
  trigger: 'auto' | 'manual';
  originalUserMessages: readonly string[];
}

interface ContextManagerMockOptions {
  onTokenUsage?: (totalPromptTokens: number) => void;
  onMessagesAppended?: (messages: readonly unknown[]) => void;
  offloadToolResults?: (messages: unknown[], signal?: AbortSignal, assertCanExecute?: () => void) => Promise<void>;
  compact?: (
    messages: unknown[],
    request: CompactionRequestForTest,
    signal?: AbortSignal,
    assertCanExecute?: () => void,
  ) => Promise<unknown>;
}

function createContextManagerMock(options: ContextManagerMockOptions = {}): any {
  return {
    onTokenUsage: options.onTokenUsage ?? (() => {}),
    onMessagesAppended: options.onMessagesAppended ?? (() => {}),
    offloadToolResults: options.offloadToolResults ?? (async () => {}),
    compact: options.compact ?? (async () => ({ outcome: 'skipped', reason: 'below_threshold', attempts: 0 })),
    get estimated() {
      throw new Error('Controller must not read ContextManager.estimated');
    },
    get circuitOpen() {
      throw new Error('Controller must not read ContextManager.circuitOpen');
    },
    get contextWindow() {
      throw new Error('Controller must not read ContextManager.contextWindow');
    },
  };
}

function expectProviderContextUsesSameMessages(
  controller: ChatSessionController,
  appendedMessages: readonly unknown[],
): void {
  const providerContext = (controller as unknown as { providerContext: readonly unknown[] }).providerContext;
  expect(providerContext).toHaveLength(appendedMessages.length);
  for (const [index, message] of appendedMessages.entries()) {
    expect(providerContext[index]).toBe(message);
  }
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: (value) => {
      resolvePromise(value as T | PromiseLike<T>);
    },
    reject: (reason) => {
      rejectPromise(reason);
    },
  };
}

describe('ChatSessionController - isolated Skill 显式主 turn', () => {
  it('envelope committed 后才发布 invocation/summary，后续 Provider 只看到主 turn', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'main follow-up' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const child = completedSkillController();
    const archive = skillEnvelopeArchive(['committed']);
    const controller = createController(
      provider,
      {},
      {
        sessionArchive: archive.port,
        skillRunController: child.port,
      },
    );

    const states = await collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));

    expect(archive.appendActivity).toHaveBeenCalledWith(expect.objectContaining({
      type: 'skill.run.started',
      recordId: 'skill-run-start-skill-run-1',
      skillRunId: 'skill-run-1',
      childArchiveRef: 'archive/skill-run-1.jsonl',
    }));
    expect(archive.appendActivity.mock.invocationCallOrder[0]).toBeLessThan(child.run.mock.invocationCallOrder[0]!);
    expect(archive.appendSkillTurnEnvelope).toHaveBeenCalledOnce();
    expect(archive.appendSkillTurnEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaVersion: 1,
        transactionId: 'skill-run-1',
        invocation: expect.objectContaining({
          content: 'bound provider invocation',
          uiText: '/skill test --focus',
          provenance: 'skill-invocation',
        }),
        summary: expect.objectContaining({
          content: 'bounded child summary',
          provenance: 'skill-result',
        }),
      }),
    );
    expect(states.at(-1)).toMatchObject({
      status: 'idle',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: '/skill test --focus' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'bounded child summary' }] },
      ],
    });
    expect(states.some((state) => state?.draft?.visibleText === 'child answer')).toBe(true);
    expect(JSON.stringify(states.at(-1)?.messages)).not.toContain('child answer');

    await collectStates(controller.submitUserText('continue'));
    expect(provider.requests[0]?.messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'bound provider invocation' }),
      expect.objectContaining({ role: 'assistant', content: 'bounded child summary' }),
      expect.objectContaining({ role: 'user', content: 'continue' }),
    ]);
  });

  it('publishes explicit activeChild while the child runs and clears it before completion', async () => {
    const childEntered = createDeferred<void>();
    const childRelease = createDeferred<void>();
    const base = completedSkillController();
    const child: SkillRunControllerPort = {
      run: async function* (request) {
        childEntered.resolve();
        await childRelease.promise;
        return yield* completedSkillRun(request);
      },
    };
    let activeChild: { skillRunId: string; name: string; packageHash: string } | undefined;
    const beginExplicitChild = vi.fn((value: typeof activeChild) => {
      activeChild = value;
    });
    const endExplicitChild = vi.fn((skillRunId: string) => {
      if (activeChild?.skillRunId === skillRunId) activeChild = undefined;
    });
    const skillSessionRuntime = {
      get snapshot() {
        return {
          sessionId: 'session-1',
          activeShared: [],
          lastUsedOrder: 0,
          generation: 0,
          ...(activeChild === undefined ? {} : { activeChild }),
        };
      },
      assertExecutionReady: vi.fn(),
      beginTopLevelRun: vi.fn(async () => ({})),
      endTopLevelRun: vi.fn(),
      beginExplicitChild,
      endExplicitChild,
      resolveEnvironment: vi.fn(),
    };
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: skillEnvelopeArchive(['committed']).port,
        skillRunController: child,
        skillSessionRuntime: skillSessionRuntime as unknown as SkillSessionRuntimePort,
      },
    );

    const statesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    await childEntered.promise;
    const activeWhileRunning = skillSessionRuntime.snapshot.activeChild;
    childRelease.resolve();
    const states = await statesPromise;
    expect(base.run).not.toHaveBeenCalled();
    expect(activeWhileRunning).toEqual({
      skillRunId: 'skill-run-1',
      name: 'test',
      packageHash: 'a'.repeat(64),
    });
    expect(skillSessionRuntime.snapshot.activeChild).toBeUndefined();
    expect(beginExplicitChild).toHaveBeenCalledOnce();
    expect(endExplicitChild).toHaveBeenCalledWith('skill-run-1');
    expect(states.at(-1)?.status).toBe('idle');
  });

  it('resumes an interrupted child without rewriting the committed parent start record', async () => {
    const child = completedSkillController();
    const archive = skillEnvelopeArchive(['committed']);
    const startedActivity = {
      type: 'skill.run.started' as const,
      recordId: 'skill-run-start-skill-run-1',
      name: 'test',
      sourceId: 'project-agentcode:test:test',
      packageHash: 'a'.repeat(64),
      skillRunId: 'skill-run-1',
      childArchiveRef: 'archive/skill-run-1.jsonl',
      createdAt: 10,
    };
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        initialActivities: [
          startedActivity,
          {
            ...startedActivity,
            type: 'skill.run.interrupted',
            recordId: `${startedActivity.recordId}-interrupted`,
            reason: 'Parent session ended before the isolated Skill terminal was committed.',
          },
        ],
        sessionArchive: archive.port,
        skillRunController: child.port,
      },
    );

    const states = await collectStates(
      controller.submitSkillInvocation(skillInvocation(), isolatedDefinition(), { resumeSkillRun: true }),
    );

    expect(archive.appendActivity).not.toHaveBeenCalled();
    expect(child.run).toHaveBeenCalledWith(expect.objectContaining({ resume: true }));
    expect(states.at(-1)?.status).toBe('idle');
  });

  it('not_committed 不发布主 turn，同 transaction 重试只重提 envelope 而不重跑 child', async () => {
    const provider = new FakeProvider([]);
    const child = completedSkillController();
    const archive = skillEnvelopeArchive(['not_committed', 'committed']);
    const controller = createController(
      provider,
      {},
      {
        sessionArchive: archive.port,
        skillRunController: child.port,
      },
    );
    const invocation = skillInvocation();
    const definition = isolatedDefinition();

    const first = await collectStates(controller.submitSkillInvocation(invocation, definition));
    expect(first.at(-1)).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'skill_persistence_not_committed', retryable: true },
    });

    const second = await collectStates(controller.submitSkillInvocation(
      { ...invocation, skillRunId: 'skill-run-retry' },
      definition,
    ));
    expect(second.at(-1)).toMatchObject({ status: 'idle', messages: [{ role: 'user' }, { role: 'assistant' }] });
    expect(child.run).toHaveBeenCalledOnce();
    expect(archive.appendSkillTurnEnvelope).toHaveBeenCalledTimes(2);
    expect(archive.appendSkillTurnEnvelope.mock.calls[0]?.[0].transactionId).toBe('skill-run-1');
    expect(archive.appendSkillTurnEnvelope.mock.calls[1]?.[0].transactionId).toBe('skill-run-1');
  });

  it('在 failed Skill 结果中明确提示已完成工具副作用不会回滚', async () => {
    const archive = skillEnvelopeArchive(['committed']);
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: archive.port,
        skillRunController: failedSkillController(),
      },
    );

    const states = await collectStates(
      controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()),
    );

    expect(archive.appendSkillTurnEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.objectContaining({
          content: expect.stringContaining('Completed tool side effects are not rolled back.'),
        }),
      }),
    );
    expect(states.at(-1)).toMatchObject({
      status: 'error',
      messages: [
        { role: 'user' },
        {
          role: 'assistant',
          parts: [{ type: 'text', text: expect.stringContaining('Completed tool side effects are not rolled back.') }],
        },
      ],
    });
  });

  it('publishes a committed stopped Skill terminal in the current process', async () => {
    const childEntered = createDeferred<void>();
    const child: SkillRunControllerPort = {
      run: async function* (request) {
        const childArchiveRef = `archive/${request.skillRunId}.jsonl`;
        yield {
          type: 'skill.run.started',
          skillRunId: request.skillRunId,
          name: request.definition.name,
          packageHash: request.definition.packageHash,
        };
        childEntered.resolve();
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve();
          else request.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        const activity = {
          type: 'skill.run.stopped' as const,
          recordId: `terminal-${request.skillRunId}`,
          skillRunId: request.skillRunId,
          name: request.definition.name,
          sourceId: request.definition.source.sourceId,
          packageHash: request.definition.packageHash,
          childArchiveRef,
          reason: 'stopped during child run',
          createdAt: 1234,
        };
        yield {
          type: 'skill.run.stopped',
          skillRunId: request.skillRunId,
          name: request.definition.name,
          reason: activity.reason,
        };
        return {
          status: 'stopped',
          reason: activity.reason,
          childArchiveRef,
          activity,
        };
      },
    };
    const archive = skillEnvelopeArchive(['committed']);
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: archive.port,
        skillRunController: child,
      },
    );

    const statesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    await childEntered.promise;
    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    const states = await statesPromise;

    expect(archive.appendSkillTurnEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ type: 'skill.run.stopped' }),
        summary: expect.objectContaining({
          content: expect.stringContaining('Completed tool side effects are not rolled back.'),
        }),
      }),
    );
    expect(states.at(-1)).toMatchObject({
      status: 'stopped',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: '/skill test --focus' }] },
        {
          role: 'assistant',
          parts: [{ type: 'text', text: expect.stringContaining('Completed tool side effects are not rolled back.') }],
        },
      ],
      activities: [
        expect.objectContaining({ type: 'skill', event: 'skill.run.started', name: 'test' }),
        expect.objectContaining({ type: 'stopped', runId: 'skill-run-1' }),
        expect.objectContaining({ type: 'skill', event: 'skill.run.stopped', name: 'test' }),
      ],
    });
  });

  it('publishes the committed Skill envelope when Stop arrives while its commit is pending', async () => {
    const commitEntered = createDeferred<void>();
    const commitRelease = createDeferred<void>();
    const appendSkillTurnEnvelope = vi.fn(async () => {
      commitEntered.resolve();
      await commitRelease.promise;
      return { status: 'committed' as const };
    });
    const archive: SessionArchivePort = {
      append: async () => undefined,
      appendActivity: async () => ({ status: 'committed' as const }),
      appendSkillTurnEnvelope,
      reconcile: async () => ({ status: 'committed' as const }),
      assertReady: () => undefined,
      state: 'ready',
    };
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: archive,
        skillRunController: completedSkillController().port,
      },
    );

    const statesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    await commitEntered.promise;
    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    commitRelease.resolve();
    const states = await statesPromise;

    expect(appendSkillTurnEnvelope).toHaveBeenCalledOnce();
    expect(states.at(-1)).toMatchObject({
      status: 'idle',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: '/skill test --focus' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'bounded child summary' }] },
      ],
      activities: [
        expect.objectContaining({ type: 'skill', event: 'skill.run.started', name: 'test' }),
        expect.objectContaining({ type: 'stopped', runId: 'skill-run-1' }),
        expect.objectContaining({
          id: 'terminal-skill-run-1',
          type: 'skill',
          event: 'skill.run.completed',
        }),
      ],
    });
  });

  it('keeps the live Skill turn identical to the restarted archive when Stop races fsync', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-stop-archive-'));
    const commitEntered = createDeferred<void>();
    const commitRelease = createDeferred<void>();
    let blockEnvelopeSync = true;
    const archive = new SessionArchive({
      sessionsDir: join(root, '.agentcode', 'sessions'),
      now: () => 1_700_000_000_000,
      randomHex: () => '5a11',
      io: {
        sync: async (handle) => {
          if (blockEnvelopeSync) {
            blockEnvelopeSync = false;
            commitEntered.resolve();
            await commitRelease.promise;
          }
          await handle.sync();
        },
      },
    });
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: archive,
        skillRunController: completedSkillController().port,
      },
    );

    try {
      const statesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
      await commitEntered.promise;
      const stopPromise = controller.stopRun();
      commitRelease.resolve();

      await expect(stopPromise).resolves.toEqual({ accepted: true });
      const states = await statesPromise;
      const live = controller.getState();
      const restored = await loadSession(archive.filePath, root);

      expect(states.at(-1)?.status).toBe('idle');
      expect(live.status).toBe('idle');
      expect(live.messages.map(({ role, parts }) => ({ role, parts }))).toEqual(
        restored.messages.map(({ role, parts }) => ({ role, parts })),
      );
      expect(live.activities?.map((activity) => activity.type)).toEqual(['skill', 'stopped', 'skill']);
      expect(restored.activities?.map((activity) => activity.type)).toEqual([
        'skill.run.started',
        'run.stopped',
        'skill.run.completed',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries a Stop-aborted not-committed Skill envelope without rerunning the child', async () => {
    const commitEntered = createDeferred<void>();
    const commitRelease = createDeferred<void>();
    let commitAttempt = 0;
    const appendSkillTurnEnvelope = vi.fn(async () => {
      commitAttempt += 1;
      if (commitAttempt === 1) {
        commitEntered.resolve();
        await commitRelease.promise;
        return { status: 'not_committed' as const };
      }
      return { status: 'committed' as const };
    });
    const archive: SessionArchivePort = {
      append: async () => undefined,
      appendActivity: async () => ({ status: 'committed' as const }),
      appendSkillTurnEnvelope,
      reconcile: async () => ({ status: 'committed' as const }),
      assertReady: () => undefined,
      state: 'ready',
    };
    const child = completedSkillController();
    const controller = createController(
      new FakeProvider([]),
      {},
      {
        sessionArchive: archive,
        skillRunController: child.port,
      },
    );

    const firstStatesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    await commitEntered.promise;
    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    commitRelease.resolve();
    const firstStates = await firstStatesPromise;

    expect(firstStates.at(-1)).toMatchObject({ status: 'stopped', messages: [] });
    expect(child.run).toHaveBeenCalledOnce();

    const retryStates = await collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    expect(retryStates.at(-1)).toMatchObject({
      status: 'idle',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: '/skill test --focus' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'bounded child summary' }] },
      ],
    });
    expect(child.run).toHaveBeenCalledOnce();
    expect(appendSkillTurnEnvelope).toHaveBeenCalledTimes(2);
  });

  it('uncertain 不发布主 turn，并冻结后续 Provider 启动', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'must not run' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const child = completedSkillController();
    const archive = skillEnvelopeArchive(['uncertain']);
    const controller = createController(
      provider,
      {},
      {
        sessionArchive: archive.port,
        skillRunController: child.port,
      },
    );

    const skillStates = await collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    expect(skillStates.at(-1)).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'archive_io_uncertain', retryable: false },
    });

    const promptStates = await collectStates(controller.submitUserText('blocked after uncertain'));
    expect(promptStates.at(-1)).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'archive_io_uncertain' },
    });
    expect(provider.requests).toEqual([]);
  });

  it('keeps archive uncertainty authoritative when Stop races the child failure', async () => {
    const entered = createDeferred<void>();
    const run = vi.fn(async function* (
      request: SkillRunControllerRequest,
    ): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
      entered.resolve();
      await new Promise<void>((resolve) => request.signal?.addEventListener('abort', () => resolve(), { once: true }));
      throw new ArchiveIoUncertainError();
    });
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'must not run' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = createController(provider, {}, { skillRunController: { run } });

    const skillStatesPromise = collectStates(controller.submitSkillInvocation(skillInvocation(), isolatedDefinition()));
    await entered.promise;
    await expect(controller.stopRun()).resolves.toEqual({ accepted: true });
    const skillStates = await skillStatesPromise;
    expect(skillStates.at(-1)).toMatchObject({
      status: 'error',
      lastError: { code: 'archive_io_uncertain', retryable: false },
    });

    const promptStates = await collectStates(controller.submitUserText('blocked after child uncertainty'));
    expect(promptStates.at(-1)).toMatchObject({
      status: 'error',
      messages: [],
      lastError: { code: 'archive_io_uncertain' },
    });
    expect(provider.requests).toEqual([]);
  });
});

function completedSkillController(): {
  port: SkillRunControllerPort;
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn((request: SkillRunControllerRequest) => completedSkillRun(request));
  return { port: { run }, run };
}

function failedSkillController(): SkillRunControllerPort {
  return {
    run: async function* (request) {
      const childArchiveRef = `archive/${request.skillRunId}.jsonl`;
      yield {
        type: 'skill.run.started',
        skillRunId: request.skillRunId,
        name: request.definition.name,
        packageHash: request.definition.packageHash,
      };
      const activity = {
        type: 'skill.run.failed' as const,
        recordId: `terminal-${request.skillRunId}`,
        skillRunId: request.skillRunId,
        name: request.definition.name,
        sourceId: request.definition.source.sourceId,
        packageHash: request.definition.packageHash,
        childArchiveRef,
        reason: 'provider failed after a write',
        createdAt: 1234,
      };
      yield {
        type: 'skill.run.failed',
        skillRunId: request.skillRunId,
        name: request.definition.name,
        code: 'provider_error',
        message: activity.reason,
      };
      return {
        status: 'failed',
        code: 'provider_error',
        message: activity.reason,
        childArchiveRef,
        activity,
      };
    },
  };
}

async function* completedSkillRun(
  request: SkillRunControllerRequest,
): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
  const childArchiveRef = `archive/${request.skillRunId}.jsonl`;
  yield {
    type: 'skill.run.started',
    skillRunId: request.skillRunId,
    name: request.definition.name,
    packageHash: request.definition.packageHash,
  };
  yield { type: 'skill.run.iteration', skillRunId: request.skillRunId, iteration: 1 };
  yield { type: 'skill.run.thinking', skillRunId: request.skillRunId, delta: 'private thinking' };
  yield { type: 'skill.run.text', skillRunId: request.skillRunId, delta: 'child answer' };
  const activity = {
    type: 'skill.run.completed' as const,
    recordId: `terminal-${request.skillRunId}`,
    skillRunId: request.skillRunId,
    name: request.definition.name,
    sourceId: request.definition.source.sourceId,
    packageHash: request.definition.packageHash,
    childArchiveRef,
    summary: 'bounded child summary',
    fallback: false,
    createdAt: 1234,
  };
  yield {
    type: 'skill.run.completed',
    skillRunId: request.skillRunId,
    name: request.definition.name,
    summary: activity.summary,
    fallback: false,
  };
  return {
    status: 'completed',
    summary: activity.summary,
    fallback: false,
    childArchiveRef,
    activity,
  };
}

function skillEnvelopeArchive(statuses: Array<'committed' | 'not_committed' | 'uncertain'>) {
  let state: 'ready' | 'archive_io_uncertain' = 'ready';
  const appendActivity = vi.fn(async () => ({ status: 'committed' as const }));
  const appendSkillTurnEnvelope = vi.fn(async (_envelope: SkillTurnEnvelopeInput) => {
    const status = statuses.shift() ?? 'committed';
    if (status === 'uncertain') state = 'archive_io_uncertain';
    return { status };
  });
  const port: SessionArchivePort = {
    append: async () => undefined,
    appendActivity,
    appendSkillTurnEnvelope,
    reconcile: async () => ({ status: 'committed' as const }),
    assertReady: () => {
      if (state !== 'ready') throw new ArchiveIoUncertainError();
    },
    get state() {
      return state;
    },
  };
  return { port, appendActivity, appendSkillTurnEnvelope };
}

function skillInvocation(): SkillInvocation {
  return {
    skillRunId: 'skill-run-1',
    name: 'test',
    sourceId: 'project-agentcode:test:test',
    packageHash: 'a'.repeat(64),
    providerContent: 'bound provider invocation',
    uiText: '/skill test --focus',
    rawArguments: '--focus',
    argv: ['--focus'],
    trigger: 'user',
  };
}

function isolatedDefinition(): SkillDefinition {
  return {
    name: 'test',
    description: 'test',
    body: 'test body',
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: 'isolated',
    visibleTools: [],
    history: 'none',
    placeholders: [],
    source: {
      scope: 'project-agentcode',
      sourceId: 'project-agentcode:test:test',
      relativePackagePath: 'test',
      label: 'project',
    },
    definitionHash: 'a'.repeat(64),
    packageHash: 'a'.repeat(64),
    resources: [],
  };
}
