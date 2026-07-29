import { describe, expect, it, vi } from 'vitest';

import {
  ACTIVATE_SKILL_TOOL_NAME,
  READ_SKILL_RESOURCE_TOOL_NAME,
  type ControlToolHandlers,
} from '../../../src/agent/ControlToolRegistry.js';
import { createControlToolPort } from '../../../src/agent/ControlToolPort.internal.js';
import type {
  ProviderToolCall,
  ToolExecutionResult,
} from '../../../src/tools/types.js';

interface TestContext {
  readonly runId: string;
}

type TestEvent = { readonly type: 'progress'; readonly text: string };

function success(toolName: string, data: unknown): ToolExecutionResult {
  return {
    ok: true,
    toolName,
    data,
    meta: { durationMs: 0, timedOut: false },
  };
}

function createHandlers() {
  const activateSkill = vi.fn<ControlToolHandlers<TestContext, TestEvent>['activateSkill']>(
    async function* (call, context) {
      yield { type: 'progress', text: `${context.runId}:${call.input.name}` };
      return success(call.name, { activated: call.input.name, callId: call.id });
    },
  );
  const readSkillResource = vi.fn<
    ControlToolHandlers<TestContext, TestEvent>['readSkillResource']
  >(async function* (call) {
    return success(call.name, call.input);
  });

  return { activateSkill, readSkillResource };
}

async function collect<TEvent>(generator: AsyncGenerator<TEvent, ToolExecutionResult>) {
  const events: TEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) {
      return { events, result: next.value };
    }
    events.push(next.value);
  }
}

function call(name: string, argumentsText: string): ProviderToolCall {
  return { id: `call-${name}`, name, argumentsText };
}

