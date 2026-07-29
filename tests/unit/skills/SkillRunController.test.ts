import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SkillRunController,
  type SkillRunArchivePort,
  type SkillRunControllerRequest,
  type SkillRunControllerResult,
} from '../../../src/app/skills/SkillRunController.js';
import { SkillRunArchive } from '../../../src/app/skills/SkillRunArchive.js';
import type { SkillDefinition } from '../../../src/app/skills/types.js';
import type { SkillRunEvent } from '../../../src/agent/types.js';
import type { AgentConfig } from '../../../src/config/schema.js';
import { OpenAIProvider } from '../../../src/providers/openai/OpenAIProvider.js';
import type { ChatModelProvider } from '../../../src/providers/types.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ToolDefinition, ToolExecutionContext } from '../../../src/tools/types.js';
import { FakeProvider } from '../../helpers/FakeProvider.js';
import { createMockSseServer } from '../../helpers/createMockSseServer.js';

const HASH = 'a'.repeat(64);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('SkillRunController', () => {
  it('使用同一 Provider、默认 model、独立 context 和 isolated exact tool whitelist', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'child answer' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = await createController(provider);

    const output = await collect(controller.run(request(definition('test'))));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'child answer', fallback: false });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toMatchObject({ model: 'gpt-4o-mini' });
    expect(provider.requests[0]?.system).toContain('test body');
    expect(provider.requests[0]?.tools?.map(({ name }) => name)).toEqual([
      'read_file',
      'activate_skill',
      'read_skill_resource',
    ]);
    expect(provider.requests[0]?.messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'bound invocation' }),
    ]);
    expect(output.events.map(({ type }) => type)).toEqual(
      expect.arrayContaining([
        'skill.run.started',
        'skill.run.history',
        'skill.run.iteration',
        'skill.run.text',
        'skill.run.completed',
      ]),
    );
    expect(output.events).toContainEqual({
      type: 'skill.run.text',
      skillRunId: 'child-1',
      delta: 'child answer',
    });
  });

  it('显式未知 Skill model 在 workspace/history/Provider 前失败', async () => {
    const provider = new FakeProvider([{ type: 'response.complete' }]);
    const createArchive = vi.fn();
    const controller = await createController(provider, { createArchive });

    const output = await collect(controller.run(request(definition('test', { model: 'unknown-model' }))));

    expect(output.result).toMatchObject({ status: 'failed', code: 'unsupported_skill_model' });
    expect(provider.requests).toEqual([]);
    expect(createArchive).not.toHaveBeenCalled();
  });

  it('Provider operation admission 失败时真实 Provider 调用次数为 0', async () => {
    const provider = new FakeProvider([{ type: 'content.delta', delta: 'must not run' }]);
    const archive = archiveHarness([false]);
    const controller = await createController(provider, { createArchive: async () => archive });

    const output = await collect(controller.run(request(definition('test'))));

    expect(output.result).toMatchObject({ status: 'failed', code: 'archive_limit' });
    expect(output.result).toMatchObject({
      activity: { type: 'skill.run.failed', reason: expect.stringContaining('archive capacity') },
    });
    expect(provider.requests).toEqual([]);
    expect(archive.finish).toHaveBeenCalledTimes(0);
  });

  it('工具 operation admission 失败时不执行已声明工具副作用', async () => {
    const execute = vi.fn(async () => ({
      ok: true as const,
      toolName: 'read_file',
      data: 'secret result',
      meta: { durationMs: 0, timedOut: false },
    }));
    const provider = new FakeProvider([
      [
        { type: 'tool.call', call: { id: 'tool-1', name: 'read_file', argumentsText: '{}' } },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
    ]);
    const archive = archiveHarness([true, false]);
    const controller = await createController(provider, {
      createArchive: async () => archive,
      tools: [tool('read_file', execute), tool('write_file')],
    });

    const output = await collect(controller.run(request(definition('test'))));

    expect(execute).not.toHaveBeenCalled();
    expect(output.result).toMatchObject({ status: 'failed', code: 'archive_limit' });
  });

  it('maps an operation handle close failure to archive_io_uncertain instead of archive_limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-close-failure-'));
    roots.push(root);
    const writes = new WeakMap<object, number>();
    const archive = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'child-1',
      platform: 'posix',
      io: {
        write: async (handle, buffer, offset, length, position) => {
          writes.set(handle, (writes.get(handle) ?? 0) + 1);
          return handle.write(buffer, offset, length, position);
        },
        close: async (handle) => {
          const reportFailure = (writes.get(handle) ?? 0) > 1;
          await handle.close();
          if (reportFailure) throw new Error('close outcome is uncertain');
        },
      },
    });
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'child answer' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = await createController(provider, { createArchive: async () => archive });

    await expect(collect(controller.run(request(definition('test'))))).rejects.toMatchObject({
      publicError: { code: 'archive_io_uncertain' },
    });
    expect(archive.state).toBe('archive_io_uncertain');
  });

  it('长结果执行一次 no-tools summary，并在摘要失败时做 Unicode 安全 fallback', async () => {
    const long = '🙂'.repeat(3_000);
    const provider = new FakeProvider([
      [
        { type: 'content.delta', delta: long },
        { type: 'response.complete' },
      ],
      [
        { type: 'response.error', error: { code: 'provider_error', message: 'summary failed', retryable: false } },
      ],
    ]);
    const controller = await createController(provider, { resultTokenEstimator: (text) => text.length });

    const output = await collect(controller.run(request(definition('test'))));

    expect(output.events.some(({ type }) => type === 'skill.run.summarizing')).toBe(true);
    expect(output.result).toMatchObject({ status: 'completed', fallback: true });
    if (output.result.status === 'completed') {
      expect(output.result.summary.length).toBeLessThan(long.length);
      expect(output.result.summary.endsWith('\uFFFD')).toBe(false);
    }
    expect(provider.requests[1]).toMatchObject({ tools: [], toolChoice: 'none' });
  });

  it('在调用结果摘要 Provider 前限制 child finalText 的输入预算', async () => {
    const long = 'x'.repeat(1_000);
    const provider = new FakeProvider([
      [
        { type: 'content.delta', delta: long },
        { type: 'response.complete' },
      ],
      [
        { type: 'content.delta', delta: 'ok' },
        { type: 'response.complete' },
      ],
    ]);
    const controller = await createController(provider, {
      mainContextWindowTokens: 1_000,
      resultTokenEstimator: (text) => text.length,
    });

    const output = await collect(controller.run(request(definition('test'))));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'ok', fallback: false });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.messages).toEqual([
      { role: 'user', content: 'x'.repeat(500) },
    ]);
  });

  it('settles as stopped when Stop aborts the child result summary', async () => {
    const abort = new AbortController();
    const long = 'result '.repeat(1_000);
    const provider = new FakeProvider((_request, callIndex) => {
      if (callIndex === 0) {
        return [
          { type: 'content.delta', delta: long },
          { type: 'response.complete' },
        ];
      }
      abort.abort();
      return [];
    });
    const controller = await createController(provider, { resultTokenEstimator: (text) => text.length });

    const output = await collect(
      controller.run(request(definition('test'), { signal: abort.signal })),
    );

    expect(provider.requests).toHaveLength(2);
    expect(output.result).toMatchObject({ status: 'stopped' });
    expect(output.events.at(-1)?.type).toBe('skill.run.stopped');
    expect(output.events.some(({ type }) => type === 'skill.run.completed')).toBe(false);
  });

  it('settles a stalled real HTTP child stream immediately after Stop', async () => {
    const server = await createMockSseServer({
      chunks: ['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'],
      end: false,
    });
    try {
      const provider = new OpenAIProvider({
        config: openAIConfig(`${server.url}/v1`),
      });
      const controller = await createController(provider, {
        createArchive: async () => archiveHarness([true]),
      });
      const abort = new AbortController();
      const generator = controller.run(request(definition('test'), { signal: abort.signal }));
      const events: SkillRunEvent[] = [];
      let result: SkillRunControllerResult | undefined;

      while (result === undefined) {
        const next = await generator.next();
        if (next.done) {
          result = next.value;
          break;
        }
        events.push(next.value);
        if (next.value.type === 'skill.run.text') abort.abort();
      }

      expect(result).toMatchObject({ status: 'stopped' });
      expect(events.at(-1)?.type).toBe('skill.run.stopped');
    } finally {
      await server.close();
    }
  }, 5_000);

  it.skipIf(process.platform !== 'win32')('settles Stop with a real Windows child archive', async () => {
    const server = await createMockSseServer({
      chunks: ['data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'],
      end: false,
    });
    try {
      const provider = new OpenAIProvider({ config: openAIConfig(`${server.url}/v1`) });
      const controller = await createController(provider, { archivePlatform: 'win32' });
      const abort = new AbortController();
      const generator = controller.run(request(definition('test'), { signal: abort.signal }));
      let result: SkillRunControllerResult | undefined;
      let stopStartedAt: number | undefined;

      while (result === undefined) {
        const next = await generator.next();
        if (next.done) {
          result = next.value;
        } else if (next.value.type === 'skill.run.text') {
          stopStartedAt = Date.now();
          abort.abort();
        }
      }

      expect(result).toMatchObject({ status: 'stopped' });
      expect(stopStartedAt).toBeDefined();
    } finally {
      await server.close();
    }
  }, 60_000);

  it.skipIf(process.platform !== 'win32')(
    'continues a queued child tool loop after a previous Windows child was stopped',
    async () => {
      const provider = new FakeProvider([
        [
          { type: 'content.delta', delta: 'partial stopped child' },
          { type: 'response.complete', finishReason: 'stop' },
        ],
        [
          { type: 'tool.call', call: { id: 'queued-tool', name: 'read_file', argumentsText: '{}' } },
          { type: 'response.complete', finishReason: 'tool_calls' },
        ],
        [
          { type: 'content.delta', delta: 'queued child completed' },
          { type: 'response.complete', finishReason: 'stop' },
        ],
      ]);
      const controller = await createController(provider, { archivePlatform: 'win32' });
      const abort = new AbortController();
      const stopped = controller.run(request(definition('test'), {
        skillRunId: 'stopped-child',
        signal: abort.signal,
      }));

      while (true) {
        const next = await stopped.next();
        if (next.done) {
          expect(next.value).toMatchObject({ status: 'stopped' });
          break;
        }
        if (next.value.type === 'skill.run.text') abort.abort();
      }

      const queued = await collect(controller.run(request(definition('test'), { skillRunId: 'queued-child' })));

      expect(queued.result).toMatchObject({ status: 'completed', summary: 'queued child completed' });
      expect(provider.requests).toHaveLength(3);
      expect(provider.requests[2]?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'tool', toolCallId: 'queued-tool' }),
      ]));
    },
    120_000,
  );

  it('Stop 在 child 启动前生成 stopped terminal 且不调用 Provider', async () => {
    const provider = new FakeProvider([{ type: 'response.complete' }]);
    const controller = await createController(provider);
    const abort = new AbortController();
    abort.abort();

    const output = await collect(controller.run(request(definition('test'), { signal: abort.signal })));

    expect(output.result).toMatchObject({ status: 'stopped' });
    expect(provider.requests).toEqual([]);
    expect(output.events.at(-1)?.type).toBe('skill.run.stopped');
  });

  it('连续 child run 使用不同 archive，不复用上次 context 或 operation state', async () => {
    const provider = new FakeProvider([
      [{ type: 'content.delta', delta: 'one' }, { type: 'response.complete' }],
      [{ type: 'content.delta', delta: 'two' }, { type: 'response.complete' }],
    ]);
    const controller = await createController(provider);

    const first = await collect(controller.run(request(definition('test'), { skillRunId: 'child-1' })));
    const second = await collect(controller.run(request(definition('test'), { skillRunId: 'child-2' })));

    expect(first.result).toMatchObject({ status: 'completed', summary: 'one', childArchiveRef: 'archive/child-1.jsonl' });
    expect(second.result).toMatchObject({ status: 'completed', summary: 'two', childArchiveRef: 'archive/child-2.jsonl' });
    expect(provider.requests[1]?.messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'bound invocation' }),
    ]);
  }, 15_000);

  it('recovers a durable terminal on explicit resume without invoking Provider twice', async () => {
    const provider = new FakeProvider([
      [{ type: 'content.delta', delta: 'only once' }, { type: 'response.complete' }],
    ]);
    const controller = await createController(provider);
    const original = request(definition('test'), { skillRunId: 'recover-terminal' });

    const first = await collect(controller.run(original));
    const resumed = await collect(controller.run({
      ...original,
      resume: true,
    } as SkillRunControllerRequest & { readonly resume: true }));

    expect(first.result).toMatchObject({ status: 'completed', summary: 'only once' });
    expect(resumed.result).toMatchObject({ status: 'completed', summary: 'only once' });
    expect(provider.requests).toHaveLength(1);
    expect(resumed.events).toEqual([
      expect.objectContaining({ type: 'skill.run.completed', skillRunId: 'recover-terminal' }),
    ]);
  });

  it('replays an interrupted child only after explicit resume and records the boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-run-resume-'));
    roots.push(root);
    const skill = definition('test');
    const skillRunId = 'recover-interrupted';
    const interrupted = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId,
      platform: 'posix',
    });
    await interrupted.append({
      type: 'started',
      skillRunId,
      name: skill.name,
      sourceId: skill.source.sourceId,
      packageHash: skill.packageHash,
      at: 1,
    });
    const provider = new FakeProvider([
      [{ type: 'content.delta', delta: 'resumed result' }, { type: 'response.complete' }],
    ]);
    const controller = await createController(provider, {
      createArchive: async () => SkillRunArchive.open({
        workspaceRoot: root,
        skillRunId,
        platform: 'posix',
        resume: true,
      }),
    });

    const output = await collect(controller.run({
      ...request(skill, { skillRunId }),
      resume: true,
    }));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'resumed result' });
    expect(provider.requests).toHaveLength(1);
    const records = (await readFile(interrupted.filePath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    expect(records.filter(({ type }) => type === 'started')).toHaveLength(1);
    expect(records.some(({ type }) => type === 'resumed')).toBe(true);
    expect(records.at(-1)?.type).toBe('completed');
  });

  it('child activate_skill 拒绝嵌套执行，并把配对错误留在 child context', async () => {
    const provider = new FakeProvider([
      [
        { type: 'tool.call', call: { id: 'nested-1', name: 'activate_skill', argumentsText: '{"name":"other"}' } },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'handled nested rejection' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = await createController(provider);

    const output = await collect(controller.run(request(definition('test'))));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'handled nested rejection' });
    expect(provider.requests[1]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: 'tool',
        toolCallId: 'nested-1',
        content: expect.stringContaining('Nested Skill activation is not supported'),
      }),
    ]));
  });

  it('child read_skill_resource 只调用当前 pinned Skill 的资源服务', async () => {
    const provider = new FakeProvider([
      [
        {
          type: 'tool.call',
          call: {
            id: 'resource-1',
            name: 'read_skill_resource',
            argumentsText: '{"name":"test","path":"references/a.md","mode":"content"}',
          },
        },
        { type: 'response.complete', finishReason: 'tool_calls' },
      ],
      [
        { type: 'content.delta', delta: 'used pinned resource' },
        { type: 'response.complete', finishReason: 'stop' },
      ],
    ]);
    const controller = await createController(provider);
    const readSkillResource = vi.fn(async () => ({
      ok: true as const,
      data: {
        kind: 'content',
        content: 'pinned',
        resourceHash: HASH,
        packageHash: HASH,
      },
    }));

    const output = await collect(controller.run(request(definition('test'), { readSkillResource })));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'used pinned resource' });
    expect(readSkillResource).toHaveBeenCalledWith(expect.objectContaining({
      path: 'references/a.md',
      mode: 'content',
    }));
    expect(provider.requests[1]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', content: expect.stringContaining(HASH) }),
    ]));
  });

  it('active child 在首个 Provider 请求前消费父运行 Steer sink', async () => {
    const provider = new FakeProvider([
      { type: 'content.delta', delta: 'steered child' },
      { type: 'response.complete', finishReason: 'stop' },
    ]);
    const controller = await createController(provider);
    const consumeSteer = vi
      .fn()
      .mockReturnValueOnce([{ id: 'steer-1', text: 'focus child', createdAt: 1 }])
      .mockReturnValue([]);

    const output = await collect(controller.run(request(definition('test'), { consumeSteer })));

    expect(output.result).toMatchObject({ status: 'completed', summary: 'steered child' });
    expect(provider.requests[0]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: expect.stringContaining('focus child') }),
    ]));
  });
});

