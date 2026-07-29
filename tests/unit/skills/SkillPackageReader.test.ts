import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  SKILL_LIMITS,
  SkillPackageReader,
  normalizeSkillResourcePath,
} from '../../../src/app/skills/index.js';
import type { SkillPackageSnapshot } from '../../../src/app/skills/types.js';

const VALID_SKILL = `---
name: sample
description: Read package resources when a sample task is requested.
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
---
# Sample
`;

async function createPackage(): Promise<{ root: string; packageDirectory: string }> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-package-'));
  const packageDirectory = join(root, 'sample');
  await mkdir(packageDirectory);
  await writeFile(join(packageDirectory, 'SKILL.md'), VALID_SKILL, 'utf8');
  return { root, packageDirectory };
}

async function readSample(reader: SkillPackageReader, root: string) {
  return reader.readPackage({
    root,
    relativePackagePath: 'sample',
    scope: 'project-agentcode',
  });
}

async function inspectSample(reader: SkillPackageReader, root: string) {
  return reader.inspectPackage({
    root,
    relativePackagePath: 'sample',
    scope: 'project-agentcode',
  });
}

describe('SkillPackageReader', () => {
  it('builds a deterministic typed manifest and canonical package hash without exposing local paths', async () => {
    const { root, packageDirectory } = await createPackage();
    await mkdir(join(packageDirectory, 'references'));
    await writeFile(join(packageDirectory, 'references', 'guide.txt'), 'hello\n', 'utf8');
    await writeFile(join(packageDirectory, 'asset.bin'), Buffer.from([0, 255, 1]));
    const reader = new SkillPackageReader();

    const result = await readSample(reader, root);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.resources).toEqual([
      {
        path: 'asset.bin',
        type: 'file',
        size: 3,
        sha256: sha256(Buffer.from([0, 255, 1])),
      },
      { path: 'references', type: 'directory', size: 0, sha256: null },
      {
        path: 'references/guide.txt',
        type: 'file',
        size: 6,
        sha256: sha256(Buffer.from('hello\n')),
      },
    ]);
    expect(result.snapshot.definitionHash).toBe(sha256(Buffer.from(VALID_SKILL)));
    expect(result.snapshot.definitionHash).toBe(
      '412527316edeeac58dc8fd7d1bae29d8218eff471057bb12fed2936cbd512d9c',
    );
    expect(result.snapshot.packageHash).toBe(
      sha256(
        Buffer.from(
          JSON.stringify({
            schema: 'agentcode-skill-package-v1',
            definitionHash: result.snapshot.definitionHash,
            resources: result.snapshot.resources,
          }),
        ),
      ),
    );
    expect(result.snapshot.packageHash).toBe(
      '84f4c27c2e6d5b7c1fae5eacdd7b84e3f6ea3fcce8a908ef19af833b76c56143',
    );
    expect(result.snapshot.source).toEqual({
      scope: 'project-agentcode',
      sourceId: 'project-agentcode:sample:sample',
      relativePackagePath: 'sample',
      label: 'project .agentcode',
    });
    expect(result.snapshot.definition.packageHash).toBe(result.snapshot.packageHash);
    expect(result.snapshot.definition.resources).toBe(result.snapshot.resources);
    expect(Object.isFrozen(result.snapshot)).toBe(true);
    expect(Object.isFrozen(result.snapshot.resources)).toBe(true);
    expect(JSON.stringify(result.snapshot)).not.toContain(root);
    expect(JSON.stringify(result.snapshot)).not.toContain(packageDirectory);
    expect(result.snapshot.packageHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.snapshot.definitionHash).toMatch(/^[0-9a-f]{64}$/u);
    for (const entry of result.snapshot.resources) {
      if (entry.type === 'file') expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it('produces the same package hash regardless of file creation order', async () => {
    const left = await createPackage();
    const right = await createPackage();
    await mkdir(join(left.packageDirectory, 'z'));
    await writeFile(join(left.packageDirectory, 'z', 'last.txt'), 'last');
    await writeFile(join(left.packageDirectory, 'a.txt'), 'first');
    await writeFile(join(right.packageDirectory, 'a.txt'), 'first');
    await mkdir(join(right.packageDirectory, 'z'));
    await writeFile(join(right.packageDirectory, 'z', 'last.txt'), 'last');
    const reader = new SkillPackageReader();

    const leftResult = await readSample(reader, left.root);
    const rightResult = await readSample(reader, right.root);

    expect(leftResult.ok && leftResult.snapshot.packageHash).toBe(
      rightResult.ok && rightResult.snapshot.packageHash,
    );
  });

  it('reads a pinned resource from a held handle and rejects snapshot drift', async () => {
    const { root, packageDirectory } = await createPackage();
    const resourcePath = join(packageDirectory, 'guide.txt');
    await writeFile(resourcePath, 'version-one', 'utf8');
    const reader = new SkillPackageReader();
    const packageResult = await readSample(reader, root);
    expect(packageResult.ok).toBe(true);
    if (!packageResult.ok) return;

    const firstRead = await reader.readResource(packageResult.snapshot, 'guide.txt');
    expect(firstRead).toMatchObject({
      ok: true,
      size: 11,
      resourceHash: sha256(Buffer.from('version-one')),
      packageHash: packageResult.snapshot.packageHash,
    });
    if (firstRead.ok) expect(firstRead.buffer.toString('utf8')).toBe('version-one');

    await writeFile(resourcePath, 'version-two', 'utf8');
    const staleRead = await reader.readResource(packageResult.snapshot, 'guide.txt');
    expect(staleRead).toMatchObject({ ok: false, error: { code: 'stale_skill_resource' } });
    expect(JSON.stringify(staleRead)).not.toContain(root);
    expect(JSON.stringify(staleRead)).not.toContain('version-two');
  });

  it('keeps package locations as opaque snapshot capabilities instead of global hash entries', async () => {
    const { root, packageDirectory } = await createPackage();
    await writeFile(join(packageDirectory, 'guide.txt'), 'pinned', 'utf8');
    const reader = new SkillPackageReader();
    const packageResult = await readSample(reader, root);
    expect(packageResult.ok).toBe(true);
    if (!packageResult.ok) return;

    const clonedDefinition = Object.freeze({ ...packageResult.snapshot.definition });
    const inMemoryClone: SkillPackageSnapshot = Object.freeze({
      ...packageResult.snapshot,
      definition: clonedDefinition,
    });
    await expect(reader.readResource(inMemoryClone, 'guide.txt')).resolves.toMatchObject({ ok: true });

    const forged = JSON.parse(JSON.stringify(packageResult.snapshot)) as SkillPackageSnapshot;
    await expect(reader.readResource(forged, 'guide.txt')).resolves.toMatchObject({
      ok: false,
      error: { code: 'stale_skill_package' },
    });
  });

  it('rejects a package when directory membership changes after file reads', async () => {
    const { root, packageDirectory } = await createPackage();
    const reader = new SkillPackageReader({
      afterFilesRead: async () => {
        await writeFile(join(packageDirectory, 'late.txt'), 'late', 'utf8');
      },
    });

    await expect(readSample(reader, root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'candidate_changed_during_scan' })],
    });
  });

  it('fails closed when the package root is replaced between lstat and realpath', async () => {
    const original = await createPackage();
    const external = await createPackage();
    await writeFile(
      join(external.packageDirectory, 'SKILL.md'),
      VALID_SKILL.replace('Read package resources', 'Read external resources'),
      'utf8',
    );
    const displacedRoot = `${original.root}-displaced`;
    const reader = new SkillPackageReader({
      afterRootLstat: async () => {
        await rename(original.root, displacedRoot);
        await symlink(external.root, original.root, process.platform === 'win32' ? 'junction' : 'dir');
      },
    });

    await expect(readSample(reader, original.root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'candidate_changed_during_scan' })],
    });
  });

  it('fails closed when the package root is replaced after package scanning', async () => {
    const original = await createPackage();
    const external = await createPackage();
    const displacedRoot = `${original.root}-displaced`;
    const afterFilesRead = vi.fn();
    const reader = new SkillPackageReader({
      afterPackageScan: async () => {
        await rename(original.root, displacedRoot);
        await symlink(external.root, original.root, process.platform === 'win32' ? 'junction' : 'dir');
      },
      afterFilesRead,
    });

    await expect(readSample(reader, original.root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'candidate_changed_during_scan' })],
    });
    expect(afterFilesRead).not.toHaveBeenCalled();
  });

  it('fails closed when the package directory is replaced after canonicalization', async () => {
    const original = await createPackage();
    const external = await createPackage();
    const displacedPackage = `${original.packageDirectory}-displaced`;
    const reader = new SkillPackageReader({
      afterPackageRealpath: async () => {
        await rename(original.packageDirectory, displacedPackage);
        await symlink(
          external.packageDirectory,
          original.packageDirectory,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      },
    } as ConstructorParameters<typeof SkillPackageReader>[0] & {
      readonly afterPackageRealpath: () => Promise<void>;
    });

    await expect(readSample(reader, original.root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'candidate_changed_during_scan' })],
    });
  });

  it('rejects a pinned resource when its root and package path are replaced with identical bytes', async () => {
    const original = await createPackage();
    const external = await createPackage();
    await writeFile(join(original.packageDirectory, 'guide.txt'), 'same bytes', 'utf8');
    await writeFile(join(external.packageDirectory, 'guide.txt'), 'same bytes', 'utf8');
    const reader = new SkillPackageReader();
    const result = await readSample(reader, original.root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const displacedRoot = `${original.root}-displaced`;
    await rename(original.root, displacedRoot);
    await symlink(external.root, original.root, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(reader.readResource(result.snapshot, 'guide.txt')).resolves.toMatchObject({ ok: false });
  });

  it.each([
    ['', 'invalid_resource_path'],
    ['/absolute.txt', 'invalid_resource_path'],
    ['C:\\secret.txt', 'invalid_resource_path'],
    ['\\\\server\\share\\secret.txt', 'invalid_resource_path'],
    ['../secret.txt', 'invalid_resource_path'],
    ['a/../secret.txt', 'invalid_resource_path'],
    ['a\\secret.txt', 'invalid_resource_path'],
    ['a//secret.txt', 'invalid_resource_path'],
    ['a/./secret.txt', 'invalid_resource_path'],
    [`a/${String.fromCharCode(0)}.txt`, 'invalid_resource_path'],
  ])('rejects unsafe resource path %j before reading', (path, code) => {
    expect(normalizeSkillResourcePath(path)).toMatchObject({ ok: false, error: { code } });
  });

  it('隔离包含资源 API 不接受的控制字符文件名的整个 package', async () => {
    const { root, packageDirectory } = await createPackage();
    await writeFile(join(packageDirectory, `control-${String.fromCharCode(0x7f)}.txt`), 'unsafe');

    const result = await readSample(new SkillPackageReader(), root);

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'unsafe_package_entry' })],
    });
  });

  it.skipIf(process.platform === 'win32')(
    '隔离包含反斜杠文件名的整个 package',
    async () => {
      const { root, packageDirectory } = await createPackage();
      await writeFile(join(packageDirectory, 'back\\slash.txt'), 'unsafe');

      const result = await readSample(new SkillPackageReader(), root);

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: 'unsafe_package_entry' })],
      });
    },
  );

  it('returns typed errors for unknown and directory resources', async () => {
    const { root, packageDirectory } = await createPackage();
    await mkdir(join(packageDirectory, 'references'));
    const reader = new SkillPackageReader();
    const result = await readSample(reader, root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await expect(reader.readResource(result.snapshot, 'missing.txt')).resolves.toMatchObject({
      ok: false,
      error: { code: 'skill_resource_not_found' },
    });
    await expect(reader.readResource(result.snapshot, 'references')).resolves.toMatchObject({
      ok: false,
      error: { code: 'skill_resource_not_file' },
    });
  });

  it('rejects hard-linked resources', async () => {
    const { root, packageDirectory } = await createPackage();
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'linked', 'utf8');
    await link(outside, join(packageDirectory, 'linked.txt'));

    const result = await readSample(new SkillPackageReader(), root);

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'unsafe_package_entry' })],
    });
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('rejects symbolic links without following them', async () => {
    const { root, packageDirectory } = await createPackage();
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'linked', 'utf8');
    try {
      await symlink(outside, join(packageDirectory, 'linked.txt'), 'file');
    } catch (error) {
      if (process.platform === 'win32' && isNodeError(error) && error.code === 'EPERM') return;
      throw error;
    }

    const result = await readSample(new SkillPackageReader(), root);

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'unsafe_package_entry' })],
    });
  });

  it('rejects files and package layouts above normative limits', async () => {
    const oversized = await createPackage();
    await writeFile(
      join(oversized.packageDirectory, 'too-large.bin'),
      Buffer.alloc(SKILL_LIMITS.maxResourceBytes + 1),
    );
    const oversizedResult = await readSample(new SkillPackageReader(), oversized.root);
    expect(oversizedResult).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'resource_too_large' })],
    });

    const deep = await createPackage();
    let directory = deep.packageDirectory;
    for (let depth = 0; depth <= SKILL_LIMITS.maxRelativeDepth; depth++) {
      directory = join(directory, `d${depth}`);
      await mkdir(directory);
    }
    await writeFile(join(directory, 'deep.txt'), 'deep');
    const deepResult = await readSample(new SkillPackageReader(), deep.root);
    expect(deepResult).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'package_depth_exceeded' })],
    });
  });

  it('enforces the global package entry budget across nested directories at N-1/N/N+1', async () => {
    const fixture = await createPackage();
    const nested = join(fixture.packageDirectory, 'nested');
    await mkdir(nested);
    await Promise.all(
      Array.from({ length: SKILL_LIMITS.maxEntriesPerPackage - 3 }, (_, index) =>
        writeFile(join(nested, `resource-${String(index).padStart(3, '0')}.txt`), ''),
      ),
    );
    const reader = new SkillPackageReader();

    await expect(inspectSample(reader, fixture.root)).resolves.toMatchObject({
      ok: true,
      preflight: { entryCount: SKILL_LIMITS.maxEntriesPerPackage - 1 },
    });
    await writeFile(join(nested, 'resource-at-limit.txt'), '');
    await expect(inspectSample(reader, fixture.root)).resolves.toMatchObject({
      ok: true,
      preflight: { entryCount: SKILL_LIMITS.maxEntriesPerPackage },
    });
    await writeFile(join(nested, 'resource-over-limit.txt'), '');
    await expect(inspectSample(reader, fixture.root)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'package_entry_limit_exceeded' })],
    });
  }, 15_000);

  it('returns copied buffers so callers cannot mutate pinned package state', async () => {
    const { root, packageDirectory } = await createPackage();
    await writeFile(join(packageDirectory, 'data.txt'), 'original');
    const reader = new SkillPackageReader();
    const packageResult = await readSample(reader, root);
    expect(packageResult.ok).toBe(true);
    if (!packageResult.ok) return;

    const first = await reader.readResource(packageResult.snapshot, 'data.txt');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    first.buffer.fill(0);
    const second = await reader.readResource(packageResult.snapshot, 'data.txt');
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.buffer.toString('utf8')).toBe('original');
  });
});

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
