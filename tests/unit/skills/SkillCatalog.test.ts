import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  SKILL_LIMITS,
  SkillCatalog,
  type SkillCatalogStartupError,
  type ReadSkillPackageInput,
  type SkillDefinition,
  type SkillPackagePreflightResult,
  type SkillPackageReaderPort,
  type SkillPackageSnapshot,
  type SkillResourceReadResult,
  type SkillScope,
} from '../../../src/app/skills/index.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ToolDefinition, ToolRegistry } from '../../../src/tools/types.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

async function createRoots() {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-catalog-'));
  const projectRoot = join(root, 'project');
  const homeDir = join(root, 'home');
  const bundledRoot = join(root, 'bundled');
  await Promise.all([mkdir(projectRoot), mkdir(homeDir), mkdir(bundledRoot)]);
  return { root, projectRoot, homeDir, bundledRoot };
}

function scopeRoot(
  roots: Awaited<ReturnType<typeof createRoots>>,
  scope: SkillScope,
): string {
  switch (scope) {
    case 'project-agentcode':
      return join(roots.projectRoot, '.agentcode', 'skills');
    case 'project-agents':
      return join(roots.projectRoot, '.agents', 'skills');
    case 'user-agentcode':
      return join(roots.homeDir, '.agentcode', 'skills');
    case 'user-agents':
      return join(roots.homeDir, '.agents', 'skills');
    case 'bundled':
      return roots.bundledRoot;
  }
}

async function writeSkill(
  root: string,
  name: string,
  options: { visibleTools?: string; description?: string; yaml?: string } = {},
): Promise<void> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const content =
    options.yaml ??
    `---
name: ${name}
description: ${options.description ?? `Use ${name} when its workflow is requested.`}
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: ${JSON.stringify(options.visibleTools ?? 'read_file')}
---
# ${name}
`;
  await writeFile(join(directory, 'SKILL.md'), content, 'utf8');
}

function tool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    validate: (value) => ({ ok: true, value }),
    execute: async () => ({
      ok: true,
      toolName: name,
      data: null,
      meta: { durationMs: 0, timedOut: false },
    }),
  };
}

function registry(...names: string[]): ToolRegistry {
  return createStaticRegistry(names.map(tool));
}

