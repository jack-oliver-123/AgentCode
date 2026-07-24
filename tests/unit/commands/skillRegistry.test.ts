import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { SkillCatalog } from '../../../src/app/skills/SkillCatalog.js';
import type { SkillCatalogSnapshot, SkillDefinition } from '../../../src/app/skills/types.js';
import { createBuiltinCommandRegistry } from '../../../src/commands/builtins/index.js';
import { CommandCompletionService } from '../../../src/commands/completion.js';
import { CommandParser } from '../../../src/commands/parser.js';
import {
  CompositeCommandRegistryView,
  SkillCommandRegistry,
  type SkillCommandSnapshot,
} from '../../../src/commands/skillRegistry.js';
import type { CommandContext } from '../../../src/commands/context.js';
import type { CommandDefinition, CommandRegistryView } from '../../../src/commands/types.js';
import { createDefaultToolRegistry } from '../../../src/tools/registry.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('Skill command registry', () => {
  it('keeps core /review while exposing the real bundled review Skill through /skill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-bundled-commands-'));
    const projectRoot = join(root, 'project');
    const homeDir = join(root, 'home');
    await Promise.all([mkdir(projectRoot), mkdir(homeDir)]);
    const catalogSnapshot = (await SkillCatalog.open({
      projectRoot,
      homeDir,
      bundledRoot: join(REPO_ROOT, 'skills'),
      toolRegistry: createDefaultToolRegistry(),
    })).snapshot;
    const harness = createHarness(catalogSnapshot);

    expect(harness.composite.lookup('review')?.metadata.source).toEqual({ type: 'builtin' });
    expect(harness.skills.getSkill('review')).toMatchObject({
      execution: 'isolated',
      shortCommand: false,
      sourceLabel: 'bundled',
    });
    expect(parseOperation(harness.parser, '/review').operation).toMatchObject({ kind: 'review.worktree' });
    expect(parseOperation(harness.parser, '/skill review inspect this').operation).toMatchObject({
      kind: 'skill.invoke',
      name: 'review',
      rawArguments: 'inspect this',
    });
  });

  it('keeps core precedence while exposing stable /skill access and dynamic short commands', () => {
    const harness = createHarness(catalog(7, [definition('commit'), definition('review')]));

    expect(harness.core.isSealed()).toBe(true);
    expect(harness.composite.lookup('review')?.metadata.source).toEqual({ type: 'builtin' });
    expect(harness.skills.getSkill('review')).toMatchObject({ shortCommand: false });
    expect(harness.skills.catalog.diagnostics).toMatchObject([
      { code: 'short_command_conflict', name: 'review' },
    ]);
    expect(harness.composite.lookup('commit')?.metadata).toMatchObject({
      name: 'commit',
      source: { type: 'skill', id: sourceId('commit') },
      argumentMode: 'raw',
      activeRunPolicy: 'queue',
    });

    const explicit = parseOperation(harness.parser, '/skill review audit   this');
    expect(explicit.operation).toMatchObject({
      kind: 'skill.invoke',
      name: 'review',
      sourceId: sourceId('review'),
      catalogGeneration: 7,
      rawArguments: 'audit   this',
      argv: ['audit', 'this'],
      uiText: '/skill review audit   this',
    });

    const short = parseOperation(harness.parser, '/commit   "message with spaces"');
    expect(short.operation).toMatchObject({
      kind: 'skill.invoke',
      name: 'commit',
      rawArguments: '"message with spaces"',
      argv: ['message with spaces'],
      uiText: '/commit   "message with spaces"',
    });
    expect(short.command.handle(commandContext(), short.operation as never)).toMatchObject({
      kind: 'handled',
      actions: [{
        type: 'invoke_skill',
        name: 'commit',
        sourceId: sourceId('commit'),
        packageHash: hash('commit'),
        catalogGeneration: 7,
        uiText: '/commit   "message with spaces"',
      }],
    });
  });

  it('atomically swaps generations for lookup, help, suggest, completion, and hot delete', () => {
    const harness = createHarness(catalog(3, [definition('commit'), definition('test')]));
    const captured = harness.composite.capture?.() ?? harness.composite;
    const completion = new CommandCompletionService(harness.composite, {
      sessions: () => [],
      memory: emptyMemory,
      permissionRules: () => [],
      capture: () => {
        const skills = harness.skills.capture();
        return {
          generation: skills.generation,
          registry: new CompositeCommandRegistryView(harness.core, skills),
          skills: skills.catalog,
          activeSkills: ['retired'],
        };
      },
    });

    expect(harness.composite.suggest('com')[0]).toMatchObject({ metadata: { name: 'commit' } });
    expect(completion.candidates('/')).toEqual(expect.arrayContaining(['/commit', '/test', '/skill', '/skills']));
    expect(completion.candidates('/skill ')).toEqual(['commit', 'test']);
    expect(completion.candidates('/skills deactivate ')).toEqual(['--all', 'commit', 'retired', 'test']);

    const help = parseOperation(harness.parser, '/help');
    const helpResult = help.command.handle(commandContext(), help.operation as never);
    expect(helpResult).toMatchObject({ kind: 'handled' });
    if (helpResult.kind !== 'handled') throw new Error('Expected help to be handled.');
    const helpData = helpResult.actions[0]?.type === 'open_panel'
      ? helpResult.actions[0].panel.data as readonly { name: string }[]
      : [];
    expect(helpData.map((entry) => entry.name)).toEqual(expect.arrayContaining(['commit', 'test']));

    harness.publish(catalog(4, [definition('deploy')]));

    expect(captured.lookup('commit')).toBeDefined();
    expect(captured.lookup('deploy')).toBeUndefined();
    expect(harness.composite.lookup('commit')).toBeUndefined();
    expect(harness.composite.lookup('deploy')).toBeDefined();
    expect(completion.candidates('/com')).not.toContain('/commit');
    expect(completion.candidates('/com')).toEqual(expect.arrayContaining(['/help', '/compact']));
    expect(completion.candidates('/dep')).toEqual(['/deploy']);
  });

  it('rejects stale /skills handling when the catalog changes after parsing', () => {
    const harness = createHarness(catalog(11, [definition('commit')]));
    const parsed = parseOperation(harness.parser, '/skills list');

    harness.publish(catalog(12, [definition('test')]));

    expect(parsed.command.handle(commandContext(), parsed.operation as never)).toMatchObject({
      kind: 'rejected',
      error: { code: 'target_changed' },
    });
  });

  it('parses every /skill and /skills grammar branch into the expected action', () => {
    const harness = createHarness(catalog(5, [definition('commit'), definition('test')]));
    const cases = [
      ['/skills', 'skills.list', 'open_panel'],
      ['/skills list', 'skills.list', 'open_panel'],
      ['/skills status', 'skills.status', 'append_command_output'],
      ['/skills show commit', 'skills.show', 'append_command_output'],
      ['/skills deactivate commit', 'skills.deactivate', 'deactivate_skill'],
      ['/skills deactivate --all', 'skills.deactivate', 'deactivate_skill'],
      ['/skills reload', 'skills.reload', 'reload_skills'],
      ['/skill commit ship this', 'skill.invoke', 'invoke_skill'],
    ] as const;

    for (const [text, expectedOperation, expectedAction] of cases) {
      const parsed = parseOperation(harness.parser, text);
      expect(parsed.operation).toMatchObject({ kind: expectedOperation });
      const result = parsed.command.handle(commandContext(), parsed.operation as never);
      expect(result).toMatchObject({
        kind: 'handled',
        actions: [{ type: expectedAction }],
      });
      if (result.kind === 'handled' && (expectedAction === 'invoke_skill' || expectedAction === 'deactivate_skill')) {
        expect(result.actions[0]).toMatchObject({ sessionId: 'session-a' });
      }
    }
  });

  it('invalidates an established completion cycle when a Skill generation is hot-deleted', () => {
    const harness = createHarness(catalog(20, [definition('commit'), definition('compare')]));
    const completion = new CommandCompletionService(harness.composite, {
      sessions: () => [],
      memory: emptyMemory,
      permissionRules: () => [],
      capture: () => {
        const skills = harness.skills.capture();
        return {
          generation: skills.generation,
          registry: new CompositeCommandRegistryView(harness.core, skills),
          skills: skills.catalog,
          activeSkills: [],
        };
      },
    });

    let result = completion.complete('/com', 'next');
    for (let index = 0; index < result.candidates.length + 1 && result.text !== '/commit '; index += 1) {
      result = completion.complete(result.text, 'next');
    }
    expect(result.text).toBe('/commit ');

    harness.publish(catalog(21, [definition('deploy')]));
    const afterDelete = completion.complete(result.text, 'next');

    expect(afterDelete.candidates).not.toContain('/commit');
    expect(afterDelete.candidates).not.toContain('/compare');
    expect(afterDelete.text).toBe('/commit ');
  });

  it('preserves catalog diagnostics and emits only bounded safe /skills projections', () => {
    const secret = 'TOP_SECRET_SKILL_BODY';
    const commit = { ...definition('commit'), body: secret };
    const source = {
      scope: 'user-agentcode' as const,
      sourceId: 'user-agentcode:retired:retired',
      relativePackagePath: 'retired',
      label: 'user .agentcode',
    };
    const initial = catalog(31, [commit]);
    const noisy: SkillCatalogSnapshot = {
      ...initial,
      shadowed: [{ name: 'retired', source, packageHash: 'e'.repeat(64), diagnostics: [] }],
      quarantined: [{
        name: 'broken',
        source,
        diagnostics: [{
          code: 'invalid_frontmatter',
          severity: 'error',
          message: secret,
          recoverable: true,
          field: 'description',
        }],
      }],
      diagnostics: [{
        code: 'watch_error',
        severity: 'error',
        message: secret,
        recoverable: true,
        field: 'watcher',
      }],
      watchState: 'degraded',
    };
    const harness = createHarness(noisy);

    expect(harness.skills.catalog.diagnostics).toContainEqual({
      code: 'watch_error',
      severity: 'error',
      message: secret,
      recoverable: true,
      field: 'watcher',
    });

    const parsed = parseOperation(harness.parser, '/skills status');
    const result = parsed.command.handle(commandContext({
      sessionId: 'session-a',
      activeShared: [{
        name: 'commit',
        sourceId: sourceId('commit'),
        packageHash: hash('commit'),
        activatedAt: 1,
        lastUsedOrder: 1,
      }],
      activeChild: {
        skillRunId: 'child-1',
        name: 'test',
        packageHash: 'c'.repeat(64),
      },
      lastUsedOrder: 1,
      generation: 2,
    }), parsed.operation as never);
    if (result.kind !== 'handled' || result.actions[0]?.type !== 'append_command_output') {
      throw new Error('Expected safe Skill status output.');
    }
    const output = result.actions[0].content;

    expect(output).toContain('watch_error');
    expect(output).toContain('activeChild');
    expect(output).toContain('aaaaaaaaaaaa');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(hash('commit'));
    expect(output).not.toContain(sourceId('commit'));
    expect(output).not.toContain('visibleTools');
  });

  it.each([64 * 1024 - 1, 64 * 1024, 64 * 1024 + 1])(
    'bounds /skills output when a diagnostic field is %i UTF-8 bytes',
    (fieldBytes) => {
      const oversizedField = 'x'.repeat(fieldBytes);
      const source = {
        scope: 'user-agentcode' as const,
        sourceId: 'user-agentcode:broken:broken',
        relativePackagePath: 'broken',
        label: 'user .agentcode',
      };
      const diagnostic = {
        code: 'invalid_metadata',
        severity: 'error' as const,
        message: 'SENSITIVE_DIAGNOSTIC_MESSAGE',
        recoverable: true,
        field: oversizedField,
      };
      const initial = catalog(41, [definition('commit')]);
      const noisy: SkillCatalogSnapshot = {
        ...initial,
        quarantined: Array.from({ length: 100 }, (_, index) => ({
          name: `broken-${index}`,
          source,
          diagnostics: Array.from({ length: 20 }, () => diagnostic),
        })),
        diagnostics: Array.from({ length: 100 }, () => diagnostic),
      };
      const harness = createHarness(noisy);
      const parsed = parseOperation(harness.parser, '/skills status');
      const result = parsed.command.handle(commandContext(), parsed.operation as never);
      if (result.kind !== 'handled' || result.actions[0]?.type !== 'append_command_output') {
        throw new Error('Expected bounded Skill status output.');
      }

      const output = result.actions[0].content;
      const value = JSON.parse(output) as {
        truncated?: { output?: boolean };
        diagnostics?: readonly { field?: string }[];
      };
      expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(64 * 1024);
      expect(value.truncated?.output).toBe(true);
      expect(value.diagnostics?.[0]?.field).toMatch(/\.\.\.$/);
      expect(Buffer.byteLength(value.diagnostics?.[0]?.field ?? '', 'utf8')).toBeLessThanOrEqual(512);
      expect(output).not.toContain('SENSITIVE_DIAGNOSTIC_MESSAGE');
      expect(output).not.toContain(oversizedField);
    },
  );

  it.each([
    [64 * 1024 - 1, false],
    [64 * 1024, false],
    [64 * 1024 + 1, true],
  ] as const)('enforces the final JSON budget at %i bytes', (targetBytes, shouldTruncate) => {
    const output = renderSkillStatus(catalogWithProjectedSize(targetBytes));
    const value = JSON.parse(output) as { truncated?: { output?: boolean } };

    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    if (shouldTruncate) {
      expect(value.truncated?.output).toBe(true);
    } else {
      expect(Buffer.byteLength(output, 'utf8')).toBe(targetBytes);
      expect(value.truncated?.output).not.toBe(true);
    }
  });

  it.each([
    ['three-byte exact', `${'a'.repeat(509)}€`, false],
    ['three-byte overflow', `${'a'.repeat(510)}€`, true],
    ['four-byte exact', `${'a'.repeat(508)}😀`, false],
    ['four-byte overflow', `${'a'.repeat(509)}😀`, true],
  ] as const)('keeps diagnostic UTF-8 valid at the %s boundary', (_label, field, shouldTruncate) => {
    const initial = catalog(61, [definition('commit')]);
    const output = renderSkillStatus({
      ...initial,
      diagnostics: [{
        code: 'invalid_metadata',
        severity: 'error',
        message: 'not displayed',
        recoverable: true,
        field,
      }],
    });
    const value = JSON.parse(output) as { diagnostics: readonly { field: string }[] };
    const projected = value.diagnostics[0]?.field ?? '';

    expect(Buffer.byteLength(projected, 'utf8')).toBeLessThanOrEqual(512);
    expect(projected).not.toContain('\uFFFD');
    expect(projected.endsWith('...')).toBe(shouldTruncate);
    if (!shouldTruncate) expect(projected).toBe(field);
  });
});

