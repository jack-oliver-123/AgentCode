import { describe, expect, it, vi } from 'vitest';

import { createControlToolPort } from '../../../src/agent/ControlToolPort.internal.js';
import { runAgentLoop } from '../../../src/agent/AgentLoop.js';
import type {
  AgentControlDispatchContext,
  AgentLoopConfig,
  AgentLoopDeps,
  AgentLoopEvent,
  AgentLoopInput,
} from '../../../src/agent/types.js';
import { DEFAULT_AGENT_LOOP_CONFIG } from '../../../src/agent/types.js';
import {
  captureRunSkillSnapshot,
  resolveRunSkillEnvironment,
  type RunActiveSkillSnapshot,
} from '../../../src/app/skills/RunSkillSnapshot.js';
import type { SkillCatalogSnapshot, SkillDefinition } from '../../../src/app/skills/types.js';
import type { ProviderEvent, ProviderTextMessage } from '../../../src/providers/types.js';
import { ArchiveIoUncertainError } from '../../../src/session/SessionArchive.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type {
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolRegistry,
  ToolRisk,
} from '../../../src/tools/types.js';
import { FakeProvider, collectEvents } from '../../helpers/FakeProvider.js';

// ─── Helpers ───────────────────────────────────────────────────────────

function makeTool(name: string, risk: ToolRisk, result: unknown = { done: true }): ToolDefinition {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk,
    validate: (input: unknown) => ({ ok: true, value: input }),
    execute: async () => ({
      ok: true as const,
      toolName: name,
      data: result,
      meta: { durationMs: 1, timedOut: false },
    }),
  };
}

function makeRegistry(tools: ToolDefinition[]): ToolRegistry {
  const map = new Map(tools.map((t) => [t.name, t]));
  return {
    list: () => tools,
    get: (name) => map.get(name),
    getProviderDeclarations: () =>
      tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    filterByRisk: (risks) => {
      const allowed = new Set(risks);
      return makeRegistry(tools.filter((t) => allowed.has(t.risk)));
    },
  };
}

function makeInput(overrides: Partial<AgentLoopInput> = {}): AgentLoopInput {
  return {
    contextMessages: [],
    userMessage: { role: 'user', content: 'Do something' },
    mode: 'default',
    ...overrides,
  };
}

function makeDeps(
  provider: FakeProvider,
  registry?: ToolRegistry,
  configOverrides: Partial<AgentLoopConfig> = {},
): AgentLoopDeps {
  return {
    provider,
    toolRegistry: registry ?? makeRegistry([makeTool('read_file', 'read'), makeTool('write_file', 'write')]),
    createToolContext: (signal?: AbortSignal): ToolExecutionContext => ({
      cwd: '/tmp',
      timeoutMs: 5000,
      secrets: [],
      maxOutputBytes: 10000,
      ...(signal !== undefined ? { signal } : {}),
    }),
    config: { ...DEFAULT_AGENT_LOOP_CONFIG, ...configOverrides },
    model: 'test-model',
    thinking: { enabled: false },
  };
}

// 创建 tool.call 事件的 helper
function toolCall(name: string, args = '{}'): ProviderEvent {
  return { type: 'tool.call', call: { id: `call-${name}-${Date.now()}`, name, argumentsText: args } };
}

function complete(finishReason?: string): ProviderEvent {
  return finishReason ? { type: 'response.complete', finishReason } : { type: 'response.complete' };
}

function delta(text: string): ProviderEvent {
  return { type: 'content.delta', delta: text };
}

const SKILL_HASH_A = 'a'.repeat(64);
const SKILL_HASH_B = 'b'.repeat(64);

function makeSkill(
  name: string,
  execution: SkillDefinition['execution'],
  visibleTools: readonly string[] = ['read_file'],
): SkillDefinition {
  return {
    name,
    description: `${name} description`,
    body: `${name} pinned body`,
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution,
    visibleTools,
    history: 'none',
    placeholders: [],
    source: {
      scope: 'project-agentcode',
      sourceId: `project-agentcode:${name}:${name}`,
      relativePackagePath: name,
      label: 'project .agentcode',
    },
    definitionHash: SKILL_HASH_A,
    packageHash: name === 'second' ? SKILL_HASH_B : SKILL_HASH_A,
    resources: [],
  };
}

function fixedToolCall(id: string, name: string, argumentsText = '{}'): ProviderEvent {
  return { type: 'tool.call', call: { id, name, argumentsText } };
}

