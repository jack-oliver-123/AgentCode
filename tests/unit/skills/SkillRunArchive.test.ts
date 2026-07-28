import { access, appendFile, link, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SkillRunArchive,
  encodedSkillRunRecordBytes,
  type SkillRunArchiveFileIo,
} from '../../../src/app/skills/SkillRunArchive.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('SkillRunArchive', () => {
  it('创建 private append-only child archive，POSIX 下验证目录 0700/文件 0600', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'run-1', platform: 'posix' });

    await expect(archive.append({ type: 'started', at: 1 })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'appended',
    });
    await archive.finish({ type: 'completed', summary: 'done', at: 2 });

    const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines.map(({ type }) => type)).toEqual(['started', 'completed']);
    if (process.platform !== 'win32') {
      expect((await stat(join(root, 'archive'))).mode & 0o777).toBe(0o700);
      expect((await stat(archive.filePath)).mode & 0o777).toBe(0o600);
    }
  });

  it('does not expose a new child archive until its directory entry is durable', async () => {
    const root = await tempRoot();
    const syncArchiveDirectory = vi.fn()
      .mockRejectedValueOnce(new Error('injected initial directory sync failure'))
      .mockResolvedValue(undefined);

    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'initial-directory-sync',
      platform: 'posix',
      syncArchiveDirectory,
    })).rejects.toThrow(/initial directory sync failure/i);
    expect(syncArchiveDirectory).toHaveBeenCalledTimes(1);

    const resumed = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'initial-directory-sync',
      platform: 'posix',
      resume: true,
      syncArchiveDirectory,
    });
    expect(syncArchiveDirectory).toHaveBeenCalledTimes(2);
    await expect(resumed.append({ type: 'started', at: 1 })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'appended',
    });
  });

  it('普通 record admission 在 current + record + terminal reserve 的 N-1/N/N+1 边界精确执行', async () => {
    const limits = { maxArchiveBytes: 1024, terminalReserveBytes: 128, maxNonterminalRecordBytes: 900, operationAllowanceBytes: 256 };
    const record = { type: 'event', content: '' };
    const overhead = encodedSkillRunRecordBytes(record);
    const exact = { ...record, content: 'x'.repeat(1024 - 128 - overhead) };
    expect(encodedSkillRunRecordBytes(exact) + 128).toBe(1024);

    const atLimit = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'at', limits, platform: 'posix' });
    await expect(atLimit.append(exact)).resolves.toMatchObject({ status: 'committed', outcome: 'appended' });

    const overLimit = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'over', limits, platform: 'posix' });
    await expect(overLimit.append({ ...exact, content: `${exact.content}x` })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'archive_limit',
    });
    expect(overLimit.state).toBe('terminal');
    expect((await readFile(overLimit.filePath, 'utf8')).trimEnd()).toContain('archive_limit');
  });

  it('单条非终态超过 256 KiB 等价上限时不写原记录并落唯一 archive_limit terminal', async () => {
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'record-limit',
      platform: 'posix',
      limits: { maxArchiveBytes: 2048, terminalReserveBytes: 256, maxNonterminalRecordBytes: 100, operationAllowanceBytes: 256 },
    });

    await expect(archive.append({ type: 'event', content: 'x'.repeat(200) })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'archive_limit',
    });
    await expect(archive.finish({ type: 'failed', reason: 'second terminal' })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'already_terminal',
    });
    const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('archive_limit');
  });

  it('operation admission 在 current + allowance + reserve 边界阻止副作用启动', async () => {
    const limits = { maxArchiveBytes: 1024, terminalReserveBytes: 128, maxNonterminalRecordBytes: 800, operationAllowanceBytes: 256 };
    const fillBase = { type: 'event', content: '' };
    const overhead = encodedSkillRunRecordBytes(fillBase);
    const exactFill = { ...fillBase, content: 'x'.repeat(1024 - 128 - 256 - overhead) };
    const atLimit = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'op-at', limits, platform: 'posix' });
    await atLimit.append(exactFill);
    const admittedAtLimit = await atLimit.admitOperation({ operationId: 'provider-1' });
    expect(admittedAtLimit).toMatchObject({ ok: true });
    if (admittedAtLimit.ok) await admittedAtLimit.operation.finish();

    const over = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'op-over', limits, platform: 'posix' });
    await over.append({ ...exactFill, content: `${exactFill.content}x` });
    const sideEffect = vi.fn();
    const admission = await over.admitOperation({ operationId: 'tool-1' });
    if (admission.ok) sideEffect();
    expect(admission).toEqual({ ok: false, reason: 'archive_limit' });
    expect(sideEffect).not.toHaveBeenCalled();
    expect(over.state).toBe('terminal');
  });

  it('Provider operation 耗尽 allowance 时 abort，写 bounded marker 与唯一终态', async () => {
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'allowance',
      platform: 'posix',
      limits: { maxArchiveBytes: 2048, terminalReserveBytes: 256, maxNonterminalRecordBytes: 1000, operationAllowanceBytes: 256 },
    });
    const controller = new AbortController();
    const admission = await archive.admitOperation({ operationId: 'provider-1', abortController: controller });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;

    await expect(admission.operation.append({ type: 'provider.chunk', content: 'x'.repeat(300) })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'archive_limit',
    });
    expect(controller.signal.aborted).toBe(true);
    expect(archive.state).toBe('terminal');
    const file = await readFile(archive.filePath, 'utf8');
    expect(file).toContain('operation.truncated');
    expect(file.match(/archive_limit/g)).toHaveLength(1);
  });

  it('freezes the archive when closing an allowance-exhausted operation is uncertain', async () => {
    const writtenHandles = new WeakSet<object>();
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'allowance-close-uncertain',
      platform: 'posix',
      limits: { maxArchiveBytes: 2048, terminalReserveBytes: 256, maxNonterminalRecordBytes: 1000, operationAllowanceBytes: 256 },
      io: {
        write: async (handle, buffer, offset, length, position) => {
          writtenHandles.add(handle);
          return handle.write(buffer, offset, length, position);
        },
        close: async (handle) => {
          await handle.close();
          if (writtenHandles.has(handle)) throw new Error('operation close outcome is uncertain');
        },
      },
    });
    const controller = new AbortController();
    const admission = await archive.admitOperation({ operationId: 'provider-close-failure', abortController: controller });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;

    await expect(admission.operation.append({ type: 'provider.chunk', content: 'x'.repeat(300) })).resolves.toEqual({
      status: 'uncertain',
    });
    await expect(admission.operation.finish()).resolves.toBeUndefined();
    expect(controller.signal.aborted).toBe(true);
    expect(archive.state).toBe('archive_io_uncertain');
    const file = await readFile(archive.filePath, 'utf8');
    expect(file).toContain('operation.truncated');
    expect(file).not.toContain('archive_limit');
  });

  it('无 terminal 的 child transcript 被识别为 interrupted', async () => {
    const archive = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'interrupted', platform: 'posix' });
    await archive.append({ type: 'started', at: 1 });

    const inspected = await SkillRunArchive.inspect(archive.filePath);
    expect(inspected.status).toBe('interrupted');
    expect(inspected.terminal).toBeUndefined();
    await expect(access(archive.filePath)).resolves.toBeUndefined();
  });

  it('reopens an interrupted child only for an explicit resume and preserves its byte budget', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'resume-me', platform: 'posix' });
    await archive.append({
      type: 'started',
      skillRunId: 'resume-me',
      name: 'test',
      sourceId: 'project:test',
      packageHash: 'a'.repeat(64),
      at: 1,
    });
    const before = archive.bytesWritten;

    const resumed = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'resume-me',
      platform: 'posix',
      resume: true,
    } as Parameters<typeof SkillRunArchive.open>[0] & { readonly resume: true });
    const recovery = (resumed as SkillRunArchive & {
      readonly recovery: { readonly status: string; readonly started?: { readonly skillRunId?: string } };
    }).recovery;

    expect(recovery).toMatchObject({ status: 'interrupted', started: { skillRunId: 'resume-me' } });
    expect(resumed.bytesWritten).toBe(before);
    await expect(resumed.append({ type: 'resumed', at: 2 })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'appended',
    });
    expect(resumed.bytesWritten).toBeGreaterThan(before);
  });

  it('rejects a linked archive directory before creating a child transcript outside the workspace', async () => {
    const root = await tempRoot();
    const externalRoot = await tempRoot();
    await symlink(externalRoot, join(root, 'archive'), process.platform === 'win32' ? 'junction' : 'dir');

    await expect(
      SkillRunArchive.open({
        workspaceRoot: root,
        skillRunId: 'linked-archive',
        platform: 'win32',
        windowsAcl: { secureRoot: async () => undefined, verifyChild: async () => undefined },
      }),
    ).rejects.toThrow();
    await expect(access(join(externalRoot, 'linked-archive.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('revalidates archive identity before operation admission and never writes through a replacement link', async () => {
    const root = await tempRoot();
    const externalRoot = await tempRoot();
    const externalFile = join(externalRoot, 'replace-link.jsonl');
    await writeFile(externalFile, 'outside\n', 'utf8');
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'replace-link', platform: 'posix' });
    const archiveDirectory = dirname(archive.filePath);
    await rename(archiveDirectory, `${archiveDirectory}.displaced`);
    await symlink(externalRoot, archiveDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    const sideEffect = vi.fn();

    const admission = await archive.admitOperation({ operationId: 'tool-replaced-link' });
    if (admission.ok) sideEffect();

    expect(admission).toEqual({ ok: false, reason: 'archive_io_uncertain' });
    expect(sideEffect).not.toHaveBeenCalled();
    await expect(readFile(externalFile, 'utf8')).resolves.toBe('outside\n');
    expect(archive.state).toBe('archive_io_uncertain');
  });

  it('rejects an ordinary-file replacement before operation admission', async () => {
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'replace-file',
      platform: 'posix',
    });
    await rename(archive.filePath, `${archive.filePath}.displaced`);
    await writeFile(archive.filePath, '', 'utf8');
    const sideEffect = vi.fn();

    const admission = await archive.admitOperation({ operationId: 'tool-replaced-file' });
    if (admission.ok) sideEffect();

    expect(admission).toEqual({ ok: false, reason: 'archive_io_uncertain' });
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('revalidates Windows ACL before operation admission', async () => {
    const root = await tempRoot();
    let drifted = false;
    const archive = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'acl-drift',
      platform: 'win32',
      windowsAcl: {
        secureRoot: async () => undefined,
        verifyChild: async () => {
          if (drifted) throw new Error('acl drift');
        },
      },
    });
    drifted = true;
    const sideEffect = vi.fn();

    const admission = await archive.admitOperation({ operationId: 'tool-acl-drift' });
    if (admission.ok) sideEffect();

    expect(admission).toEqual({ ok: false, reason: 'archive_io_uncertain' });
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it('uses one ACL-verified stable handle for an operation while revalidating its path identity', async () => {
    const root = await tempRoot();
    const verifyChild = vi.fn(async () => undefined);
    const openFile = vi.fn((path: string, flags: number) => open(path, flags));
    const archive = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'operation-acl-proof',
      platform: 'win32',
      windowsAcl: {
        secureRoot: async () => undefined,
        verifyChild,
      },
      io: { open: openFile },
    });
    verifyChild.mockClear();

    const admission = await archive.admitOperation({ operationId: 'provider-1' });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    await admission.operation.append({ type: 'provider.content.delta', delta: 'one' });
    await admission.operation.append({ type: 'provider.response.complete' });

    const displaced = `${archive.filePath}.displaced`;
    await rename(archive.filePath, displaced);
    await writeFile(archive.filePath, 'replacement\n', 'utf8');
    await expect(admission.operation.append({ type: 'provider.content.delta', delta: 'must not write' })).resolves.toEqual({
      status: 'uncertain',
      recordId: expect.any(String),
    });
    await admission.operation.finish();

    expect(verifyChild).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledOnce();
    await expect(readFile(archive.filePath, 'utf8')).resolves.toBe('replacement\n');
    expect(archive.state).toBe('archive_io_uncertain');
  });

  it('never truncates a replacement hardlink while repairing a torn tail on resume', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'repair-race', platform: 'posix' });
    await archive.append({ type: 'started', at: 1 });
    await appendFile(archive.filePath, '{"type":"partial"', 'utf8');
    const externalRoot = await tempRoot();
    const externalFile = join(externalRoot, 'outside.jsonl');
    await writeFile(externalFile, 'outside must survive\n', 'utf8');
    const displaced = `${archive.filePath}.displaced`;
    const afterArchiveRead = vi.fn(async () => {
      await rename(archive.filePath, displaced);
      await link(externalFile, archive.filePath);
    });

    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-race',
      platform: 'posix',
      resume: true,
      afterArchiveRead,
    } as Parameters<typeof SkillRunArchive.open>[0] & {
      readonly afterArchiveRead: () => Promise<void>;
    })).rejects.toThrow();

    expect(afterArchiveRead).toHaveBeenCalledOnce();
    await expect(readFile(externalFile, 'utf8')).resolves.toBe('outside must survive\n');
  });

  it('repairs a torn tail transactionally on resume and continues from the last complete line', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'repair-resume', platform: 'posix' });
    await archive.append({ type: 'started', at: 1 });
    const complete = await readFile(archive.filePath);
    await appendFile(archive.filePath, '{"type":"partial"', 'utf8');

    const resumed = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-resume',
      platform: 'posix',
      resume: true,
    });

    await expect(readFile(resumed.filePath)).resolves.toEqual(complete);
    await expect(resumed.append({ type: 'resumed', at: 2 })).resolves.toMatchObject({
      status: 'committed',
      outcome: 'appended',
    });
  });

  it('preserves the canonical repaired archive when final marker directory sync fails', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'repair-cleanup-sync', platform: 'posix' });
    await archive.append({ type: 'started', at: 1 });
    const complete = await readFile(archive.filePath);
    await appendFile(archive.filePath, '{"type":"partial"', 'utf8');
    let syncCalls = 0;
    const syncArchiveDirectory = vi.fn(async () => {
      syncCalls++;
      if (syncCalls === 3) throw new Error('injected final directory sync failure');
    });

    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-cleanup-sync',
      platform: 'posix',
      resume: true,
      syncArchiveDirectory,
    })).rejects.toThrow(/final directory sync failure/i);

    await expect(readFile(archive.filePath)).resolves.toEqual(complete);
    expect(syncArchiveDirectory).toHaveBeenCalledTimes(4);
    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-cleanup-sync',
      platform: 'posix',
      resume: true,
    })).rejects.toThrow(/unresolved torn-tail repair/i);
    await expect(readFile(archive.filePath)).resolves.toEqual(complete);
  });

  it('fails closed when the displaced child archive is replaced with identical bytes after canonical install', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-displaced-identity',
      platform: 'posix',
    });
    await archive.append({ type: 'started', at: 1 });
    await appendFile(archive.filePath, '{"type":"partial"', 'utf8');
    const afterArchiveRepairInstall = vi.fn(async ({ displacedPath }: { readonly displacedPath: string }) => {
      const content = await readFile(displacedPath);
      await rm(displacedPath);
      await writeFile(displacedPath, content);
    });

    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-displaced-identity',
      platform: 'posix',
      resume: true,
      afterArchiveRepairInstall,
    })).rejects.toThrow(/changed during torn-tail repair commit/i);

    expect(afterArchiveRepairInstall).toHaveBeenCalledOnce();
    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-displaced-identity',
      platform: 'posix',
      resume: true,
    })).rejects.toThrow(/unresolved torn-tail repair/i);
  });

  it('preserves the displaced archive when it changes at the torn-tail repair commit boundary', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'repair-commit-race', platform: 'posix' });
    await archive.append({ type: 'started', at: 1 });
    await appendFile(archive.filePath, '{"type":"partial"', 'utf8');
    const beforeArchiveRepairCommit = vi.fn(async () => {
      await appendFile(archive.filePath, 'concurrent-bytes', 'utf8');
    });

    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-commit-race',
      platform: 'posix',
      resume: true,
      beforeArchiveRepairCommit,
    } as Parameters<typeof SkillRunArchive.open>[0] & {
      readonly beforeArchiveRepairCommit: () => Promise<void>;
    })).rejects.toThrow(/changed/i);

    expect(beforeArchiveRepairCommit).toHaveBeenCalledOnce();
    const preserved = await readArchiveDirectory(join(root, 'archive'));
    expect(preserved).toContain('concurrent-bytes');
    await expect(SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'repair-commit-race',
      platform: 'posix',
      resume: true,
    })).rejects.toThrow(/unresolved torn-tail repair/i);
  });

  it('reconciles write failures as not_committed and retries the same stable record exactly once', async () => {
    let failWrite = true;
    const io: Partial<SkillRunArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (failWrite) {
          failWrite = false;
          throw new Error('before write');
        }
        return handle.write(buffer, offset, length, position);
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'not-committed',
      platform: 'posix',
      io,
    });
    const record = { type: 'started', at: 1 };

    const first = await archive.append(record);
    const second = await archive.append(record);

    expect(first).toMatchObject({ status: 'not_committed', recordId: expect.any(String) });
    expect(second).toMatchObject({ status: 'committed', outcome: 'appended', recordId: first.recordId });
    const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(1);
    expect(lines[0].recordId).toBe(first.recordId);
  });

  it('repairs a torn append before returning not_committed, then commits one record on retry', async () => {
    let tearWrite = true;
    const io: Partial<SkillRunArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (tearWrite) {
          tearWrite = false;
          await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
          throw new Error('torn write');
        }
        return handle.write(buffer, offset, length, position);
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'torn-repair',
      platform: 'posix',
      io,
    });
    const record = { type: 'started', at: 1 };

    await expect(archive.append(record)).resolves.toMatchObject({ status: 'not_committed' });
    await expect(readFile(archive.filePath, 'utf8')).resolves.toBe('');
    await expect(archive.append(record)).resolves.toMatchObject({ status: 'committed', outcome: 'appended' });
    expect((await readFile(archive.filePath, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
  });

  it('replaces the held operation handle after a torn append repair and retries the same record once', async () => {
    let tearWrite = true;
    const io: Partial<SkillRunArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (tearWrite) {
          tearWrite = false;
          await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
          throw new Error('torn operation write');
        }
        return handle.write(buffer, offset, length, position);
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'operation-torn-repair',
      platform: 'posix',
      io,
    });
    const admission = await archive.admitOperation({ operationId: 'provider-1' });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    const record = { type: 'provider.content.delta', delta: 'one' };

    const first = await admission.operation.append(record);
    const second = await admission.operation.append(record);
    await admission.operation.finish();

    expect(first).toMatchObject({ status: 'not_committed', recordId: expect.any(String) });
    expect(second).toMatchObject({ status: 'committed', outcome: 'appended', recordId: first.recordId });
    const records = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(records).toHaveLength(1);
    expect(records[0].recordId).toBe(first.recordId);
  });

  it('never truncates bytes appended at the reconciliation repair commit boundary', async () => {
    let tearWrite = true;
    let archivePath = '';
    const io: Partial<SkillRunArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (tearWrite) {
          tearWrite = false;
          await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
          throw new Error('torn write');
        }
        return handle.write(buffer, offset, length, position);
      },
    };
    const beforeArchiveRepairCommit = vi.fn(async () => {
      await appendFile(archivePath, 'concurrent-bytes', 'utf8');
    });
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({
      workspaceRoot: root,
      skillRunId: 'reconcile-commit-race',
      platform: 'posix',
      io,
      beforeArchiveRepairCommit,
    } as Parameters<typeof SkillRunArchive.open>[0] & {
      readonly beforeArchiveRepairCommit: () => Promise<void>;
    });
    archivePath = archive.filePath;

    await expect(archive.append({ type: 'started', at: 1 })).resolves.toMatchObject({ status: 'uncertain' });

    expect(beforeArchiveRepairCommit).toHaveBeenCalledOnce();
    expect(archive.state).toBe('archive_io_uncertain');
    const preserved = await readArchiveDirectory(join(root, 'archive'));
    expect(preserved).toContain('concurrent-bytes');
  });

  it('re-fsyncs a fully written record before reconciling it as committed', async () => {
    let syncCalls = 0;
    const io: Partial<SkillRunArchiveFileIo> = {
      sync: async (handle) => {
        syncCalls++;
        if (syncCalls === 1) throw new Error('sync did not run');
        await handle.sync();
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'sync-reconcile',
      platform: 'posix',
      io,
    });
    const terminal = { type: 'completed', summary: 'done', createdAt: 2 };

    await expect(archive.finish(terminal)).resolves.toMatchObject({ status: 'committed', outcome: 'appended' });
    expect(syncCalls).toBe(2);
    await expect(archive.finish(terminal)).resolves.toMatchObject({ status: 'committed', outcome: 'already_terminal' });
    const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines.filter((line) => line.type === 'completed')).toHaveLength(1);
  });

  it('freezes when a fully written record cannot be fsynced during reconciliation', async () => {
    const io: Partial<SkillRunArchiveFileIo> = {
      sync: async () => {
        throw new Error('fsync unavailable');
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'sync-still-uncertain',
      platform: 'posix',
      io,
    });

    await expect(archive.append({ type: 'started', at: 1 })).resolves.toMatchObject({ status: 'uncertain' });
    expect(archive.state).toBe('archive_io_uncertain');
  });

  it('freezes on unreadable reconciliation and refuses every later append or operation', async () => {
    const io: Partial<SkillRunArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
        throw new Error('write unavailable');
      },
      read: async () => {
        throw new Error('readback unavailable');
      },
    };
    const archive = await SkillRunArchive.open({
      workspaceRoot: await tempRoot(),
      skillRunId: 'uncertain',
      platform: 'posix',
      io,
    });

    await expect(archive.append({ type: 'started', at: 1 })).resolves.toMatchObject({ status: 'uncertain' });
    expect(archive.state).toBe('archive_io_uncertain');
    await expect(archive.append({ type: 'event', at: 2 })).resolves.toMatchObject({ status: 'uncertain' });
    await expect(archive.admitOperation({ operationId: 'blocked' })).resolves.toEqual({
      ok: false,
      reason: 'archive_io_uncertain',
    });
  });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-archive-'));
  roots.push(root);
  return root;
}

async function readArchiveDirectory(directory: string): Promise<string> {
  const entries = await readdir(directory);
  const contents = await Promise.all(entries.map((entry) => readFile(join(directory, entry), 'utf8')));
  return contents.join('\n');
}
