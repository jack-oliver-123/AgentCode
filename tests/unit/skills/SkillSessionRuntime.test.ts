import { describe, expect, it, vi } from 'vitest';

import { SkillSessionRuntime } from '../../../src/app/skills/SkillSessionRuntime.js';
import type { SkillCatalogSnapshot, SkillDefinition } from '../../../src/app/skills/types.js';
import {
  ArchiveIoUncertainError,
  type ArchiveCommitResult,
  type SessionArchivePort,
  type SessionArchiveState,
} from '../../../src/session/SessionArchive.js';
import type { SessionArchiveActivity, SkillSessionArchiveActivity } from '../../../src/session/archiveSchema.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ToolDefinition } from '../../../src/tools/types.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

describe('SkillSessionRuntime', () => {
  it('先持久化再发布 shared activation，重复激活幂等且维持稳定顺序', async () => {
    const archive = new ArchiveHarness();
    const catalog = createCatalog([definition('commit'), definition('docs')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');

    await expect(runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'call-1' })).resolves.toMatchObject({
      status: 'activated',
    });
    await expect(runtime.activateShared({ runId: 'run-1', name: 'docs', operationId: 'call-2' })).resolves.toMatchObject({
      status: 'activated',
    });
    await expect(runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'call-3' })).resolves.toMatchObject({
      status: 'already_active',
    });

    expect(runtime.snapshot.activeShared.map(({ name }) => name)).toEqual(['docs', 'commit']);
    expect(archive.activities.map(({ type }) => type)).toEqual(['skill.activated', 'skill.activated']);
    expect(new Set(archive.activities.map(({ recordId }) => recordId)).size).toBe(2);
  });

  it('not_committed 不消费状态，并允许同 operationId 使用相同 recordId 重试', async () => {
    const archive = new ArchiveHarness(['not_committed', 'committed']);
    const catalog = createCatalog([definition('commit')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');

    await expect(runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'retry-me' })).resolves.toMatchObject({
      status: 'not_committed',
    });
    expect(runtime.snapshot.activeShared).toEqual([]);
    await expect(runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'retry-me' })).resolves.toMatchObject({
      status: 'activated',
    });

    expect(archive.activities[0]?.recordId).toBe(archive.activities[1]?.recordId);
  });

  it('uncertain 冻结新的 run 和 transition，reconcile 成功后才恢复', async () => {
    const archive = new ArchiveHarness(['uncertain']);
    const catalog = createCatalog([definition('commit')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');

    await expect(runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'fault' })).resolves.toMatchObject({
      status: 'uncertain',
    });
    expect(() => runtime.assertExecutionReady()).toThrow(ArchiveIoUncertainError);
    await expect(begin(runtime, catalog, 'run-2')).rejects.toBeInstanceOf(ArchiveIoUncertainError);

    archive.reconcileResult = { status: 'not_committed' };
    await expect(runtime.reconcileArchive()).resolves.toEqual({ status: 'not_committed' });
    expect(() => runtime.assertExecutionReady()).not.toThrow();
  });

  it('激活预算失败保留旧 active 集且不写 activity', async () => {
    const archive = new ArchiveHarness();
    const huge = definition('huge', { body: 'x'.repeat(20_000) });
    const catalog = createCatalog([huge]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1', 100);

    await expect(runtime.activateShared({ runId: 'run-1', name: 'huge', operationId: 'budget' })).resolves.toMatchObject({
      status: 'rejected',
      code: 'active_skill_budget_exceeded',
    });
    expect(runtime.snapshot.activeShared).toEqual([]);
    expect(archive.activities).toEqual([]);
  });

  it('显式 shared invocation 使用结构化 model binding，并把原始短命令只放在 uiText', async () => {
    const archive = new ArchiveHarness();
    const catalog = createCatalog([definition('commit')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');

    const result = await runtime.prepareSharedInvocation({
      runId: 'run-1',
      name: 'commit',
      operationId: 'invoke-1',
      rawArguments: 'message with spaces',
      argv: ['message', 'with', 'spaces'],
      uiText: '/commit "message with spaces"',
    });

    expect(result).toMatchObject({
      status: 'prepared',
      invocation: {
        name: 'commit',
        packageHash: HASH_A,
        uiText: '/commit "message with spaces"',
        trigger: 'user',
      },
    });
    if (result.status === 'prepared') {
      expect(result.invocation.providerContent).toContain('agentcode-skill-invocation-v1');
      expect(result.invocation.providerContent).toContain('message with spaces');
      expect(result.invocation.providerContent).not.toContain('/commit');
    }
  });

  it('rejects oversized shared arguments before persisting or publishing activation', async () => {
    const archive = new ArchiveHarness();
    const catalog = createCatalog([definition('commit')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');
    const generation = runtime.snapshot.generation;

    const result = await runtime.prepareSharedInvocation({
      runId: 'run-1',
      name: 'commit',
      operationId: 'oversized-invocation',
      rawArguments: 'x'.repeat(32 * 1024 + 1),
      argv: [],
      uiText: '/commit oversized',
    });

    expect(result).toMatchObject({ status: 'rejected', code: 'active_skill_budget_exceeded' });
    expect(runtime.snapshot.activeShared).toEqual([]);
    expect(runtime.snapshot.generation).toBe(generation);
    expect(archive.activities).toEqual([]);
  });

  it('只在下一顶层 run 对账 package update，当前 run 保持 pinned hash', async () => {
    const archive = new ArchiveHarness();
    let catalog = createCatalog([definition('commit')]);
    const runtime = createRuntime(archive, () => catalog);
    const first = await begin(runtime, catalog, 'run-1');
    await runtime.activateShared({ runId: 'run-1', name: 'commit', operationId: 'activate' });
    catalog = createCatalog([definition('commit', { packageHash: HASH_B, definitionHash: HASH_B, body: 'new' })], 2);

    expect(runtime.getRunDefinition('run-1', 'commit')?.packageHash).toBe(HASH_A);
    expect(first.packagesByName.get('commit')?.body).toBe('commit body');
    runtime.endTopLevelRun('run-1');
    await begin(runtime, catalog, 'run-2');

    expect(runtime.snapshot.activeShared[0]?.packageHash).toBe(HASH_B);
    expect(archive.activities.at(-1)).toMatchObject({
      type: 'skill.updated',
      packageHash: HASH_B,
      previousPackageHash: HASH_A,
    });
  });

  it('source change fail-closed invalidates active Skill，而 deactivateAll 逐项持久化', async () => {
    const archive = new ArchiveHarness();
    let catalog = createCatalog([definition('a'), definition('b')]);
    const runtime = createRuntime(archive, () => catalog);
    await begin(runtime, catalog, 'run-1');
    await runtime.activateShared({ runId: 'run-1', name: 'a', operationId: 'a' });
    await runtime.activateShared({ runId: 'run-1', name: 'b', operationId: 'b' });
    runtime.endTopLevelRun('run-1');
    catalog = createCatalog([
      definition('a', { source: { ...definition('a').source, sourceId: 'user-agents:a:a' } }),
      definition('b'),
    ], 2);

    await begin(runtime, catalog, 'run-2');
    expect(runtime.snapshot.activeShared.map(({ name }) => name)).toEqual(['b']);
    expect(archive.activities.at(-1)).toMatchObject({ type: 'skill.invalidated', name: 'a' });
    await runtime.deactivateAll({ operationId: 'clear-all' });
    expect(runtime.snapshot.activeShared).toEqual([]);
    expect(archive.activities.at(-1)).toMatchObject({ type: 'skill.deactivated', name: 'b' });
  });

  it('按 archive activity 顺序 fold 恢复 active shared 集，旧 archive 默认为空', () => {
    const restored = [
      { type: 'skill.activated', ...activityBase('a', HASH_A, 1) },
      { type: 'skill.activated', ...activityBase('b', HASH_A, 2) },
      { type: 'skill.updated', ...activityBase('a', HASH_B, 3), previousPackageHash: HASH_A },
      { type: 'skill.deactivated', ...activityBase('b', HASH_A, 4), reason: 'user' },
    ] satisfies SkillSessionArchiveActivity[];
    const archive = new ArchiveHarness();
    const runtime = createRuntime(archive, () => createCatalog([]), restored);

    expect(runtime.snapshot.activeShared).toMatchObject([{ name: 'a', packageHash: HASH_B }]);
    expect(createRuntime(archive, () => createCatalog([])).snapshot.activeShared).toEqual([]);
  });
});

class ArchiveHarness implements SessionArchivePort {
  readonly activities: SkillSessionArchiveActivity[] = [];
  state: SessionArchiveState = 'ready';
  reconcileResult: ArchiveCommitResult = { status: 'uncertain' };

  constructor(private readonly results: ArchiveCommitResult['status'][] = []) {}

  async append(): Promise<void> {}

  async appendActivity(value: SessionArchiveActivity): Promise<ArchiveCommitResult> {
    const activity = structuredClone(value) as SkillSessionArchiveActivity;
    this.activities.push(activity);
    const status = this.results.shift() ?? 'committed';
    if (status === 'uncertain') this.state = 'archive_io_uncertain';
    return { status };
  }

  async reconcile(): Promise<ArchiveCommitResult> {
    if (this.reconcileResult.status !== 'uncertain') this.state = 'ready';
    return this.reconcileResult;
  }

  assertReady(): void {
    if (this.state !== 'ready') throw new ArchiveIoUncertainError();
  }
}

function createRuntime(
  archive: ArchiveHarness,
  getCatalogSnapshot: () => SkillCatalogSnapshot,
  restoredActivities: readonly SkillSessionArchiveActivity[] = [],
): SkillSessionRuntime {
  return new SkillSessionRuntime({
    sessionId: 'session-1',
    archive,
    getCatalogSnapshot,
    restoredActivities,
    now: vi.fn(() => 100),
  });
}

function begin(runtime: SkillSessionRuntime, catalog: SkillCatalogSnapshot, runId: string, modelContextTokens = 128_000) {
  return runtime.beginTopLevelRun({
    runId,
    catalog,
    mode: 'default',
    ordinaryToolRegistry: createStaticRegistry([tool('read_file'), tool('write_file')]),
    modelContextTokens,
  });
}

function definition(name: string, overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name,
    description: `${name} description`,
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
      label: 'project .agentcode',
    },
    definitionHash: HASH_A,
    packageHash: HASH_A,
    resources: [],
    ...overrides,
  };
}

function createCatalog(definitions: readonly SkillDefinition[], generation = 1): SkillCatalogSnapshot {
  return {
    generation,
    effectiveByName: new Map(definitions.map((value) => [value.name, value])),
    shadowed: [],
    quarantined: [],
    diagnostics: [],
    catalogPromptItems: definitions.map((value) => ({
      name: value.name,
      description: value.description,
      sourceLabel: value.source.label,
      packageHash: value.packageHash,
    })),
    watchState: 'ready',
  };
}

function tool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({ ok: true, toolName: name, data: null, meta: { durationMs: 0, timedOut: false } }),
  };
}

function activityBase(
  name: string,
  packageHash: string,
  createdAt: number,
) {
  return {
    recordId: `activity-${name}-${createdAt}`,
    name,
    sourceId: `project-agentcode:${name}:${name}`,
    packageHash,
    createdAt,
  };
}
