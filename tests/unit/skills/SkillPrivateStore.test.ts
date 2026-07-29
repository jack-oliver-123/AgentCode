import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SkillMaterializationReadError,
  SkillPackageReader,
  SkillPrivateStore,
  type WindowsAclPort,
} from '../../../src/app/skills/index.js';

const SKILL = `---
name: sample
description: Materialize a resource when a sample task is requested.
metadata:
  agentcode.execution: isolated
  agentcode.visible-tools: run_command
---
# Sample
`;

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-private-store-'));
  const packageRoot = join(root, 'packages');
  const packageDirectory = join(packageRoot, 'sample');
  const privateRoot = join(root, 'private');
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(packageDirectory, 'SKILL.md'), SKILL);
  await writeFile(join(packageDirectory, 'script.bin'), Buffer.from([0, 1, 2, 255]));
  const reader = new SkillPackageReader();
  const packageResult = await reader.readPackage({
    root: packageRoot,
    relativePackagePath: 'sample',
    scope: 'project-agentcode',
  });
  if (!packageResult.ok) throw new Error(JSON.stringify(packageResult));
  return { root, privateRoot, reader, snapshot: packageResult.snapshot };
}

describe('SkillPrivateStore', () => {
  it('creates a fresh owner-private copy for every materialization', async () => {
    const fixture = await createFixture();
    const acl = createRecordingAcl();
    let id = 0;
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'win32',
      windowsAcl: acl.port,
      createId: () => `materialization_${++id}`,
    });

    const first = await store.materialize(fixture.snapshot, 'script.bin');
    expect(first).toMatchObject({
      kind: 'materialized',
      materializationId: 'materialization_1',
      size: 4,
      mutableBySessionOwner: true,
      packageHash: fixture.snapshot.packageHash,
    });
    expect(first.path).not.toContain('packages');
    expect(await readFile(first.path)).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(first).not.toHaveProperty('executedSha256');

    await writeFile(first.path, 'owner changed this copy');
    const second = await store.materialize(fixture.snapshot, 'script.bin');
    expect(second.materializationId).toBe('materialization_2');
    expect(second.path).not.toBe(first.path);
    expect(await readFile(second.path)).toEqual(Buffer.from([0, 1, 2, 255]));
    expect(acl.securedRoots).toEqual([fixture.privateRoot]);
    expect(acl.verifiedChildren).toContain(first.path);
    expect(acl.verifiedChildren).toContain(second.path);
  });

  it('preserves typed package-reader errors before creating a materialization', async () => {
    const fixture = await createFixture();
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'win32',
      windowsAcl: createRecordingAcl().port,
    });

    await expect(store.materialize(fixture.snapshot, 'missing.bin')).rejects.toEqual(
      expect.objectContaining({
        name: 'SkillMaterializationReadError',
        resourceError: expect.objectContaining({ code: 'skill_resource_not_found' }),
      }),
    );
    await expect(store.materialize(fixture.snapshot, '../outside.bin')).rejects.toBeInstanceOf(
      SkillMaterializationReadError,
    );
  });

  it('fails closed before materialization when Windows ACL verification fails', async () => {
    const fixture = await createFixture();
    const acl = createRecordingAcl();
    acl.failRoot = true;

    await expect(
      SkillPrivateStore.open({
        safeRoot: fixture.root,
        root: fixture.privateRoot,
        reader: fixture.reader,
        platform: 'win32',
        windowsAcl: acl.port,
      }),
    ).rejects.toThrow('private workspace');
  });

  it('fails closed when a materialized child cannot be verified', async () => {
    const fixture = await createFixture();
    const acl = createRecordingAcl();
    acl.failChild = true;
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'win32',
      windowsAcl: acl.port,
    });

    await expect(store.materialize(fixture.snapshot, 'script.bin')).rejects.toThrow('private child');
  });

  it('enforces POSIX 0700 directories and 0600 files when running on POSIX', async () => {
    if (process.platform === 'win32') return;
    const fixture = await createFixture();
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'posix',
    });
    const materialized = await store.materialize(fixture.snapshot, 'script.bin');

    expect((await stat(fixture.privateRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(materialized.path)).mode & 0o777).toBe(0o600);
    if (typeof process.getuid === 'function') {
      expect((await stat(materialized.path)).uid).toBe(process.getuid());
    }
  });

  it('rejects a pre-existing unsafe POSIX root instead of trusting chmod alone', async () => {
    if (process.platform === 'win32') return;
    const fixture = await createFixture();
    await mkdir(fixture.privateRoot);
    await chmod(fixture.privateRoot, 0o777);
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'posix',
    });
    const materialized = await store.materialize(fixture.snapshot, 'script.bin');
    expect((await stat(fixture.privateRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(materialized.path)).mode & 0o777).toBe(0o600);
  });

  it('rejects a linked ancestor before creating or securing an external private root', async () => {
    const fixture = await createFixture();
    const externalRoot = await mkdtemp(join(tmpdir(), 'agentcode-private-store-external-'));
    const linkedAgentcodeRoot = join(fixture.root, '.agentcode');
    const requestedRoot = join(linkedAgentcodeRoot, 'skill-workspaces', 'session-1');
    const acl = createRecordingAcl();
    try {
      await symlink(externalRoot, linkedAgentcodeRoot, process.platform === 'win32' ? 'junction' : 'dir');

      await expect(
        SkillPrivateStore.open({
          safeRoot: fixture.root,
          root: requestedRoot,
          reader: fixture.reader,
          platform: 'win32',
          windowsAcl: acl.port,
        }),
      ).rejects.toThrow('private workspace');

      await expect(access(join(externalRoot, 'skill-workspaces'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(acl.securedRoots).toEqual([]);
    } finally {
      await rm(externalRoot, { recursive: true, force: true });
    }
  });

  it('rejects a linked materialization directory before writing outside the private root', async () => {
    const fixture = await createFixture();
    const externalRoot = await mkdtemp(join(tmpdir(), 'agentcode-materialized-external-'));
    const acl = createRecordingAcl();
    const store = await SkillPrivateStore.open({
      safeRoot: fixture.root,
      root: fixture.privateRoot,
      reader: fixture.reader,
      platform: 'win32',
      windowsAcl: acl.port,
      createId: () => 'linked-materialization',
    });
    try {
      await symlink(
        externalRoot,
        join(fixture.privateRoot, 'materialized'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      await expect(store.materialize(fixture.snapshot, 'script.bin')).rejects.toThrow('private child');
      await expect(access(join(externalRoot, 'linked-materialization'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(acl.verifiedChildren).toEqual([]);
    } finally {
      await rm(externalRoot, { recursive: true, force: true });
    }
  });
});

function createRecordingAcl(): {
  port: WindowsAclPort;
  securedRoots: string[];
  verifiedChildren: string[];
  failRoot: boolean;
  failChild: boolean;
} {
  const state = {
    securedRoots: [] as string[],
    verifiedChildren: [] as string[],
    failRoot: false,
    failChild: false,
    port: undefined as unknown as WindowsAclPort,
  };
  state.port = {
    async secureRoot(path) {
      if (state.failRoot) throw new Error('unsafe root ACL');
      state.securedRoots.push(path);
    },
    async verifyChild(_root, path) {
      if (state.failChild) throw new Error('unsafe child ACL');
      state.verifiedChildren.push(path);
    },
  };
  return state;
}