function makeSkillHarness(
  provider: FakeProvider,
  definitions: readonly SkillDefinition[],
  options: {
    registry?: ToolRegistry;
    signalController?: AbortController;
    streamActivationEvent?: boolean;
    readSkillResourceResult?: ToolExecutionResult;
    activationContinuationMessages?: readonly ProviderTextMessage[];
  } = {},
) {
  const activeShared: RunActiveSkillSnapshot[] = [];
  const activationOrder: string[] = [];
  const registry =
    options.registry ??
    createStaticRegistry([makeTool('read_file', 'read'), makeTool('write_file', 'write')]);
  const catalog: SkillCatalogSnapshot = {
    generation: 9,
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
  const snapshot = captureRunSkillSnapshot({
    runId: 'skill-run',
    catalog,
    activeShared,
    mode: 'default',
    ordinaryToolRegistry: registry,
  });
  const controlToolPort = createControlToolPort<AgentControlDispatchContext, AgentLoopEvent>({
    activateSkill: async function* (call) {
      activationOrder.push(call.input.name);
      if (options.streamActivationEvent === true) {
        yield { type: 'thinking.delta', delta: `activating:${call.input.name}` };
      }
      const definition = snapshot.packagesByName.get(call.input.name);
      if (definition === undefined) {
        return {
          ok: false,
          toolName: call.name,
          error: { code: 'unknown_tool', message: 'Unknown Skill.', retryable: false },
          meta: { durationMs: 0, timedOut: false },
        };
      }
      if (definition.execution === 'shared') {
        activeShared.push({
          name: definition.name,
          sourceId: definition.source.sourceId,
          packageHash: definition.packageHash,
        });
      }
      if (call.input.name === 'first-stop') {
        options.signalController?.abort();
      }
      return {
        ok: true,
        toolName: call.name,
        data: { name: call.input.name, execution: definition.execution },
        meta: { durationMs: 0, timedOut: false },
        ...(options.activationContinuationMessages === undefined
          ? {}
          : { continuationMessages: options.activationContinuationMessages }),
      } as ToolExecutionResult & { readonly continuationMessages?: readonly ProviderTextMessage[] };
    },
    readSkillResource: async function* (call) {
      if (options.readSkillResourceResult !== undefined) {
        return options.readSkillResourceResult;
      }
      return {
        ok: true,
        toolName: call.name,
        data: call.input,
        meta: { durationMs: 0, timedOut: false },
      };
    },
  });
  const deps = makeDeps(provider, registry);
  deps.resolveEnvironment = ({ iteration }) =>
    resolveRunSkillEnvironment({
      snapshot,
      iteration,
      activeShared,
      controlToolPort,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
  return { deps, activeShared, activationOrder, snapshot };
}

// ─── 正常完成 ─────────────────────────────────────────────────────────

describe('runAgentLoop - 正常完成', () => {
  it('单轮纯文本回答直接完成', async () => {
    const provider = new FakeProvider([[{ type: 'response.start' }, delta('Hello world'), complete('stop')]]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({
      type: 'loop.completed',
      finalText: 'Hello world',
      reason: 'natural',
      totalIterations: 1,
    });
    expect(events.filter((e) => e.type === 'text.delta')).toHaveLength(1);
  });

  it('多步工具调用后返回最终文本', async () => {
    const provider = new FakeProvider([
      // 第 1 轮：调用 read_file
      [{ type: 'response.start' }, toolCall('read_file', '{"path":"a.ts"}'), complete('tool_calls')],
      // 第 2 轮：调用 write_file
      [{ type: 'response.start' }, toolCall('write_file', '{"path":"b.ts","content":"x"}'), complete('tool_calls')],
      // 第 3 轮：最终文本
      [{ type: 'response.start' }, delta('All done.'), complete('stop')],
    ]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'natural', totalIterations: 3, finalText: 'All done.' });

    // 验证有 2 轮工具调用
    const toolStarts = events.filter((e) => e.type === 'tool_call.start');
    expect(toolStarts).toHaveLength(2);
    const toolResults = events.filter((e) => e.type === 'tool_call.result');
    expect(toolResults).toHaveLength(2);
  });

  it('事件流按正确顺序 yield', async () => {
    const provider = new FakeProvider([
      [{ type: 'response.start' }, delta('thinking...'), toolCall('read_file'), complete('tool_calls')],
      [{ type: 'response.start' }, delta('Done'), complete('stop')],
    ]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));
    const types = events.map((e) => e.type);

    // 第 1 轮
    expect(types[0]).toBe('iteration.start');
    expect(types[1]).toBe('text.delta');
    expect(types[2]).toBe('tool_call.start');
    expect(types[3]).toBe('tool_call.result');
    // 第 2 轮
    expect(types[4]).toBe('iteration.start');
    expect(types[5]).toBe('text.delta');
    expect(types[6]).toBe('loop.completed');
  });
});

// ─── 迭代上限 ─────────────────────────────────────────────────────────

describe('runAgentLoop - 迭代上限', () => {
  it('达到 maxIterations 时终止', async () => {
    // provider 永远返回工具调用
    const provider = new FakeProvider((_, callIndex) => {
      return [{ type: 'response.start' }, toolCall('read_file'), complete('tool_calls')];
    });

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider, undefined, { maxIterations: 3 })));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'max_iterations', totalIterations: 3 });
  });
});

