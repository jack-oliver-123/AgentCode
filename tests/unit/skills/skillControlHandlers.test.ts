import { describe, expect, it, vi } from 'vitest';

import { createControlToolPort } from '../../../src/agent/ControlToolPort.internal.js';
import type { AgentControlDispatchContext, AgentLoopEvent, SkillRunEvent } from '../../../src/agent/types.js';
import { SkillSessionRuntime } from '../../../src/app/skills/SkillSessionRuntime.js';
import type { SkillPrivateStore } from '../../../src/app/skills/SkillPrivateStore.js';
import type { SkillResourceReadResult } from '../../../src/app/skills/SkillPackageReader.js';
import type {
  SkillRunControllerPort,
  SkillRunControllerRequest,
  SkillRunControllerResult,
} from '../../../src/app/skills/SkillRunController.js';
import { createSkillControlHandlers } from '../../../src/app/skills/skillControlHandlers.js';
import type { SkillCatalogSnapshot, SkillDefinition, SkillPackageSnapshot } from '../../../src/app/skills/types.js';
import type { SessionArchiveActivity } from '../../../src/session/archiveSchema.js';
import type { SessionArchivePort } from '../../../src/session/SessionArchive.js';
import type { ChatMessage, ProviderTextMessage } from '../../../src/providers/types.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ProviderToolCall, ToolDefinition, ToolExecutionResult } from '../../../src/tools/types.js';

const HASH = 'a'.repeat(64);