function catalogWithProjectedSize(targetBytes: number): SkillCatalogSnapshot {
  const definitions = Array.from({ length: 20 }, (_, index) => ({
    ...definition(`sample-${index}`),
    description: 'x',
  }));
  const baseBytes = Buffer.byteLength(renderSkillStatus(catalog(51, definitions)), 'utf8');
  let remaining = targetBytes - baseBytes;
  if (remaining < 0 || remaining > definitions.length * (4 * 1024 - 1)) {
    throw new Error(`Cannot construct a ${targetBytes}-byte Skill projection from a ${baseBytes}-byte base.`);
  }
  for (let index = 0; index < definitions.length && remaining > 0; index += 1) {
    const extra = Math.min(remaining, 4 * 1024 - 1);
    const current = definitions[index]!;
    definitions[index] = { ...current, description: 'x'.repeat(1 + extra) };
    remaining -= extra;
  }
  if (remaining !== 0) throw new Error(`Unable to allocate ${remaining} projection bytes.`);
  return catalog(51, definitions);
}

function renderSkillStatus(snapshot: SkillCatalogSnapshot): string {
  const harness = createHarness(snapshot);
  const parsed = parseOperation(harness.parser, '/skills status');
  const result = parsed.command.handle(commandContext(), parsed.operation as never);
  if (result.kind !== 'handled' || result.actions[0]?.type !== 'append_command_output') {
    throw new Error('Expected Skill status output.');
  }
  return result.actions[0].content;
}