// ─── 用户取消 ─────────────────────────────────────────────────────────

describe('runAgentLoop - 取消', () => {
  it('signal 在启动前已 aborted 则立即退出', async () => {
    const controller = new AbortController();
    controller.abort();

    const provider = new FakeProvider([[{ type: 'response.start' }, delta('Never seen'), complete('stop')]]);

    const events = await collectEvents(runAgentLoop(makeInput({ signal: controller.signal }), makeDeps(provider)));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'cancelled' });
    // provider 不应被调用
    expect(provider.requests).toHaveLength(0);
  });

  it('signal 在迭代间 abort 时干净退出', async () => {
    const controller = new AbortController();
    let callCount = 0;

    // 第 1 轮返回工具调用完成后 abort，第 2 轮应被 abort 拦截
    const provider = new FakeProvider((request, callIndex) => {
      callCount++;
      if (callIndex === 0) {
        return [{ type: 'response.start' }, toolCall('read_file'), complete('tool_calls')];
      }
      return [{ type: 'response.start' }, delta('should not reach'), complete('stop')];
    });

    // 在工具执行时 abort（模拟用户在工具执行中取消）
    const deps = makeDeps(provider);
    const originalCreateToolContext = deps.createToolContext;
    deps.createToolContext = (signal?: AbortSignal) => {
      controller.abort();
      return originalCreateToolContext(signal);
    };

    const events = await collectEvents(runAgentLoop(makeInput({ signal: controller.signal }), deps));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'cancelled' });
    // provider 只应被调用 1 次
    expect(callCount).toBe(1);
  });
});

// ─── 连续未知工具 ─────────────────────────────────────────────────────

describe('runAgentLoop - 连续未知工具', () => {
  it('连续调用不存在工具达到阈值时终止', async () => {
    const provider = new FakeProvider((_, callIndex) => {
      return [{ type: 'response.start' }, toolCall('nonexistent_tool'), complete('tool_calls')];
    });

    const events = await collectEvents(
      runAgentLoop(makeInput(), makeDeps(provider, undefined, { maxConsecutiveUnknownTools: 3 })),
    );

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'unknown_tool_limit' });
  });

  it('混合调用中有已知工具时 unknownTools 计数重置', async () => {
    const provider = new FakeProvider((_, callIndex) => {
      if (callIndex === 0) {
        // 第 1 轮：未知工具
        return [{ type: 'response.start' }, toolCall('fake_tool'), complete('tool_calls')];
      }
      if (callIndex === 1) {
        // 第 2 轮：已知工具（重置计数）
        return [{ type: 'response.start' }, toolCall('read_file'), complete('tool_calls')];
      }
      if (callIndex === 2) {
        // 第 3 轮：未知工具（计数从 0 重新开始）
        return [{ type: 'response.start' }, toolCall('fake_tool_2'), complete('tool_calls')];
      }
      // 第 4 轮：完成
      return [{ type: 'response.start' }, delta('done'), complete('stop')];
    });

    const events = await collectEvents(
      runAgentLoop(makeInput(), makeDeps(provider, undefined, { maxConsecutiveUnknownTools: 2 })),
    );

    const completed = events.find((e) => e.type === 'loop.completed');
    // 不会因为 unknown_tool_limit 停止，因为中间有 read_file 重置了计数
    expect(completed).toMatchObject({ reason: 'natural' });
  });
});

// ─── Provider 错误 ────────────────────────────────────────────────────

