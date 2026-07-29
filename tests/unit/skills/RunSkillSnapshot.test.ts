import { describe, expect, it } from 'vitest';

import { createControlToolPort } from '../../../src/agent/ControlToolPort.internal.js';
import type {
  AgentControlDispatchContext,
  AgentLoopEvent,
} from '../../../src/agent/types.js';
import {
  captureRunSkillSnapshot,
  resolveRunSkillEnvironment,
} from '../../../src/app/skills/RunSkillSnapshot.js';
import type {
  SkillCatalogSnapshot,
  SkillDefinition,
} from '../../../src/app/skills/types.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ToolDefinition, ToolExecutionResult } from '../../../src/tools/types.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function createDefinition(
  name: string,
  overrides: Partial<SkillDefinition> = {},
): SkillDefinition {
  return {
    name,
    description: `${name} description`,
    body: `${name} original body`,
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
    resources: [
      { path: 'references/a.md', type: 'file', size: 1, sha256: HASH_A },
    ],
    ...overrides,
  };
}

function createCatalog(definitions: readonly SkillDefinition[]): SkillCatalogSnapshot {
  return {
    generation: 7,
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

function createTool(name: string, risk: ToolDefinition['risk']): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk,
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => success(name, null),
  };
}

function success(toolName: string, data: unknown): ToolExecutionResult {
  return {
    ok: true,
    toolName,
    data,
    meta: { durationMs: 0, timedOut: false },
  };
}

function createControlPort() {
  return createControlToolPort<AgentControlDispatchContext, AgentLoopEvent>({
    activateSkill: async function* (call) {
      return success(call.name, { activated: call.input.name });
    },
    readSkillResource: async function* (call) {
      return success(call.name, call.input);
    },
  });
}

describe('RunSkillSnapshot', () => {
  it('deeply pins package bodies, resource manifests, catalog metadata, and active hashes', () => {
    const mutable = createDefinition('commit') as SkillDefinition & {
      body: string;
      resources: Array<{ path: string; type: 'file'; size: number; sha256: string }>;
    };
    const catalog = createCatalog([mutable]);
    const tools = createStaticRegistry([
      createTool('read_file', 'read'),
      createTool('write_file', 'write'),
    ]);

    const snapshot = captureRunSkillSnapshot({
      runId: 'run-1',
      catalog,
      activeShared: [
        {
          name: 'commit',
          sourceId: mutable.source.sourceId,
          packageHash: mutable.packageHash,
        },
      ],
      mode: 'default',
      ordinaryToolRegistry: tools,
    });

    mutable.body = 'mutated body';
    mutable.resources[0]!.path = 'references/mutated.md';
    (catalog.effectiveByName as Map<string, SkillDefinition>).set(
      'commit',
      createDefinition('commit', { packageHash: HASH_B }),
    );

    const pinned = snapshot.packagesByName.get('commit');
    expect(pinned?.body).toBe('commit original body');
    expect(pinned?.resources[0]?.path).toBe('references/a.md');
    expect(snapshot.activeAtStart[0]?.packageHash).toBe(HASH_A);
    expect(snapshot.catalogGeneration).toBe(7);
    expect(snapshot.ordinaryToolNames).toEqual(['read_file', 'write_file']);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(pinned?.resources)).toBe(true);
  });

  it('rejects stale active references before any environment work', () => {
    const definition = createDefinition('commit');

    expect(() =>
      captureRunSkillSnapshot({
        runId: 'run-stale',
        catalog: createCatalog([definition]),
        activeShared: [
          {
            name: 'commit',
            sourceId: definition.source.sourceId,
            packageHash: HASH_B,
          },
        ],
        mode: 'default',
        ordinaryToolRegistry: createStaticRegistry([createTool('read_file', 'read')]),
      }),
    ).toThrow(/active Skill snapshot mismatch/i);
  });

  it('resolves system and declarations only from the pinned run snapshot', () => {
    const definition = createDefinition('commit');
    const originalTools = [createTool('read_file', 'read'), createTool('write_file', 'write')];
    const snapshot = captureRunSkillSnapshot({
      runId: 'run-2',
      catalog: createCatalog([definition]),
      activeShared: [],
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry(originalTools),
    });
    originalTools[0]!.name = 'mutated_tool';

    const environment = resolveRunSkillEnvironment({
      snapshot,
      iteration: 2,
      activeShared: [
        {
          name: 'commit',
          sourceId: definition.source.sourceId,
          packageHash: definition.packageHash,
        },
      ],
      controlToolPort: createControlPort(),
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });

    expect(environment.runSnapshotId).toBe('run-2');
    expect(environment.system).toContain('commit original body');
    expect(environment.system).toContain(HASH_A);
    expect(environment.ordinaryToolRegistry.get('read_file')).toBeDefined();
    expect(environment.ordinaryToolRegistry.get('write_file')).toBeUndefined();
    expect(environment.ordinaryToolRegistry.get('mutated_tool')).toBeUndefined();
    expect(environment.providerDeclarations.map(({ name }) => name)).toEqual([
      'read_file',
      'activate_skill',
      'read_skill_resource',
    ]);
  });

  it('deeply pins enum values in ordinary tool schemas', () => {
    const enumValues = ['text'];
    const tool: ToolDefinition = {
      ...createTool('read_file', 'read'),
      inputSchema: {
        type: 'object',
        properties: {
          format: { type: 'string', description: 'Output format', enum: enumValues },
        },
        required: ['format'],
        additionalProperties: false,
      },
    };
    const snapshot = captureRunSkillSnapshot({
      runId: 'run-enum',
      catalog: createCatalog([]),
      activeShared: [],
      mode: 'default',
      ordinaryToolRegistry: createStaticRegistry([tool]),
    });

    enumValues.push('binary');
    const environment = resolveRunSkillEnvironment({
      snapshot,
      iteration: 1,
      model: 'test-model',
      modelContextTokens: 128_000,
      systemPromptInput: {},
    });
    const schema = environment.providerDeclarations[0]?.inputSchema;
    const format = schema?.properties['format'];

    expect(format?.type === 'string' ? format.enum : undefined).toEqual(['text']);
    expect(Object.isFrozen(format?.type === 'string' ? format.enum : undefined)).toBe(true);
  });
});
