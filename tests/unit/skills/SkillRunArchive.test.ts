import { access, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SkillRunArchive, encodedSkillRunRecordBytes } from '../../../src/app/skills/SkillRunArchive.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('SkillRunArchive', () => {
  it('创建 private append-only child archive，POSIX 下验证目录 0700/文件 0600', async () => {
    const root = await tempRoot();
    const archive = await SkillRunArchive.open({ workspaceRoot: root, skillRunId: 'run-1', platform: 'posix' });

    await expect(archive.append({ type: 'started', at: 1 })).resolves.toEqual({ status: 'appended' });
    await archive.finish({ type: 'completed', summary: 'done', at: 2 });

    const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines.map(({ type }) => type)).toEqual(['started', 'completed']);
    if (process.platform !== 'win32') {
      expect((await stat(join(root, 'archive'))).mode & 0o777).toBe(0o700);
      expect((await stat(archive.filePath)).mode & 0o777).toBe(0o600);
    }
  });

  it('普通 record admission 在 current + record + terminal reserve 的 N-1/N/N+1 边界精确执行', async () => {
    const limits = { maxArchiveBytes: 1024, terminalReserveBytes: 128, maxNonterminalRecordBytes: 900, operationAllowanceBytes: 256 };
    const record = { type: 'event', content: '' };
    const overhead = encodedSkillRunRecordBytes(record);
    const exact = { ...record, content: 'x'.repeat(1024 - 128 - overhead) };
    expect(encodedSkillRunRecordBytes(exact) + 128).toBe(1024);

    const atLimit = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'at', limits, platform: 'posix' });
    await expect(atLimit.append(exact)).resolves.toEqual({ status: 'appended' });

    const overLimit = await SkillRunArchive.open({ workspaceRoot: await tempRoot(), skillRunId: 'over', limits, platform: 'posix' });
    await expect(overLimit.append({ ...exact, content: `${exact.content}x` })).resolves.toEqual({
      status: 'archive_limit',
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

    await expect(archive.append({ type: 'event', content: 'x'.repeat(200) })).resolves.toEqual({
      status: 'archive_limit',
    });
    await expect(archive.finish({ type: 'failed', reason: 'second terminal' })).resolves.toEqual({
      status: 'already_terminal',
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
    await expect(atLimit.admitOperation({ operationId: 'provider-1' })).resolves.toMatchObject({ ok: true });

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

    await expect(admission.operation.append({ type: 'provider.chunk', content: 'x'.repeat(300) })).resolves.toEqual({
      status: 'archive_limit',
    });
    expect(controller.signal.aborted).toBe(true);
    expect(archive.state).toBe('terminal');
    const file = await readFile(archive.filePath, 'utf8');
    expect(file).toContain('operation.truncated');
    expect(file.match(/archive_limit/g)).toHaveLength(1);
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
    await expect(resumed.append({ type: 'resumed', at: 2 })).resolves.toEqual({ status: 'appended' });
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
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-archive-'));
  roots.push(root);
  return root;
}