function createHarness(initial: SkillCatalogSnapshot) {
  const state: {
    skills?: SkillCommandRegistry;
    composite?: CommandRegistryView<CommandDefinition>;
  } = {};
  const core = createBuiltinCommandRegistry({
    getCommandRegistry: () => state.composite!,
    getSkillCommands: () => state.skills?.capture(),
  });
  const skills = new SkillCommandRegistry(core);
  skills.publish(initial);
  const composite = new CompositeCommandRegistryView(core, skills);
  state.skills = skills;
  state.composite = composite;
  return {
    core,
    skills,
    composite,
    parser: new CommandParser<CommandDefinition>(composite),
    publish(next: SkillCatalogSnapshot): void {
      const snapshot: SkillCommandSnapshot = skills.publish(next);
      expect(snapshot.generation).toBe(next.generation);
    },
  };
}

function parseOperation(parser: CommandParser<CommandDefinition>, text: string) {
  const parsed = parser.parse(text);
  if (parsed.kind !== 'command') throw new Error(`Expected command for ${text}, got ${parsed.kind}`);
  const operation = parsed.input.command.parseOperation(parsed.input);
  return { command: parsed.input.command, operation };
}

function catalog(generation: number, definitions: readonly SkillDefinition[]): SkillCatalogSnapshot {
  return {
    generation,
    effectiveByName: new Map(definitions.map((item) => [item.name, item])),
    shadowed: [],
    quarantined: [],
    diagnostics: [],
    catalogPromptItems: definitions.map((item) => ({
      name: item.name,
      description: item.description,
      sourceLabel: item.source.label,
      packageHash: item.packageHash,
    })),
    watchState: 'ready',
  };
}