async function createController(
  provider: ChatModelProvider,
  overrides: {
    createArchive?: () => Promise<SkillRunArchivePort>;
    tools?: ToolDefinition[];
    mainContextWindowTokens?: number;
    resultTokenEstimator?: (text: string) => number;
    archivePlatform?: 'win32' | 'posix';
  } = {},
): Promise<SkillRunController> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-run-controller-'));
  roots.push(root);
  const tools = overrides.tools ?? [tool('read_file'), tool('write_file')];
  return new SkillRunController({
    provider,
    mainModel: 'gpt-4o-mini',
    mainContextWindowTokens: overrides.mainContextWindowTokens ?? 128_000,
    ordinaryToolRegistry: createStaticRegistry(tools),
    createToolContext: (signal): ToolExecutionContext => ({
      cwd: root,
      timeoutMs: 1000,
      secrets: [],
      maxOutputBytes: 64 * 1024,
      ...(signal === undefined ? {} : { signal }),
    }),
    workspaceRoot: root,
    createArchive:
      overrides.createArchive ??
      ((input) => SkillRunArchive.open({
        ...input,
        workspaceRoot: root,
        platform: overrides.archivePlatform ?? 'posix',
      })),
    ...(overrides.resultTokenEstimator === undefined
      ? {}
      : { resultTokenEstimator: overrides.resultTokenEstimator }),
  });
}