describe('runAgentLoop - Provider 错误', () => {
  it('不可重试的 response.error 立即导致 loop.failed', async () => {
    const provider = new FakeProvider([
      [
        { type: 'response.start' },
        delta('partial'),
        { type: 'response.error', error: { code: 'auth_error', message: 'invalid key', retryable: false } },
      ],
    ]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));

    const failed = events.find((e) => e.type === 'loop.failed');
    expect(failed).toBeDefined();
    if (failed && failed.type === 'loop.failed') {
      expect(failed.error.message).toBe('invalid key');
      expect(failed.iteration).toBe(1);
    }
    // 不可重试错误不应有 retrying 事件
    const retrying = events.find((e) => e.type === 'loop.retrying');
    expect(retrying).toBeUndefined();
  });

  it('可重试错误在达到重试上限后 yield loop.failed', async () => {
    // 提供 4 轮（1 初始 + 3 重试）全部失败的 response
    const errorEvent: ProviderEvent = {
      type: 'response.error',
      error: { code: 'rate_limit', message: 'rate limit', retryable: true },
    };
    const provider = new FakeProvider([
      [{ type: 'response.start' }, errorEvent],
      [{ type: 'response.start' }, errorEvent],
      [{ type: 'response.start' }, errorEvent],
      [{ type: 'response.start' }, errorEvent],
    ]);

    const events = await collectEvents(runAgentLoop(
      makeInput(),
      makeDeps(provider, undefined, { retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 } })
    ));

    // 应有 3 次 retrying 事件
    const retryingEvents = events.filter((e) => e.type === 'loop.retrying');
    expect(retryingEvents.length).toBe(3);

    // 最终仍然 fail
    const failed = events.find((e) => e.type === 'loop.failed');
    expect(failed).toBeDefined();
    if (failed && failed.type === 'loop.failed') {
      expect(failed.error.message).toBe('rate limit');
    }
  });

  it('可重试错误在第二次尝试成功时正常完成', async () => {
    const errorEvent: ProviderEvent = {
      type: 'response.error',
      error: { code: 'rate_limit', message: 'rate limit', retryable: true },
    };
    const provider = new FakeProvider([
      // 第 1 次失败
      [{ type: 'response.start' }, errorEvent],
      // 第 2 次成功
      [{ type: 'response.start' }, delta('Hello!'), { type: 'response.complete' }],
    ]);

    const events = await collectEvents(runAgentLoop(
      makeInput(),
      makeDeps(provider, undefined, { retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 } })
    ));

    // 应有 1 次 retrying 事件
    const retryingEvents = events.filter((e) => e.type === 'loop.retrying');
    expect(retryingEvents.length).toBe(1);

    // 最终成功完成
    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toBeDefined();
    if (completed && completed.type === 'loop.completed') {
      expect(completed.finalText).toBe('Hello!');
      expect(completed.reason).toBe('natural');
    }
  });

  it('stream 无 response.complete 时 yield loop.failed', async () => {
    // provider stream 直接结束，不发 response.complete
    const provider = new FakeProvider([[{ type: 'response.start' }, delta('partial')]]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));

    const failed = events.find((e) => e.type === 'loop.failed');
    expect(failed).toBeDefined();
    if (failed && failed.type === 'loop.failed') {
      expect(failed.error.code).toBe('protocol_error');
    }
  });
});

// ─── 多工具并发 ───────────────────────────────────────────────────────

describe('runAgentLoop - 多工具并发', () => {
  it('一次返回多个工具调用，read 并发 write 串行', async () => {
    const executionOrder: string[] = [];
    const tools: ToolDefinition[] = [
      {
        ...makeTool('read_file', 'read'),
        execute: async () => {
          executionOrder.push('read_file');
          return { ok: true as const, toolName: 'read_file', data: {}, meta: { durationMs: 0, timedOut: false } };
        },
      },
      {
        ...makeTool('glob_files', 'read'),
        execute: async () => {
          executionOrder.push('glob_files');
          return { ok: true as const, toolName: 'glob_files', data: {}, meta: { durationMs: 0, timedOut: false } };
        },
      },
      {
        ...makeTool('write_file', 'write'),
        execute: async () => {
          executionOrder.push('write_file');
          return { ok: true as const, toolName: 'write_file', data: {}, meta: { durationMs: 0, timedOut: false } };
        },
      },
    ];
    const registry = makeRegistry(tools);

    const provider = new FakeProvider([
      // 一次返回 2 read + 1 write
      [
        { type: 'response.start' },
        { type: 'tool.call', call: { id: 'c1', name: 'read_file', argumentsText: '{}' } },
        { type: 'tool.call', call: { id: 'c2', name: 'glob_files', argumentsText: '{}' } },
        { type: 'tool.call', call: { id: 'c3', name: 'write_file', argumentsText: '{}' } },
        complete('tool_calls'),
      ],
      // 第 2 轮：最终回答
      [{ type: 'response.start' }, delta('Done'), complete('stop')],
    ]);

    const events = await collectEvents(runAgentLoop(makeInput(), makeDeps(provider, registry)));

    // 验证 3 个 tool_call.start 和 3 个 tool_call.result
    expect(events.filter((e) => e.type === 'tool_call.start')).toHaveLength(3);
    expect(events.filter((e) => e.type === 'tool_call.result')).toHaveLength(3);

    // read 工具在 write 之前执行（因为 read batch 在前）
    const readIdx = Math.max(executionOrder.indexOf('read_file'), executionOrder.indexOf('glob_files'));
    const writeIdx = executionOrder.indexOf('write_file');
    expect(readIdx).toBeLessThan(writeIdx);
  });
});

// ─── Plan Mode ────────────────────────────────────────────────────────