function definition(name: string): SkillDefinition {
  return {
    name,
    description: `${name} workflow`,
    body: `${name} instructions`,
    metadata: {},
    allowedTools: [],
    allowedToolsAuthoritative: false,
    execution: name === 'test' ? 'isolated' : 'shared',
    visibleTools: [],
    history: 'none',
    placeholders: [],
    source: {
      scope: 'bundled',
      sourceId: sourceId(name),
      relativePackagePath: name,
      label: 'bundled',
    },
    definitionHash: 'd'.repeat(64),
    packageHash: hash(name),
    resources: [],
  };
}

function sourceId(name: string): string {
  return `bundled:${name}:${name}`;
}

function hash(name: string): string {
  return name === 'review' ? 'b'.repeat(64) : name === 'test' ? 'c'.repeat(64) : 'a'.repeat(64);
}

function commandContext(skillSession?: CommandContext['skillSession']): CommandContext {
  return {
    executionId: 'command-1',
    session: { id: 'session-a' },
    ...(skillSession === undefined ? {} : { skillSession }),
  } as CommandContext;
}

function emptyMemory() {
  return {
    user: [],
    project: [],
    status: {
      autoNotesEnabled: false,
      counts: { user: 0, project: 0 },
      indexPaths: { user: '', project: '' },
      storagePaths: { user: '', project: '' },
    },
  };
}