describe('SkillCatalog', () => {
  it('loads the three shipped bundled Skills through the production parser and exact dependency check', async () => {
    const roots = await createRoots();
    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: join(REPO_ROOT, 'skills'),
      toolRegistry: registry('read_file', 'glob_files', 'search_code', 'run_command'),
    });

    expect([...catalog.snapshot.effectiveByName.keys()]).toEqual(['commit', 'review', 'test']);
    expect(catalog.snapshot.quarantined).toEqual([]);
    expect(catalog.snapshot.effectiveByName.get('commit')).toMatchObject({
      execution: 'shared',
      history: 'none',
      visibleTools: ['read_file', 'glob_files', 'search_code', 'run_command'],
    });
    expect(catalog.snapshot.effectiveByName.get('review')).toMatchObject({
      execution: 'isolated',
      history: 'none',
      visibleTools: ['read_file', 'glob_files', 'search_code'],
    });
    expect(catalog.snapshot.effectiveByName.get('test')).toMatchObject({
      execution: 'isolated',
      history: 'recent',
      historyTurns: 3,
      visibleTools: ['read_file', 'glob_files', 'search_code', 'run_command'],
    });

    const commitBody = catalog.snapshot.effectiveByName.get('commit')?.body ?? '';
    const review = catalog.snapshot.effectiveByName.get('review')!;
    expect(commitBody).not.toMatch(/\bgit\s+push\b/iu);
    expect(commitBody).toContain('不得向远端推送');
    expect(review.visibleTools).not.toEqual(expect.arrayContaining(['write_file', 'edit_file', 'run_command']));
  });

  it('includes the bundled Skill root in the npm publication allowlist', async () => {
    const packageJson = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files?: readonly string[];
      exports?: Record<string, unknown>;
    };

    expect(packageJson.files).toEqual(expect.arrayContaining(['dist', 'skills']));
    expect(packageJson.exports).toEqual({});
  });

  it('uses the fixed five-level priority and records every lower valid definition as shadowed', async () => {
    const roots = await createRoots();
    const scopes: SkillScope[] = [
      'bundled',
      'user-agents',
      'project-agents',
      'user-agentcode',
      'project-agentcode',
    ];
    for (const scope of scopes) {
      await writeSkill(scopeRoot(roots, scope), 'sample', { description: `Use sample from ${scope} when requested.` });
    }

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
    });

    expect(catalog.snapshot.generation).toBe(1);
    expect(catalog.snapshot.effectiveByName.get('sample')?.source.scope).toBe('project-agentcode');
    expect(catalog.snapshot.shadowed.map((candidate) => candidate.source.scope)).toEqual([
      'project-agents',
      'user-agentcode',
      'user-agents',
      'bundled',
    ]);
    expect(catalog.snapshot.catalogPromptItems).toEqual([
      expect.objectContaining({ name: 'sample', sourceLabel: 'project .agentcode' }),
    ]);
    expect(Object.isFrozen(catalog.snapshot)).toBe(true);
    expect(Object.isFrozen(catalog.snapshot.shadowed)).toBe(true);
  });

  it.each([
    'project-agentcode',
    'project-agents',
    'user-agentcode',
    'user-agents',
  ] as const)('does not load %s Skills through a linked source-root ancestor', async (scope) => {
    const roots = await createRoots();
    const externalRoot = join(roots.root, `external-${scope}`);
    const externalSkills = join(externalRoot, 'skills');
    await writeSkill(externalSkills, 'escaped');
    await symlink(
      externalRoot,
      dirname(scopeRoot(roots, scope)),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
    });

    expect(catalog.snapshot.effectiveByName.has('escaped')).toBe(false);
  });

  it('falls back to a lower valid definition when a higher-priority candidate is quarantined', async () => {
    const roots = await createRoots();
    await writeSkill(scopeRoot(roots, 'project-agentcode'), 'sample', { visibleTools: 'missing_tool' });
    await writeSkill(scopeRoot(roots, 'project-agents'), 'sample');

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
    });

    expect(catalog.snapshot.effectiveByName.get('sample')?.source.scope).toBe('project-agents');
    expect(catalog.snapshot.quarantined).toEqual([
      expect.objectContaining({
        name: 'sample',
        source: expect.objectContaining({ scope: 'project-agentcode' }),
        diagnostics: [expect.objectContaining({ code: 'missing_visible_tool' })],
      }),
    ]);
  });

  it('quarantines malformed user/project candidates, then restores them on a complete reload', async () => {
    const roots = await createRoots();
    const projectSkills = scopeRoot(roots, 'project-agentcode');
    await writeSkill(projectSkills, 'sample', { yaml: '---\nname: [\n---\nbody' });
    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
    });
    expect(catalog.snapshot.effectiveByName.has('sample')).toBe(false);
    expect(catalog.snapshot.quarantined[0]?.diagnostics[0]?.code).toBe('invalid_yaml');

    await writeSkill(projectSkills, 'sample');
    const reloaded = await catalog.reload();

    expect(reloaded.generation).toBe(2);
    expect(reloaded.effectiveByName.get('sample')?.source.scope).toBe('project-agentcode');
    expect(reloaded.quarantined).toEqual([]);
    const unchanged = await catalog.reload();
    expect(unchanged).toBe(reloaded);
    expect(unchanged.generation).toBe(2);
  });

  it('treats an invalid bundled skill as a startup-fatal package error', async () => {
    const roots = await createRoots();
    await writeSkill(roots.bundledRoot, 'sample', { visibleTools: 'missing_tool' });

    await expect(
      SkillCatalog.open({
        projectRoot: roots.projectRoot,
        homeDir: roots.homeDir,
        bundledRoot: roots.bundledRoot,
        toolRegistry: registry('read_file'),
      }),
    ).rejects.toMatchObject({
      name: 'SkillCatalogStartupError',
      code: 'bundled_skill_invalid',
      skillName: 'sample',
      source: 'bundled/sample',
      field: 'metadata.agentcode.visible-tools',
      missingTools: ['missing_tool'],
      diagnostics: [
        expect.objectContaining({
          code: 'missing_visible_tool',
          field: 'metadata.agentcode.visible-tools',
          message: expect.stringContaining('missing_tool'),
        }),
      ],
    } satisfies Partial<SkillCatalogStartupError>);
  });

  it('captures a fixed startup tool universe, including hidden MCP names, for every reload', async () => {
    const roots = await createRoots();
    const projectSkills = scopeRoot(roots, 'project-agentcode');
    await writeSkill(projectSkills, 'sample', { visibleTools: 'server__hidden' });
    const mutableTools = [tool('read_file')];
    const toolRegistry: ToolRegistry = {
      list: () => mutableTools,
      get: (name) => mutableTools.find((entry) => entry.name === name),
      getProviderDeclarations: () => [],
      filterByRisk: () => toolRegistry,
    };
    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry,
    });
    expect(catalog.snapshot.effectiveByName.has('sample')).toBe(false);

    mutableTools.push(tool('server__hidden'));
    await catalog.reload();
    expect(catalog.snapshot.effectiveByName.has('sample')).toBe(false);

    const restarted = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry,
    });
    expect(restarted.snapshot.effectiveByName.has('sample')).toBe(true);
  });

  it('keeps source IDs and effective ordering stable when absolute roots and creation order change', async () => {
    const left = await createRoots();
    const right = await createRoots();
    await writeSkill(scopeRoot(left, 'project-agentcode'), 'zeta');
    await writeSkill(scopeRoot(left, 'project-agentcode'), 'alpha');
    await writeSkill(scopeRoot(right, 'project-agentcode'), 'alpha');
    await writeSkill(scopeRoot(right, 'project-agentcode'), 'zeta');

    const [leftCatalog, rightCatalog] = await Promise.all([
      SkillCatalog.open({ ...left, toolRegistry: registry('read_file') }),
      SkillCatalog.open({ ...right, toolRegistry: registry('read_file') }),
    ]);

    expect([...leftCatalog.snapshot.effectiveByName.keys()]).toEqual(['alpha', 'zeta']);
    expect([...rightCatalog.snapshot.effectiveByName.keys()]).toEqual(['alpha', 'zeta']);
    expect(
      [...leftCatalog.snapshot.effectiveByName.values()].map((definition) => definition.source.sourceId),
    ).toEqual(
      [...rightCatalog.snapshot.effectiveByName.values()].map((definition) => definition.source.sourceId),
    );
    expect(JSON.stringify(leftCatalog.snapshot)).not.toContain(left.root);
  });

  it('reserves the rescan budget for bundled packages and reads only whole stable candidates at N-1/N/N+1', async () => {
    const roots = await createRoots();
    const projectSkills = scopeRoot(roots, 'project-agentcode');
    await mkdir(projectSkills, { recursive: true });
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
      await mkdir(join(projectSkills, name));
    }
    await mkdir(join(roots.bundledRoot, 'bundled-sample'));
    const reader = new BudgetReader({
      'bundled-sample': 8 * 1024 * 1024,
      a: 8 * 1024 * 1024,
      b: 8 * 1024 * 1024,
      c: 8 * 1024 * 1024,
      d: 8 * 1024 * 1024,
      e: 8 * 1024 * 1024,
      f: 8 * 1024 * 1024,
      g: 8 * 1024 * 1024 - 1,
      h: 1,
      i: 1,
    });

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
      packageReader: reader,
    });

    expect(reader.readNames).toEqual(['bundled-sample', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(reader.readNames).not.toContain('i');
    expect(catalog.snapshot.quarantined).toEqual([
      expect.objectContaining({
        name: 'i',
        diagnostics: [expect.objectContaining({ code: 'rescan_budget_exhausted' })],
      }),
    ]);
  });

  it('quarantines candidate overflow deterministically and recovers after shrink', async () => {
    const roots = await createRoots();
    const projectSkills = scopeRoot(roots, 'project-agentcode');
    await mkdir(projectSkills, { recursive: true });
    const names = Array.from({ length: SKILL_LIMITS.maxCandidatesPerRoot + 2 }, (_, index) =>
      `skill-${String(index).padStart(3, '0')}`,
    );
    for (const name of [...names].reverse()) await mkdir(join(projectSkills, name));
    const reader = new BudgetReader(Object.fromEntries(names.map((name) => [name, 1])));

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
      packageReader: reader,
    });

    expect(reader.inspectedNames).toEqual(names.slice(0, SKILL_LIMITS.maxCandidatesPerRoot));
    expect(catalog.getWatchPlan().candidateDirectories).toHaveLength(names.length);
    expect(catalog.snapshot.quarantined).toEqual([
      expect.objectContaining({
        name: 'skill-128',
        diagnostics: [expect.objectContaining({ code: 'candidate_limit_exceeded' })],
      }),
      expect.objectContaining({
        name: 'skill-129',
        diagnostics: [expect.objectContaining({ code: 'candidate_limit_exceeded' })],
      }),
    ]);

    await Promise.all([
      rm(join(projectSkills, 'skill-128'), { recursive: true }),
      rm(join(projectSkills, 'skill-129'), { recursive: true }),
    ]);
    reader.inspectedNames.length = 0;
    const restored = await catalog.reload();

    expect(reader.inspectedNames).toHaveLength(SKILL_LIMITS.maxCandidatesPerRoot);
    expect(catalog.getWatchPlan().candidateDirectories).toHaveLength(SKILL_LIMITS.maxCandidatesPerRoot);
    expect(restored.diagnostics).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'candidate_limit_exceeded' })]),
    );
  }, 15_000);

  it('treats an oversized bundled root as startup fatal before inspecting any package', async () => {
    const roots = await createRoots();
    const names = Array.from({ length: SKILL_LIMITS.maxCandidatesPerRoot + 1 }, (_, index) =>
      `skill-${String(index).padStart(3, '0')}`,
    );
    await Promise.all(names.map((name) => mkdir(join(roots.bundledRoot, name))));
    const reader = new BudgetReader(Object.fromEntries(names.map((name) => [name, 1])));

    await expect(
      SkillCatalog.open({
        projectRoot: roots.projectRoot,
        homeDir: roots.homeDir,
        bundledRoot: roots.bundledRoot,
        toolRegistry: registry('read_file'),
        packageReader: reader,
      }),
    ).rejects.toMatchObject({
      name: 'SkillCatalogStartupError',
      code: 'bundled_skill_invalid',
      source: 'bundled',
      diagnostics: [expect.objectContaining({ code: 'candidate_limit_exceeded' })],
    });
    expect(reader.inspectedNames).toEqual([]);
  });

  it('does not count bounded non-candidate entries as candidate packages', async () => {
    const roots = await createRoots();
    const projectSkills = scopeRoot(roots, 'project-agentcode');
    await mkdir(projectSkills, { recursive: true });
    await Promise.all(
      Array.from({ length: SKILL_LIMITS.maxCandidatesPerRoot + 1 }, (_, index) =>
        writeFile(join(projectSkills, `noise-${String(index).padStart(3, '0')}.txt`), ''),
      ),
    );
    await mkdir(join(projectSkills, 'kept'));
    const reader = new BudgetReader({ kept: 1 });

    const catalog = await SkillCatalog.open({
      projectRoot: roots.projectRoot,
      homeDir: roots.homeDir,
      bundledRoot: roots.bundledRoot,
      toolRegistry: registry('read_file'),
      packageReader: reader,
    });

    expect(reader.inspectedNames).toEqual(['kept']);
    expect(catalog.snapshot.effectiveByName.has('kept')).toBe(true);
    expect(catalog.snapshot.diagnostics).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'candidate_limit_exceeded' })]),
    );
  });
});