describe('runAgentLoop - Plan Mode', () => {
  it('/plan 模式只注入 read 类工具', async () => {
    const provider = new FakeProvider([[{ type: 'response.start' }, delta('Here is my plan'), complete('stop')]]);

    const registry = makeRegistry([makeTool('read_file', 'read'), makeTool('write_file', 'write')]);
    const deps = makeDeps(provider, registry);

    await collectEvents(runAgentLoop(makeInput({ mode: 'plan' }), deps));

    // 验证 provider 收到的 tools 只有 read 类
    const request = provider.requests[0]!;
    const toolNames = request.tools!.map((t) => t.name);
    expect(toolNames).toContain('read_file');
    expect(toolNames).not.toContain('write_file');
  });

  it('submit_plan 工具输出后 yield plan.submitted 并结束循环', async () => {
    const submitPlanTool = makeTool('submit_plan', 'read');
    submitPlanTool.execute = async (input: unknown) => ({
      ok: true as const,
      toolName: 'submit_plan',
      data: input,
      meta: { durationMs: 0, timedOut: false },
    });

    const registry = makeRegistry([makeTool('read_file', 'read'), submitPlanTool]);

    // 新 schema 下 steps 是 JSON 字符串，validate 解析后传给 execute 的是数组
    const planSteps = JSON.stringify({ steps: JSON.stringify([{ title: 'Step 1', description: 'Do thing' }]) });
    submitPlanTool.validate = (input: unknown) => ({
      ok: true as const,
      value: { steps: JSON.parse((input as { steps: string }).steps) },
    });
    const provider = new FakeProvider([
      [
        { type: 'response.start' },
        { type: 'tool.call', call: { id: 'plan-1', name: 'submit_plan', argumentsText: planSteps } },
        complete('tool_calls'),
      ],
    ]);

    const events = await collectEvents(runAgentLoop(makeInput({ mode: 'plan' }), makeDeps(provider, registry)));

    const planEvent = events.find((e) => e.type === 'plan.submitted');
    expect(planEvent).toBeDefined();
    if (planEvent && planEvent.type === 'plan.submitted') {
      expect(planEvent.steps).toEqual([{ title: 'Step 1', description: 'Do thing' }]);
    }

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({
      reason: 'natural',
      turnMessages: [
        { role: 'assistant', toolCalls: [{ id: 'plan-1', name: 'submit_plan' }] },
        { role: 'tool', toolCallId: 'plan-1', toolName: 'submit_plan', isError: false },
      ],
    });
  });

  it('Plan Mode 中模型不调用 submit_plan 而返回纯文本时正常完成', async () => {
    const registry = makeRegistry([makeTool('read_file', 'read'), makeTool('submit_plan', 'read')]);
    const provider = new FakeProvider([[{ type: 'response.start' }, delta('No plan, just text.'), complete('stop')]]);

    const events = await collectEvents(runAgentLoop(makeInput({ mode: 'plan' }), makeDeps(provider, registry)));

    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'natural', finalText: 'No plan, just text.' });
    expect(events.find((e) => e.type === 'plan.submitted')).toBeUndefined();
  });
});

// ─── 上下文正确性 ─────────────────────────────────────────────────────

describe('runAgentLoop - 上下文正确性', () => {
  it('每次 provider.stream 包含本 turn 全部已完成工具调用和结果', async () => {
    const provider = new FakeProvider([
      // 第 1 轮：调用 read_file
      [
        { type: 'response.start' },
        { type: 'tool.call', call: { id: 'c1', name: 'read_file', argumentsText: '{}' } },
        complete('tool_calls'),
      ],
      // 第 2 轮：调用 write_file
      [
        { type: 'response.start' },
        { type: 'tool.call', call: { id: 'c2', name: 'write_file', argumentsText: '{}' } },
        complete('tool_calls'),
      ],
      // 第 3 轮：最终回答
      [{ type: 'response.start' }, delta('All done'), complete('stop')],
    ]);

    await collectEvents(runAgentLoop(makeInput(), makeDeps(provider)));

    // 第 2 次请求应包含第 1 轮的 assistant+toolCalls 和 tool result
    const secondRequest = provider.requests[1]!;
    const messages = secondRequest.messages;
    // 原始 user message + assistant tool call + tool result
    expect(messages.length).toBeGreaterThanOrEqual(3);
    // 最后两条应是 assistant(toolCalls) 和 tool result
    const assistantMsg = messages[messages.length - 2]!;
    expect(assistantMsg.role).toBe('assistant');
    expect('toolCalls' in assistantMsg).toBe(true);

    const toolResultMsg = messages[messages.length - 1]!;
    expect(toolResultMsg.role).toBe('tool');

    // 第 3 次请求应包含两轮的工具历史
    const thirdRequest = provider.requests[2]!;
    const toolResultMessages = thirdRequest.messages.filter((m) => m.role === 'tool');
    expect(toolResultMessages).toHaveLength(2);
  });
});

// ─── 非法 JSON argumentsText ──────────────────────────────────────────

