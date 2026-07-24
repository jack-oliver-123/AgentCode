import { describe, expect, it } from 'vitest';

import { createCompositeRegistry, createStaticRegistry } from '../../../src/tools/registry.js';
import { createScopedToolRegistry } from '../../../src/tools/scopedRegistry.js';
import type { ToolDefinition } from '../../../src/tools/types.js';

function createTool(name: string, risk: ToolDefinition['risk'] = 'read'): ToolDefinition {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    risk,
    validate: (input) => ({ ok: true, value: input }),
    execute: async () => ({
      ok: true,
      toolName: name,
      data: null,
      meta: { durationMs: 0, timedOut: false },
    }),
  };
}

function createBaseRegistry() {
  const ordinary = [
    createTool('read_file', 'read'),
    createTool('write_file', 'write'),
    createTool('run_command', 'execute'),
  ];
  const hiddenMcp = createTool('server__lookup', 'read');
  const hiddenMcpWrite = createTool('server__mutate', 'write');

  return {
    registry: createCompositeRegistry(
      createStaticRegistry(ordinary),
      new Map([
        [hiddenMcp.name, hiddenMcp],
        [hiddenMcpWrite.name, hiddenMcpWrite],
      ]),
    ),
    hiddenMcp,
  };
}

function names(values: readonly { name: string }[]): string[] {
  return values.map((value) => value.name);
}

describe('createScopedToolRegistry', () => {
  it('preserves existing provider declarations and hidden MCP lookup with no active Skill', () => {
    const { registry, hiddenMcp } = createBaseRegistry();

    const scoped = createScopedToolRegistry(registry, { mode: 'default' });

    expect(names(scoped.getProviderDeclarations())).toEqual([
      'read_file',
      'write_file',
      'run_command',
    ]);
    expect(scoped.get(hiddenMcp.name)).toBe(hiddenMcp);
    expect(names(scoped.list())).toEqual([
      'read_file',
      'write_file',
      'run_command',
      'server__lookup',
      'server__mutate',
    ]);
  });

  it('uses one selected map for declarations, list, and execution lookup', () => {
    const { registry, hiddenMcp } = createBaseRegistry();

    const scoped = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: ['read_file', hiddenMcp.name],
    });

    expect(names(scoped.getProviderDeclarations())).toEqual(['read_file', hiddenMcp.name]);
    expect(names(scoped.list())).toEqual(['read_file', hiddenMcp.name]);
    expect(scoped.get('read_file')).toBeDefined();
    expect(scoped.get(hiddenMcp.name)).toBe(hiddenMcp);
    expect(scoped.get('write_file')).toBeUndefined();
  });

  it('accepts a precomputed multi-Skill union without adding unselected tools', () => {
    const { registry } = createBaseRegistry();

    const scoped = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: ['write_file', 'read_file', 'write_file'],
    });

    expect(names(scoped.getProviderDeclarations())).toEqual(['read_file', 'write_file']);
    expect(scoped.get('run_command')).toBeUndefined();
  });

  it('intersects the selected set with Plan mode instead of treating it as required', () => {
    const { registry } = createBaseRegistry();

    const scoped = createScopedToolRegistry(registry, {
      mode: 'plan',
      visibleTools: ['read_file', 'write_file', 'run_command', 'server__mutate'],
    });

    expect(names(scoped.getProviderDeclarations())).toEqual(['read_file']);
    expect(scoped.get('write_file')).toBeUndefined();
    expect(scoped.get('run_command')).toBeUndefined();
    expect(scoped.get('server__mutate')).toBeUndefined();
  });

  it('supports an exact isolated selection and an explicitly empty selection', () => {
    const { registry } = createBaseRegistry();

    const isolated = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: ['server__lookup'],
    });
    const empty = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: [],
    });

    expect(names(isolated.getProviderDeclarations())).toEqual(['server__lookup']);
    expect(isolated.get('read_file')).toBeUndefined();
    expect(empty.list()).toEqual([]);
    expect(empty.getProviderDeclarations()).toEqual([]);
    expect(empty.get('read_file')).toBeUndefined();
  });

  it('does not let guessed or unknown hidden MCP names pass through get()', () => {
    const { registry } = createBaseRegistry();
    const scoped = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: ['read_file', 'server__missing'],
    });

    expect(scoped.get('server__lookup')).toBeUndefined();
    expect(scoped.get('server__missing')).toBeUndefined();
    expect(names(scoped.getProviderDeclarations())).toEqual(['read_file']);
  });

  it('keeps declaration and lookup aligned after additional risk filtering', () => {
    const { registry } = createBaseRegistry();
    const scoped = createScopedToolRegistry(registry, {
      mode: 'default',
      visibleTools: ['read_file', 'write_file', 'server__lookup'],
    });

    const readOnly = scoped.filterByRisk(['read']);

    expect(names(readOnly.getProviderDeclarations())).toEqual(['read_file', 'server__lookup']);
    expect(names(readOnly.list())).toEqual(['read_file', 'server__lookup']);
    expect(readOnly.get('write_file')).toBeUndefined();
  });

  it('rejects duplicate definitions supplied by an untrusted registry implementation', () => {
    const duplicate = createTool('same_name');
    const invalidRegistry = {
      list: () => [duplicate, duplicate],
      get: () => duplicate,
      getProviderDeclarations: () => [],
      filterByRisk: () => invalidRegistry,
    };

    expect(() => createScopedToolRegistry(invalidRegistry, { mode: 'default' })).toThrow(
      /duplicate tool name/i,
    );
  });
});