class BudgetReader implements SkillPackageReaderPort {
  readonly inspectedNames: string[] = [];
  readonly readNames: string[] = [];

  constructor(private readonly bytesByName: Readonly<Record<string, number>>) {}

  async inspectPackage(input: ReadSkillPackageInput): Promise<SkillPackagePreflightResult> {
    const name = input.relativePackagePath;
    this.inspectedNames.push(name);
    return {
      ok: true,
      preflight: {
        declaredBytes: this.bytesByName[name] ?? 1,
        entryCount: 1,
        fingerprint: `fingerprint:${name}`,
      },
    };
  }

  async readPackage(input: ReadSkillPackageInput) {
    const name = input.relativePackagePath;
    this.readNames.push(name);
    return { ok: true as const, snapshot: fakeSnapshot(input.scope, name), diagnostics: [] };
  }

  async readResource(): Promise<SkillResourceReadResult> {
    return {
      ok: false,
      error: { code: 'not_used', message: 'not used', retryable: false },
    };
  }
}

function fakeSnapshot(scope: SkillScope, name: string): SkillPackageSnapshot {
  const packageHash = name.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/gu, 'a');
  const source = {
    scope,
    sourceId: `${scope}:${name}:${name}`,
    relativePackagePath: name,
    label: scope,
  } as const;
  const definition = Object.freeze({
    name,
    description: `Use ${name} when requested.`,
    body: `# ${name}`,
    metadata: Object.freeze({
      'agentcode.execution': 'shared',
      'agentcode.visible-tools': 'read_file',
    }),
    allowedTools: Object.freeze([]),
    allowedToolsAuthoritative: false,
    execution: 'shared',
    visibleTools: Object.freeze(['read_file']),
    history: 'none',
    placeholders: Object.freeze([]),
    source,
    definitionHash: packageHash,
    packageHash,
    resources: Object.freeze([]),
  }) satisfies SkillDefinition;
  return Object.freeze({
    definition,
    source,
    definitionHash: packageHash,
    packageHash,
    resources: definition.resources,
  });
}