describe('runAgentLoop - 边界情况', () => {
  it('非法 JSON argumentsText 不触发 unknownTool 计数', async () => {
    const provider = new FakeProvider([
      // 第 1 轮：已知工具但 args 非法
      [
        { type: 'response.start' },
        { type: 'tool.call', call: { id: 'c1', name: 'read_file', argumentsText: 'not json!' } },
        complete('tool_calls'),
      ],
      // 第 2 轮：正常完成
      [{ type: 'response.start' }, delta('Done'), complete('stop')],
    ]);

    const events = await collectEvents(
      runAgentLoop(makeInput(), makeDeps(provider, undefined, { maxConsecutiveUnknownTools: 1 })),
    );

    // 应该正常完成而非因 unknown_tool_limit 终止
    const completed = events.find((e) => e.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'natural' });
  });
});

describe('runAgentLoop - Steer 安全边界', () => {
  it('streaming 中收到的 Steer 在下一次模型调用前按顺序注入', async () => {
    const pending: import('../../../src/agent/types.js').SteerGuidance[] = [];
    const provider = new FakeProvider((_request, callIndex) => {
      if (callIndex === 0) {
        pending.push(
          { id: 'steer-1', text: '先检查测试', createdAt: 1 },
          { id: 'steer-2', text: '再解释根因', createdAt: 2 },
        );
        return [delta('initial answer'), complete('stop')];
      }
      return [delta('revised answer'), complete('stop')];
    });

    const events = await collectEvents(
      runAgentLoop(
        makeInput({ consumeSteer: () => pending.splice(0) }),
        makeDeps(provider),
      ),
    );

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.messages).toMatchObject([
      { role: 'user', content: 'Do something' },
      { role: 'assistant', content: 'initial answer' },
      { role: 'user', content: '<steer-guidance>\n1. 先检查测试\n2. 再解释根因\n</steer-guidance>' },
    ]);
    expect(events).toContainEqual({
      type: 'steer.consumed',
      items: [
        { id: 'steer-1', text: '先检查测试', createdAt: 1 },
        { id: 'steer-2', text: '再解释根因', createdAt: 2 },
      ],
    });
    expect(events.find((event) => event.type === 'loop.completed')).toMatchObject({ finalText: 'revised answer' });
    expect(provider.requests[1]?.messages.at(-1)).toHaveProperty('provenance', 'steer');
  });

  it('tool 执行期间收到的 Steer 不取消工具，只在工具结束后的模型边界注入', async () => {
    const pending: import('../../../src/agent/types.js').SteerGuidance[] = [];
    let toolCompleted = false;
    const steeringTool = makeTool('read_file', 'read');
    steeringTool.execute = async () => {
      pending.push({ id: 'steer-tool', text: '结合工具结果', createdAt: 3 });
      toolCompleted = true;
      return { ok: true, toolName: 'read_file', data: { ok: true }, meta: { durationMs: 1, timedOut: false } };
    };
    const provider = new FakeProvider([
      [toolCall('read_file'), complete('tool_calls')],
      [delta('done'), complete('stop')],
    ]);

    await collectEvents(
      runAgentLoop(
        makeInput({ consumeSteer: () => pending.splice(0) }),
        makeDeps(provider, makeRegistry([steeringTool])),
      ),
    );

    expect(toolCompleted).toBe(true);
    expect(provider.requests[1]?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: '<steer-guidance>\n1. 结合工具结果\n</steer-guidance>',
    });
    expect(provider.requests[1]?.messages.at(-1)).toHaveProperty('provenance', 'steer');
  });

  it('archive execution gate 在 Provider 后转为 uncertain 时不启动普通工具或下一次 Provider', async () => {
    const execute = vi.fn(async () => ({
      ok: true as const,
      toolName: 'write_file',
      data: 'must not run',
      meta: { durationMs: 1, timedOut: false },
    }));
    const tool = makeTool('write_file', 'write');
    tool.execute = execute;
    const provider = new FakeProvider([
      [
        { type: 'tool.call', call: { id: 'blocked-write', name: 'write_file', argumentsText: '{}' } },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [delta('must not request'), complete('stop')],
    ]);
    let gateCalls = 0;
    const deps = makeDeps(provider, makeRegistry([tool]));
    deps.assertCanExecute = () => {
      gateCalls++;
      if (gateCalls >= 2) throw new ArchiveIoUncertainError();
    };

    const events = await collectEvents(runAgentLoop(makeInput(), deps));

    expect(provider.requests).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(events.find((event) => event.type === 'loop.failed')).toMatchObject({
      error: { code: 'archive_io_uncertain', retryable: false },
    });
  });
});