describe('skillControlHandlers', () => {
  it('激活 shared Skill，并允许 Agent mode 与 visible-tools 交集为空', async () => {
    const definition = makeDefinition('commit', { visibleTools: ['write_file'] });
    const harness = await createHarness([definition], 'plan');

    const output = await dispatch(harness, 'activate_skill', '{"name":"commit"}');

    expect(output).toMatchObject({
      ok: true,
      data: { status: 'activated', name: 'commit', packageHash: HASH },
    });
    expect(harness.runtime.snapshot.activeShared).toHaveLength(1);
  });

  it('将当前非 steer 用户请求作为 shared Skill 的结构化调用绑定', async () => {
    const harness = await createHarness([makeDefinition('commit')]);
    const messages: ChatMessage[] = [
      { role: 'user', content: 'previous request' },
      { role: 'user', content: 'current request' },
      { role: 'user', content: 'late steer', provenance: 'steer' },
    ];

    const output = await dispatch(
      harness,
      'activate_skill',
      '{"name":"commit"}',
      messages,
    ) as ToolExecutionResult & { readonly continuationMessages?: readonly ProviderTextMessage[] };

    expect(output.continuationMessages).toEqual([
      expect.objectContaining({
        role: 'user',
        provenance: 'skill-invocation',
        uiText: 'Skill commit',
        content: expect.stringContaining('"arguments":"current request"'),
      }),
    ]);
    expect(output.continuationMessages?.[0]?.content).toContain(
      '"positional":[null,null,null,null,null,null,null,null,null,null]',
    );
    expect(output.continuationMessages?.[0]?.content).not.toContain('late steer');
  });

  it('对 active pinned package 读取 UTF-8 resource，并返回 hash provenance', async () => {
    const definition = makeDefinition('docs', {
      resources: [{ path: 'references/a.md', type: 'file', size: 5, sha256: HASH }],
    });
    const harness = await createHarness([definition]);
    await dispatch(harness, 'activate_skill', '{"name":"docs"}');

    const output = await dispatch(
      harness,
      'read_skill_resource',
      '{"name":"docs","path":"references/a.md","mode":"content"}',
    );

    expect(output).toMatchObject({
      ok: true,
      data: {
        kind: 'content',
        content: 'hello',
        encoding: 'utf-8',
        size: 5,
        resourceHash: HASH,
        packageHash: HASH,
      },
    });
  });

  it('requires materialization for valid UTF-8 containing binary control bytes', async () => {
    const definition = makeDefinition('docs', {
      resources: [{ path: 'references/a.md', type: 'file', size: 3, sha256: HASH }],
    });
    const harness = await createHarness([definition], 'default', {
      resourceResult: {
        ok: true,
        buffer: Buffer.from([0, 1, 2]),
        size: 3,
        resourceHash: HASH,
        packageHash: HASH,
      },
    });
    await dispatch(harness, 'activate_skill', '{"name":"docs"}');

    const output = await dispatch(
      harness,
      'read_skill_resource',
      '{"name":"docs","path":"references/a.md","mode":"content"}',
    );

    expect(output).toMatchObject({
      ok: false,
      error: { code: 'materialization_required', retryable: false },
    });
  });

  it.each(['stale_skill_resource', 'skill_resource_not_found', 'invalid_resource_path'])(
    'preserves typed reader error %s while materializing',
    async (code) => {
      const definition = makeDefinition('docs', {
        resources: [{ path: 'references/a.md', type: 'file', size: 5, sha256: HASH }],
      });
      const privateStore = {
        materialize: vi.fn(async () => {
          throw {
            resourceError: { code, message: `typed ${code}`, retryable: false },
          };
        }),
      } as unknown as SkillPrivateStore;
      const harness = await createHarness([definition], 'default', { privateStore });
      await dispatch(harness, 'activate_skill', '{"name":"docs"}');

      const output = await dispatch(
        harness,
        'read_skill_resource',
        '{"name":"docs","path":"references/a.md","mode":"materialize"}',
      );

      expect(output).toMatchObject({
        ok: false,
        error: { code, message: `typed ${code}`, retryable: false },
      });
    },
  );

  it.each([
    ['unknown activation', 'activate_skill', '{"name":"missing"}', 'skill_not_found'],
    ['inactive resource', 'read_skill_resource', '{"name":"docs","path":"a.md"}', 'skill_not_active'],
  ])('返回 typed error: %s', async (_label, name, args, code) => {
    const harness = await createHarness([makeDefinition('docs')]);

    const output = await dispatch(harness, name, args);

    expect(output).toMatchObject({ ok: false, error: { code } });
  });

  it('通过 runtime control port 流式运行 isolated Skill，并在父结果前提交 started 与 terminal', async () => {
    const definition = makeDefinition('test', { execution: 'isolated' });
    const catalog = createCatalog([definition]);
    const activities: SessionArchiveActivity[] = [];
    const archive: SessionArchivePort = {
      append: async () => undefined,
      appendActivity: async (activity) => {
        activities.push(activity);
        return { status: 'committed' as const };
      },
      reconcile: async () => ({ status: 'committed' as const }),
      assertReady: () => undefined,
      state: 'ready',
    };
    const run = vi.fn((request: SkillRunControllerRequest) => completedChildRun(request));
    const runtime = new SkillSessionRuntime({
      sessionId: 'session-1',
      archive,
      getCatalogSnapshot: () => catalog,
      skillRunController: { run } satisfies SkillRunControllerPort,
      now: () => 10,
    });
    await runtime.beginTopLevelRun({
      runId: 'run-1',
      catalog,
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry([tool('read_file')]),
      modelContextTokens: 128_000,
    });
    const environment = runtime.resolveEnvironment({
      runId: 'run-1',
      iteration: 1,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
    const consumeSteer = vi.fn(() => []);
    const generator = runtime.controlToolPort.dispatch(
      { id: 'call-1', name: 'activate_skill', argumentsText: '{"name":"test"}' },
      {
        environment,
        messages: [{ role: 'user', content: 'parent request' }],
        consumeSteer,
      },
    );

    const first = await generator.next();
    if (first.done) throw new Error('Expected isolated child events.');
    expect(first).toMatchObject({ done: false, value: { type: 'skill.run.started' } });
    expect(runtime.snapshot.activeChild).toMatchObject({ name: 'test', packageHash: HASH });

    const events: AgentLoopEvent[] = [first.value];
    let result: ToolExecutionResult | undefined;
    while (true) {
      const next = await generator.next();
      if (next.done) {
        result = next.value;
        break;
      }
      events.push(next.value);
    }

    expect(events.map((event) => event.type)).toEqual([
      'skill.run.started',
      'skill.run.thinking',
      'skill.run.completed',
    ]);
    expect(result).toMatchObject({ ok: true, data: { status: 'completed', summary: 'child summary' } });
    expect(activities.map(({ type }) => type)).toEqual(['skill.run.started', 'skill.run.completed']);
    expect(runtime.snapshot.activeChild).toBeUndefined();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      parentMessages: [{ role: 'user', content: 'parent request' }],
      invocation: expect.objectContaining({
        role: 'user',
        provenance: 'skill-invocation',
        content: expect.stringContaining('"arguments":"parent request"'),
      }),
      consumeSteer,
    }));
  });

  it('retries an uncommitted model child terminal without executing the child twice', async () => {
    const definition = makeDefinition('test', { execution: 'isolated' });
    const catalog = createCatalog([definition]);
    const statuses = ['committed', 'not_committed', 'not_committed', 'committed'] as const;
    let statusIndex = 0;
    const activities: SessionArchiveActivity[] = [];
    const archive: SessionArchivePort = {
      append: async () => undefined,
      appendActivity: vi.fn(async (activity) => {
        activities.push(structuredClone(activity));
        return { status: statuses[statusIndex++] ?? 'committed' };
      }),
      reconcile: async () => ({ status: 'committed' as const }),
      assertReady: () => undefined,
      state: 'ready',
    };
    const run = vi.fn((request: SkillRunControllerRequest) => completedChildRun(request));
    const runtime = new SkillSessionRuntime({
      sessionId: 'session-1',
      archive,
      getCatalogSnapshot: () => catalog,
      skillRunController: { run },
      now: vi.fn().mockReturnValueOnce(10).mockReturnValue(20),
    });
    await runtime.beginTopLevelRun({
      runId: 'run-1',
      catalog,
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry([tool('read_file')]),
      modelContextTokens: 128_000,
    });
    const environment = runtime.resolveEnvironment({
      runId: 'run-1',
      iteration: 1,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
    const firstCall = { id: 'first-call', name: 'activate_skill', argumentsText: '{"name":"test"}' } as const;
    const retryCall = { id: 'provider-generated-retry', name: 'activate_skill', argumentsText: '{"name":"test"}' } as const;
    const context = { environment, messages: [{ role: 'user' as const, content: 'parent request' }] };

    const first = await collectControlDispatch(runtime.controlToolPort.dispatch(firstCall, context));
    const second = await collectControlDispatch(runtime.controlToolPort.dispatch(retryCall, context));

    expect(first.result).toMatchObject({
      ok: false,
      error: { code: 'skill_persistence_not_committed', retryable: true },
    });
    expect(second.result).toMatchObject({ ok: true, data: { status: 'completed' } });
    expect(run).toHaveBeenCalledOnce();
    expect(activities.map(({ type }) => type)).toEqual([
      'skill.run.started',
      'skill.run.completed',
      'skill.run.completed',
      'skill.run.completed',
    ]);
    expect(activities[2]).toEqual(activities[1]);
    expect(activities[3]).toEqual(activities[1]);
  });

  it('不会把上一顶层请求未提交的 isolated 结果返回给新请求', async () => {
    const definition = makeDefinition('test', { execution: 'isolated' });
    const catalog = createCatalog([definition]);
    const statuses = ['committed', 'not_committed', 'not_committed'] as const;
    let statusIndex = 0;
    const archive: SessionArchivePort = {
      append: async () => undefined,
      appendActivity: vi.fn(async () => ({ status: statuses[statusIndex++] ?? 'committed' })),
      reconcile: async () => ({ status: 'committed' as const }),
      assertReady: () => undefined,
      state: 'ready',
    };
    const run = vi.fn((request: SkillRunControllerRequest) => {
      const currentRequest = [...request.parentMessages]
        .reverse()
        .find((message) => message.role === 'user' && message.provenance === undefined);
      return completedChildRun(request, `summary for ${currentRequest?.content ?? 'missing request'}`);
    });
    const runtime = new SkillSessionRuntime({
      sessionId: 'session-1',
      archive,
      getCatalogSnapshot: () => catalog,
      skillRunController: { run },
      now: () => 10,
    });
    await runtime.beginTopLevelRun({
      runId: 'run-1',
      catalog,
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry([tool('read_file')]),
      modelContextTokens: 128_000,
    });
    const firstEnvironment = runtime.resolveEnvironment({
      runId: 'run-1',
      iteration: 1,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
    const first = await collectControlDispatch(runtime.controlToolPort.dispatch(
      { id: 'call-1', name: 'activate_skill', argumentsText: '{"name":"test"}' },
      { environment: firstEnvironment, messages: [{ role: 'user', content: 'first request' }] },
    ));
    runtime.endTopLevelRun('run-1');
    await runtime.beginTopLevelRun({
      runId: 'run-2',
      catalog,
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry([tool('read_file')]),
      modelContextTokens: 128_000,
    });
    const secondEnvironment = runtime.resolveEnvironment({
      runId: 'run-2',
      iteration: 1,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
    const second = await collectControlDispatch(runtime.controlToolPort.dispatch(
      { id: 'call-2', name: 'activate_skill', argumentsText: '{"name":"test"}' },
      { environment: secondEnvironment, messages: [{ role: 'user', content: 'second request' }] },
    ));

    expect(first.result).toMatchObject({
      ok: false,
      error: { code: 'skill_persistence_not_committed', retryable: true },
    });
    expect(second.result).toMatchObject({
      ok: true,
      data: { status: 'completed', summary: 'summary for second request' },
    });
    expect(JSON.stringify(second.result)).not.toContain('summary for first request');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]?.[0].skillRunId).not.toBe(run.mock.calls[1]?.[0].skillRunId);
  });
});

async function* completedChildRun(
  request: SkillRunControllerRequest,
  summary = 'child summary',
): AsyncGenerator<SkillRunEvent, SkillRunControllerResult, undefined> {
  const childArchiveRef = `archive/${request.skillRunId}.jsonl`;
  yield {
    type: 'skill.run.started',
    skillRunId: request.skillRunId,
    name: request.definition.name,
    packageHash: request.definition.packageHash,
  };
  yield { type: 'skill.run.thinking', skillRunId: request.skillRunId, delta: 'working' };
  const activity = {
    type: 'skill.run.completed' as const,
    recordId: `terminal-${request.skillRunId}`,
    name: request.definition.name,
    sourceId: request.definition.source.sourceId,
    packageHash: request.definition.packageHash,
    skillRunId: request.skillRunId,
    childArchiveRef,
    summary,
    fallback: false,
    createdAt: 11,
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

async function createHarness(
  definitions: readonly SkillDefinition[],
  mode: 'default' | 'plan' = 'default',
  options: {
    readonly resourceResult?: SkillResourceReadResult;
    readonly privateStore?: SkillPrivateStore;
  } = {},
) {
  const catalog = createCatalog(definitions);
  const archive: SessionArchivePort = {
    append: async () => undefined,
    appendActivity: async (_activity: SessionArchiveActivity) => ({ status: 'committed' as const }),
    reconcile: async () => ({ status: 'committed' as const }),
    assertReady: () => undefined,
    state: 'ready',
  };
  const packageReader = {
    inspectPackage: async () => ({ ok: false as const, diagnostics: [] }),
    readPackage: async () => ({ ok: false as const, diagnostics: [] }),
    readResource: async (_snapshot: SkillPackageSnapshot, path: string) =>
      options.resourceResult ?? (path === 'references/a.md'
        ? { ok: true as const, buffer: Buffer.from('hello'), size: 5, resourceHash: HASH, packageHash: HASH }
        : {
            ok: false as const,
            error: { code: 'skill_resource_not_found', message: 'missing', retryable: false },
          }),
  };
  const runtime = new SkillSessionRuntime({
    sessionId: 'session-1',
    archive,
    getCatalogSnapshot: () => catalog,
    packageReader,
    ...(options.privateStore === undefined ? {} : { privateStore: options.privateStore }),
    now: () => 1,
  });
  const registry = createStaticRegistry([tool('read_file'), tool('write_file')]);
  const snapshot = await runtime.beginTopLevelRun({
    runId: 'run-1',
    catalog,
    mode,
    ordinaryToolRegistry: registry,
    modelContextTokens: 128_000,
  });
  const port = createControlToolPort<AgentControlDispatchContext, AgentLoopEvent>(
    createSkillControlHandlers({ runtime }),
  );
  const environment = runtime.resolveEnvironment({
    runId: 'run-1',
    iteration: 1,
    model: 'test-model',
    modelContextTokens: 128_000,
    systemPromptInput: {},
  });
  expect(snapshot.snapshotId).toBe('run-1');
  return { runtime, port, environment };
}

async function dispatch(
  harness: Awaited<ReturnType<typeof createHarness>>,
  name: string,
  argumentsText: string,
  messages: readonly ChatMessage[] = [{ role: 'user', content: 'current request' }],
): Promise<ToolExecutionResult> {
  const call: ProviderToolCall = { id: `call-${name}-${argumentsText}`, name, argumentsText };
  const generator = harness.port.dispatch(call, { environment: harness.environment, messages });
  while (true) {
    const next = await generator.next();
    if (next.done) return next.value;
  }
}

async function collectControlDispatch(
  generator: AsyncGenerator<AgentLoopEvent, ToolExecutionResult>,
): Promise<{ events: AgentLoopEvent[]; result: ToolExecutionResult }> {
  const events: AgentLoopEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

function makeDefinition(name: string, overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name,
    description: name,
    body: `${name} body`,
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: 'shared',
    visibleTools: ['read_file'],
    history: 'none',
    placeholders: [],
    source: {
      scope: 'project-agentcode',
      sourceId: `project-agentcode:${name}:${name}`,
      relativePackagePath: name,
      label: 'project',
    },
    definitionHash: HASH,
    packageHash: HASH,
    resources: [],
    ...overrides,
  };
}

function createCatalog(definitions: readonly SkillDefinition[]): SkillCatalogSnapshot {
  return {
    generation: 1,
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

function tool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: name === 'write_file' ? 'write' : 'read',
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({ ok: true, toolName: name, data: null, meta: { durationMs: 0, timedOut: false } }),
  };
}