describe('ControlToolRegistry', () => {
  it('does not export a control-port construction capability from public modules', async () => {
    const [agentModule, registryModule] = await Promise.all([
      import('../../../src/agent/index.js'),
      import('../../../src/agent/ControlToolRegistry.js'),
    ]);

    expect(agentModule).not.toHaveProperty('createControlToolPort');
    expect(registryModule).not.toHaveProperty('createControlToolPort');
  });

  it('exposes only the two fixed provider declarations with strict schemas', () => {
    const port = createControlToolPort(createHandlers());

    expect(port.getProviderDeclarations()).toEqual([
      {
        name: ACTIVATE_SKILL_TOOL_NAME,
        description: expect.any(String),
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: expect.any(String) },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      {
        name: READ_SKILL_RESOURCE_TOOL_NAME,
        description: expect.any(String),
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: expect.any(String) },
            path: { type: 'string', description: expect.any(String) },
            mode: {
              type: 'string',
              enum: ['content', 'materialize'],
              description: expect.any(String),
            },
          },
          required: ['name', 'path'],
          additionalProperties: false,
        },
      },
    ]);
  });

  it('validates, dispatches through the bound handler, and forwards streamed events', async () => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers);

    const output = await collect(
      port.dispatch(call(ACTIVATE_SKILL_TOOL_NAME, '{"name":"commit"}'), { runId: 'run-1' }),
    );

    expect(output.events).toEqual([{ type: 'progress', text: 'run-1:commit' }]);
    expect(output.result).toMatchObject({
      ok: true,
      toolName: ACTIVATE_SKILL_TOOL_NAME,
      data: { activated: 'commit', callId: 'call-activate_skill' },
    });
    expect(handlers.activateSkill).toHaveBeenCalledOnce();
    expect(handlers.activateSkill.mock.calls[0]?.[0]).toEqual({
      id: 'call-activate_skill',
      name: ACTIVATE_SKILL_TOOL_NAME,
      input: { name: 'commit' },
    });
  });

  it('defaults resource mode to content before invoking the handler', async () => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers);

    const output = await collect(
      port.dispatch(
        call(READ_SKILL_RESOURCE_TOOL_NAME, '{"name":"test","path":"references/a.md"}'),
        { runId: 'run-2' },
      ),
    );

    expect(output.result).toMatchObject({
      ok: true,
      data: { name: 'test', path: 'references/a.md', mode: 'content' },
    });
  });

  it.each([
    ['invalid JSON', ACTIVATE_SKILL_TOOL_NAME, '{bad json'],
    ['additional property', ACTIVATE_SKILL_TOOL_NAME, '{"name":"commit","bypass":true}'],
    ['invalid Skill name', ACTIVATE_SKILL_TOOL_NAME, '{"name":"../commit"}'],
  ])('rejects %s without invoking a handler', async (_label, name, argumentsText) => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers);

    const output = await collect(port.dispatch(call(name, argumentsText), { runId: 'run-3' }));

    expect(output.result).toMatchObject({
      ok: false,
      toolName: name,
      error: { code: 'invalid_arguments' },
    });
    expect(handlers.activateSkill).not.toHaveBeenCalled();
    expect(handlers.readSkillResource).not.toHaveBeenCalled();
  });

  it('returns invalid_resource_mode without invoking the resource handler', async () => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers);

    const output = await collect(
      port.dispatch(
        call(READ_SKILL_RESOURCE_TOOL_NAME, '{"name":"test","path":"a.txt","mode":"execute"}'),
        { runId: 'run-3' },
      ),
    );

    expect(output.result).toMatchObject({
      ok: false,
      toolName: READ_SKILL_RESOURCE_TOOL_NAME,
      error: { code: 'invalid_resource_mode', retryable: true },
    });
    expect(handlers.readSkillResource).not.toHaveBeenCalled();
  });

  it('returns unknown_tool for names outside the fixed control plane', async () => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers);

    const output = await collect(port.dispatch(call('pretend_control', '{}'), { runId: 'run-4' }));

    expect(output.result).toMatchObject({
      ok: false,
      toolName: 'pretend_control',
      error: { code: 'unknown_tool', retryable: false },
    });
  });

  it('keeps disabled reserved names inside the control boundary without declaring them', async () => {
    const handlers = createHandlers();
    const port = createControlToolPort(handlers, {
      enabledTools: [READ_SKILL_RESOURCE_TOOL_NAME],
    });

    expect(port.getProviderDeclarations().map(({ name }) => name)).toEqual([
      READ_SKILL_RESOURCE_TOOL_NAME,
    ]);
    expect(port.isControlTool(ACTIVATE_SKILL_TOOL_NAME)).toBe(true);

    const output = await collect(
      port.dispatch(call(ACTIVATE_SKILL_TOOL_NAME, '{"name":"commit"}'), { runId: 'run-4b' }),
    );
    expect(output.result).toMatchObject({
      ok: false,
      toolName: ACTIVATE_SKILL_TOOL_NAME,
      error: { code: 'unknown_tool' },
    });
    expect(handlers.activateSkill).not.toHaveBeenCalled();
  });

  it('is an opaque frozen port without registration or ordinary execution capabilities', () => {
    const port = createControlToolPort(createHandlers());
    const exposed = port as unknown as Record<string, unknown>;

    expect(Object.isFrozen(port)).toBe(true);
    expect(exposed.register).toBeUndefined();
    expect(exposed.constructorCapability).toBeUndefined();
    expect(exposed.get).toBeUndefined();
    expect(exposed.execute).toBeUndefined();
    expect(port.isControlTool(ACTIVATE_SKILL_TOOL_NAME)).toBe(true);
    expect(port.isControlTool('read_file')).toBe(false);
    expect(Object.isFrozen(port.getProviderDeclarations())).toBe(true);
    expect(Object.isFrozen(port.getProviderDeclarations()[0]?.inputSchema)).toBe(true);
  });

  it('normalizes handler exceptions into a paired tool_internal_error result', async () => {
    const handlers = createHandlers();
    handlers.activateSkill.mockImplementation(async function* () {
      throw new Error('handler failed');
    });
    const port = createControlToolPort(handlers);

    const output = await collect(
      port.dispatch(call(ACTIVATE_SKILL_TOOL_NAME, '{"name":"commit"}'), { runId: 'run-5' }),
    );

    expect(output.result).toMatchObject({
      ok: false,
      toolName: ACTIVATE_SKILL_TOOL_NAME,
      error: { code: 'tool_internal_error', message: 'handler failed' },
    });
  });
});