describe('runAgentLoop - dynamic Skill environment and activation barrier', () => {
  it('applies a shared activation only on the next iteration from the pinned snapshot', async () => {
    const provider = new FakeProvider([
      [fixedToolCall('activate-1', 'activate_skill', '{"name":"commit"}'), complete('tool_calls')],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')]);

    await collectEvents(runAgentLoop(makeInput(), harness.deps));

    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]?.system).not.toContain('commit pinned body');
    expect(provider.requests[0]?.tools?.map(({ name }) => name)).toEqual([
      'read_file',
      'write_file',
      'activate_skill',
    ]);
    expect(provider.requests[1]?.system).toContain('commit pinned body');
    expect(provider.requests[1]?.system).toContain(SKILL_HASH_A);
    expect(provider.requests[1]?.tools?.map(({ name }) => name)).toEqual([
      'read_file',
      'activate_skill',
      'read_skill_resource',
    ]);
  });

  it('injects an internal Skill binding after the paired tool result without serializing it as tool data', async () => {
    const provider = new FakeProvider([
      [fixedToolCall('activate-1', 'activate_skill', '{"name":"commit"}'), complete('tool_calls')],
      [delta('done'), complete('stop')],
    ]);
    const binding: ProviderTextMessage = {
      role: 'user',
      content: '<skill-invocation-binding>current request</skill-invocation-binding>',
      provenance: 'skill-invocation',
      uiText: 'Skill commit',
    };
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')], {
      activationContinuationMessages: [binding],
    });

    const events = await collectEvents(runAgentLoop(makeInput(), harness.deps));
    const messages = provider.requests[1]?.messages ?? [];
    const pairedResult = messages.find((message) => message.role === 'tool');

    expect(messages.at(-1)).toEqual(binding);
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(pairedResult?.content).not.toContain('skill-invocation-binding');
    const resultEvent = events.find((event) => event.type === 'tool_call.result');
    expect(resultEvent).toMatchObject({
      result: { ok: true, data: { name: 'commit', execution: 'shared' } },
    });
    expect(JSON.stringify(resultEvent)).not.toContain('skill-invocation-binding');
  });

  it('executes multiple shared activations serially in model order', async () => {
    const provider = new FakeProvider([
      [
        fixedToolCall('activate-first', 'activate_skill', '{"name":"first"}'),
        fixedToolCall('activate-second', 'activate_skill', '{"name":"second"}'),
        complete('tool_calls'),
      ],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, [
      makeSkill('first', 'shared'),
      makeSkill('second', 'shared', ['write_file']),
    ]);

    const events = await collectEvents(runAgentLoop(makeInput(), harness.deps));

    expect(harness.activationOrder).toEqual(['first', 'second']);
    expect(events.filter(({ type }) => type === 'tool_call.result')).toHaveLength(2);
    expect(provider.requests[1]?.system).toContain('first pinned body');
    expect(provider.requests[1]?.system).toContain('second pinned body');
    expect(provider.requests[1]?.tools?.map(({ name }) => name)).toEqual([
      'read_file',
      'write_file',
      'activate_skill',
      'read_skill_resource',
    ]);
  });

  it.each([
    ['shared plus isolated', [makeSkill('shared-one', 'shared'), makeSkill('isolated-one', 'isolated')]],
    ['multiple isolated', [makeSkill('isolated-one', 'isolated'), makeSkill('isolated-two', 'isolated')]],
  ])('rejects %s atomically before calling any activation handler', async (_label, definitions) => {
    const provider = new FakeProvider([
      [
        fixedToolCall('activate-a', 'activate_skill', `{"name":"${definitions[0]!.name}"}`),
        fixedToolCall('activate-b', 'activate_skill', `{"name":"${definitions[1]!.name}"}`),
        complete('tool_calls'),
      ],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, definitions);

    const events = await collectEvents(runAgentLoop(makeInput(), harness.deps));
    const results = events.filter((event) => event.type === 'tool_call.result');

    expect(harness.activationOrder).toEqual([]);
    expect(results).toHaveLength(2);
    expect(results.every((event) => !event.result.ok && event.result.error.code === 'ambiguous_activation_batch')).toBe(
      true,
    );
    expect(harness.activeShared).toEqual([]);
  });

  it('executes activation but rejects same-response ordinary calls with retryable paired results', async () => {
    const executeWrite = vi.fn(async () => ({
      ok: true as const,
      toolName: 'write_file',
      data: null,
      meta: { durationMs: 0, timedOut: false },
    }));
    const writeTool = makeTool('write_file', 'write');
    writeTool.execute = executeWrite;
    const registry = createStaticRegistry([makeTool('read_file', 'read'), writeTool]);
    const provider = new FakeProvider([
      [
        fixedToolCall('activate-commit', 'activate_skill', '{"name":"commit"}'),
        fixedToolCall('ordinary-write', 'write_file', '{}'),
        complete('tool_calls'),
      ],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')], { registry });

    const events = await collectEvents(runAgentLoop(makeInput(), harness.deps));
    const resultEvents = events.filter((event) => event.type === 'tool_call.result');
    const ordinaryResult = resultEvents.find(({ call }) => call.id === 'ordinary-write');

    expect(executeWrite).not.toHaveBeenCalled();
    expect(ordinaryResult?.result).toMatchObject({
      ok: false,
      error: { code: 'activation_barrier', retryable: true },
    });
    expect(resultEvents).toHaveLength(2);
  });

  it('forwards control handler events while preserving the final tool-result pair', async () => {
    const provider = new FakeProvider([
      [fixedToolCall('activate-stream', 'activate_skill', '{"name":"commit"}'), complete('tool_calls')],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')], {
      streamActivationEvent: true,
    });

    const events = await collectEvents(runAgentLoop(makeInput(), harness.deps));

    expect(events).toContainEqual({ type: 'thinking.delta', delta: 'activating:commit' });
    expect(events.filter((event) => event.type === 'tool_call.result')).toHaveLength(1);
  });

  it('preserves typed control errors in the next Provider tool-result message', async () => {
    const provider = new FakeProvider([
      [fixedToolCall('activate-commit', 'activate_skill', '{"name":"commit"}'), complete('tool_calls')],
      [
        fixedToolCall(
          'read-stale-resource',
          'read_skill_resource',
          '{"name":"commit","path":"references/guide.md","mode":"content"}',
        ),
        complete('tool_calls'),
      ],
      [delta('done'), complete('stop')],
    ]);
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')], {
      readSkillResourceResult: {
        ok: false,
        toolName: 'read_skill_resource',
        error: {
          code: 'stale_skill_resource',
          message: 'Skill resource changed after this run was pinned.',
          retryable: false,
        },
        meta: { durationMs: 0, timedOut: false },
      },
    });

    await collectEvents(runAgentLoop(makeInput(), harness.deps));

    const toolMessage = provider.requests[2]?.messages.find(
      (message) => message.role === 'tool' && message.toolCallId === 'read-stale-resource',
    );
    expect(toolMessage).toMatchObject({
      role: 'tool',
      toolName: 'read_skill_resource',
      isError: true,
    });
    expect(toolMessage?.content).toBe(
      JSON.stringify({
        ok: false,
        error: {
          code: 'stale_skill_resource',
          message: 'Skill resource changed after this run was pinned.',
          retryable: false,
        },
      }),
    );
  });

  it('pairs every sibling after Stop and does not start the remaining handler', async () => {
    const controller = new AbortController();
    const provider = new FakeProvider([
      [
        fixedToolCall('activate-stop', 'activate_skill', '{"name":"first-stop"}'),
        fixedToolCall('activate-later', 'activate_skill', '{"name":"later"}'),
        complete('tool_calls'),
      ],
    ]);
    const harness = makeSkillHarness(
      provider,
      [makeSkill('first-stop', 'shared'), makeSkill('later', 'shared')],
      { signalController: controller },
    );

    const events = await collectEvents(
      runAgentLoop(makeInput({ signal: controller.signal }), harness.deps),
    );
    const results = events.filter((event) => event.type === 'tool_call.result');

    expect(harness.activationOrder).toEqual(['first-stop']);
    expect(results).toHaveLength(2);
    expect(results.find(({ call }) => call.id === 'activate-later')?.result).toMatchObject({
      ok: false,
      error: { code: 'cancelled_by_stop' },
    });
    const completed = events.find((event) => event.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'cancelled' });
    if (completed?.type === 'loop.completed') {
      expect(completed.turnMessages.filter((message) => message.role === 'tool')).toHaveLength(2);
    }
  });

  it('pairs Provider-emitted calls when Stop arrives before tool execution starts', async () => {
    const controller = new AbortController();
    const provider = new FakeProvider(() => {
      controller.abort();
      return [
        fixedToolCall('stopped-read', 'read_file'),
        fixedToolCall('stopped-write', 'write_file'),
        complete('tool_calls'),
      ];
    });
    const harness = makeSkillHarness(provider, [makeSkill('commit', 'shared')]);

    const events = await collectEvents(
      runAgentLoop(makeInput({ signal: controller.signal }), harness.deps),
    );
    const results = events.filter((event) => event.type === 'tool_call.result');

    expect(results).toHaveLength(2);
    expect(
      results.every(
        (event) => !event.result.ok && event.result.error.code === 'cancelled_by_stop',
      ),
    ).toBe(true);
    const completed = events.find((event) => event.type === 'loop.completed');
    expect(completed).toMatchObject({ reason: 'cancelled' });
    if (completed?.type === 'loop.completed') {
      expect(completed.turnMessages.filter((message) => message.role === 'tool')).toHaveLength(2);
    }
  });
});