function openAIConfig(baseUrl: string): AgentConfig {
  return {
    protocol: 'openai',
    model: 'gpt-4.1',
    baseUrl,
    apiKey: 'sk-test-openai-secret',
    thinking: { enabled: false },
    request: { timeoutMs: 60_000, headers: {} },
    ui: { showThinking: false },
    permissionMode: 'normal',
    autoNotesEnabled: true,
  };
}

function request(
  skill: SkillDefinition,
  overrides: Partial<Parameters<SkillRunController['run']>[0]> = {},
) {
  return {
    skillRunId: 'child-1',
    definition: skill,
    parentMessages: [],
    invocation: {
      role: 'user' as const,
      content: 'bound invocation',
      provenance: 'skill-invocation' as const,
      uiText: '/skill test',
    },
    mode: 'default' as const,
    ...overrides,
  };
}

function definition(name: string, overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name,
    description: name,
    body: `${name} body`,
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: 'isolated',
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

function tool(
  name: string,
  execute: ToolDefinition['execute'] = async () => ({
    ok: true,
    toolName: name,
    data: null,
    meta: { durationMs: 0, timedOut: false },
  }),
): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: name === 'write_file' ? 'write' : 'read',
    validate: (input) => ({ ok: true, value: input }),
    execute,
  };
}

function archiveHarness(admissions: boolean[]): SkillRunArchivePort & {
  finish: ReturnType<typeof vi.fn>;
} {
  const finish = vi.fn(async () => ({ status: 'committed' as const, outcome: 'appended' as const }));
  return {
    filePath: 'C:/private/archive/child.jsonl',
    state: 'open',
    append: vi.fn(async () => ({ status: 'committed' as const, outcome: 'appended' as const })),
    finish,
    admitOperation: vi.fn(async ({ operationId }) => {
      const allowed = admissions.shift() ?? true;
      return allowed
        ? {
            ok: true as const,
            operation: {
              operationId,
              append: vi.fn(async () => ({ status: 'committed' as const, outcome: 'appended' as const })),
              finish: vi.fn(),
            },
          }
        : { ok: false as const, reason: 'archive_limit' as const };
    }),
  };
}

async function collect(generator: AsyncGenerator<SkillRunEvent, SkillRunControllerResult>) {
  const events: SkillRunEvent[] = [];
  while (true) {
    const next = await generator.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}
