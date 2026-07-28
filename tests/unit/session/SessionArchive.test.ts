import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { ChatMessage as ProviderChatMessage } from '../../../src/providers/types.js';
import {
  SessionArchive,
  type SessionArchiveFileIo,
  type SkillSessionArchiveActivity,
  type SkillTurnEnvelopeInput,
} from '../../../src/session/SessionArchive.js';

describe('SessionArchive', () => {
  it('AC3: 按 JSONL 追加完整消息 schema，并只给文本消息写入 _ui', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    let id = 0;
    try {
      const archive = new SessionArchive({
        sessionsDir,
        now: () => 1_700_000_000_000,
        createUiId: (author) => `${author}-${++id}`,
        randomHex: () => 'a1b2',
      });
      const firstBatch: ProviderChatMessage[] = [
        { role: 'user', content: '读取文件' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call-1', name: 'read_file', argumentsText: '{"path":"README.md"}' }],
        },
      ];
      const secondBatch: ProviderChatMessage[] = [
        { role: 'tool', toolCallId: 'call-1', toolName: 'read_file', content: 'ok', isError: false },
        { role: 'assistant', content: '读取完成' },
      ];

      await archive.append(firstBatch);
      await archive.append(secondBatch);

      expect(archive.sessionId).toMatch(/^\d{8}-\d{6}-a1b2$/);
      expect(archive.filePath).toBe(join(sessionsDir, `${archive.sessionId}.jsonl`));
      const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatchObject({
        role: 'user',
        content: '读取文件',
        _ts: 1_700_000_000_000,
        _ui: { id: 'user-1', createdAt: 1_700_000_000_000, author: 'user' },
      });
      expect(lines[1]).toMatchObject({ role: 'assistant', toolCalls: [{ id: 'call-1' }] });
      expect(lines[1]).not.toHaveProperty('_ui');
      expect(lines[2]).toMatchObject({
        role: 'tool',
        toolCallId: 'call-1',
        toolName: 'read_file',
        isError: false,
      });
      expect(lines[2]).not.toHaveProperty('_ui');
      expect(lines[3]).toMatchObject({
        role: 'assistant',
        content: '读取完成',
        _ui: { id: 'agent-2', author: 'agent' },
      });

      if (process.platform !== 'win32') {
        expect((await stat(sessionsDir)).mode & 0o777).toBe(0o700);
        expect((await stat(archive.filePath)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('恢复续写时先修复孤立工具调用坏尾，并处理原文件缺少末尾换行', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-resume-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const sessionId = '20260102-030405-dead';
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const validLine = JSON.stringify({
      role: 'user',
      content: '旧消息',
      _ts: 1,
      _ui: { id: 'old-user', createdAt: 1, author: 'user' },
    });
    const orphanLine = JSON.stringify({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'orphan', name: 'read_file', argumentsText: '{}' }],
      _ts: 2,
    });
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(filePath, `${validLine}\n${orphanLine}`, 'utf8');
      const repairOffset = Buffer.byteLength(`${validLine}\n`, 'utf8');
      const before = await stat(filePath);
      const archive = new SessionArchive({
        sessionsDir,
        resume: {
          sessionId,
          repairOffset,
          expectedFile: {
            size: before.size,
            mtimeMs: before.mtimeMs,
            dev: before.dev,
            ino: before.ino,
          },
        },
        now: () => 3,
        createUiId: (author) => `new-${author}`,
      });

      await archive.append([
        { role: 'user', content: '新消息' },
        { role: 'assistant', content: '新回复' },
      ]);

      const content = await readFile(filePath, 'utf8');
      expect(content).not.toContain('orphan');
      expect(content.trimEnd().split('\n')).toHaveLength(3);
      expect(content).toContain('新消息');
      expect(content).toContain('新回复');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('拒绝用陈旧 repairOffset 截断其他进程已追加的有效消息', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-stale-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const sessionId = '20260102-030405-beef';
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const validLine = JSON.stringify({ role: 'user', content: 'old', _ts: 1 });
    const orphanLine = JSON.stringify({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'orphan', name: 'read_file', argumentsText: '{}' }],
      _ts: 2,
    });
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(filePath, `${validLine}\n${orphanLine}\n`, 'utf8');
      const before = await stat(filePath);
      const archive = new SessionArchive({
        sessionsDir,
        resume: {
          sessionId,
          repairOffset: Buffer.byteLength(`${validLine}\n`, 'utf8'),
          expectedFile: {
            size: before.size,
            mtimeMs: before.mtimeMs,
            dev: before.dev,
            ino: before.ino,
          },
        },
      });
      await writeFile(filePath, `${validLine}\n${orphanLine}\n${JSON.stringify({ role: 'user', content: 'other' })}\n`, 'utf8');

      await archive.append([{ role: 'assistant', content: 'must not overwrite' }]);

      const content = await readFile(filePath, 'utf8');
      expect(content).toContain('other');
      expect(content).not.toContain('must not overwrite');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('安全增强: 不追加 hardlink 归档，也不跟随 .agentcode 目录 junction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-links-'));
    const project = join(root, 'project');
    const sessionsDir = join(project, '.agentcode', 'sessions');
    const outsideFile = join(root, 'outside.jsonl');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(outsideFile, 'outside-original', 'utf8');
      const archive = new SessionArchive({ sessionsDir, now: () => 1_700_000_000_000, randomHex: () => 'cafe' });
      await link(outsideFile, archive.filePath);
      await archive.append([{ role: 'user', content: 'must not append' }]);
      expect(await readFile(outsideFile, 'utf8')).toBe('outside-original');

      await rm(join(project, '.agentcode'), { recursive: true, force: true });
      const outsideAgentcode = join(root, 'outside-agentcode');
      await mkdir(outsideAgentcode, { recursive: true });
      await mkdir(project, { recursive: true });
      await symlink(outsideAgentcode, join(project, '.agentcode'), process.platform === 'win32' ? 'junction' : 'dir');
      const junctionArchive = new SessionArchive({
        sessionsDir,
        now: () => 1_700_000_000_000,
        randomHex: () => 'f00d',
      });
      await junctionArchive.append([{ role: 'user', content: 'must stay inside project' }]);
      await expect(readFile(join(outsideAgentcode, 'sessions', `${junctionArchive.sessionId}.jsonl`), 'utf8')).rejects.toThrow();
      expect(warn).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('以稳定 recordId 严格追加全部 shared/run Skill activity，并幂等去重', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-skill-activities-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const activities = createSkillActivities();
    try {
      const archive = new SessionArchive({
        sessionsDir,
        now: () => 100,
        randomHex: () => 'ac71',
      });

      for (const activity of activities) {
        await expect(archive.appendActivity(activity)).resolves.toEqual({ status: 'committed' });
      }
      const first = activities[0]!;
      await expect(
        archive.appendActivity({
          createdAt: first.createdAt,
          packageHash: first.packageHash,
          sourceId: first.sourceId,
          name: first.name,
          recordId: first.recordId,
          type: 'skill.activated',
        }),
      ).resolves.toEqual({ status: 'committed' });

      const lines = (await readFile(archive.filePath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
      expect(lines).toHaveLength(activities.length);
      expect(lines.map((line) => line._activity)).toEqual(activities.map((activity) => activity.type));
      expect(lines.every((line) => line.schemaVersion === 1 && line.recordId.length > 0)).toBe(true);
      expect(archive.state).toBe('ready');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('把 isolated invocation、summary 和 result 原子写成单个 skill-turn envelope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-skill-turn-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const envelope = createSkillTurnEnvelope();
    try {
      const archive = new SessionArchive({
        sessionsDir,
        now: () => 101,
        randomHex: () => 'ac72',
      });

      await expect(archive.appendSkillTurnEnvelope(envelope)).resolves.toEqual({ status: 'committed' });
      await expect(archive.appendSkillTurnEnvelope(envelope)).resolves.toEqual({ status: 'committed' });

      const bytes = await readFile(archive.filePath);
      expect(bytes.at(-1)).toBe(0x0a);
      const lines = bytes.toString('utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        _record: 'skill-turn',
        schemaVersion: 1,
        transactionId: 'skill-tx-1',
        invocation: {
          role: 'user',
          content: '<skill-invocation name="test">--fast</skill-invocation>',
          provenance: 'skill-invocation',
          uiText: '/skill test --fast',
        },
        summary: {
          role: 'assistant',
          content: 'Tests passed.',
          provenance: 'skill-result',
        },
        result: {
          type: 'skill.run.completed',
          skillRunId: 'skill-run-1',
          childArchiveRef: 'archive/skill-run-1.jsonl',
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('在每个 byte offset 的 torn write 后只返回 not_committed，并清除 torn tail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-byte-fault-'));
    const baselineDir = join(root, 'baseline', '.agentcode', 'sessions');
    const activity: SkillSessionArchiveActivity = {
      type: 'skill.activated',
      recordId: 'r',
      name: 'x',
      sourceId: 's',
      packageHash: 'a'.repeat(64),
      createdAt: 1,
    };
    try {
      await mkdir(join(root, 'baseline'), { recursive: true });
      const baseline = new SessionArchive({
        sessionsDir: baselineDir,
        now: () => 1,
        randomHex: () => 'b000',
      });
      await baseline.appendActivity(activity);
      const recordLength = (await readFile(baseline.filePath)).length;

      const projectRoot = join(root, 'faults');
      await mkdir(projectRoot, { recursive: true });
      let currentCut = 0;
      let failNextWrite = true;
      const io: Partial<SessionArchiveFileIo> = {
        write: async (handle, buffer, offset, length, position) => {
          if (failNextWrite) {
            failNextWrite = false;
            if (currentCut > 0) {
              await handle.write(buffer, offset, Math.min(currentCut, length), position);
            }
            throw new Error(`injected write failure at ${currentCut}`);
          }
          return handle.write(buffer, offset, length, position);
        },
      };
      const archive = new SessionArchive({
        sessionsDir: join(projectRoot, '.agentcode', 'sessions'),
        now: () => 1,
        randomHex: () => 'b001',
        io,
      });
      for (let cut = 0; cut < recordLength; cut++) {
        currentCut = cut;
        failNextWrite = true;
        await expect(archive.appendActivity(activity)).resolves.toEqual({ status: 'not_committed' });
        expect(await readFile(archive.filePath)).toHaveLength(0);
        expect(archive.state).toBe('ready');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it('修复提交边界出现并发追加时不截断任何字节并进入 uncertain', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-repair-race-'));
    let writeFailed = false;
    let archivePath = '';
    const io: Partial<SessionArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (!writeFailed) {
          writeFailed = true;
          await handle.write(buffer, offset, Math.min(7, length), position);
          throw new Error('injected partial write');
        }
        return handle.write(buffer, offset, length, position);
      },
    };
    const beforeArchiveRepairCommit = vi.fn(async () => {
      await appendFile(archivePath, 'concurrent-bytes', 'utf8');
    });
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac80',
        io,
        beforeArchiveRepairCommit,
      } as ConstructorParameters<typeof SessionArchive>[0] & {
        readonly beforeArchiveRepairCommit: () => Promise<void>;
      });
      archivePath = archive.filePath;

      await expect(archive.appendActivity(createSkillActivities()[0]!)).resolves.toEqual({ status: 'uncertain' });

      expect(beforeArchiveRepairCommit).toHaveBeenCalledOnce();
      expect(archive.state).toBe('archive_io_uncertain');
      const entries = await readdir(join(root, '.agentcode', 'sessions'));
      const contents = await Promise.all(
        entries.map((entry) => readFile(join(root, '.agentcode', 'sessions', entry), 'utf8')),
      );
      expect(contents.join('\n')).toContain('concurrent-bytes');

      const restarted = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        resume: { sessionId: archive.sessionId },
      });
      await expect(restarted.appendActivity(createSkillActivities()[0]!)).resolves.toEqual({ status: 'uncertain' });
      expect(restarted.state).toBe('archive_io_uncertain');

      const ordinaryRestart = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        resume: { sessionId: archive.sessionId },
      });
      await ordinaryRestart.append([{ role: 'user', content: 'must not be accepted after a failed repair' }]);
      expect(ordinaryRestart.state).toBe('archive_io_uncertain');
      expect(() => ordinaryRestart.assertReady()).toThrow(/archive_io_uncertain/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('final repair marker directory sync failure preserves the canonical target and fails closed after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-repair-cleanup-sync-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const sessionId = '20260102-030405-cafe';
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const validLine = JSON.stringify({
      role: 'user',
      content: 'preserved',
      _ts: 1,
      _ui: { id: 'old-user', createdAt: 1, author: 'user' },
    });
    let syncCalls = 0;
    const syncArchiveDirectory = vi.fn(async () => {
      syncCalls++;
      if (syncCalls === 3) throw new Error('injected final directory sync failure');
    });
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(filePath, `${validLine}\n{"partial"`, 'utf8');
      const before = await stat(filePath);
      const archive = new SessionArchive({
        sessionsDir,
        resume: {
          sessionId,
          repairOffset: Buffer.byteLength(`${validLine}\n`, 'utf8'),
          expectedFile: {
            size: before.size,
            mtimeMs: before.mtimeMs,
            dev: before.dev,
            ino: before.ino,
          },
        },
        syncArchiveDirectory,
      });

      await expect(archive.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'uncertain' });
      await expect(archive.reconcile()).resolves.toEqual({ status: 'uncertain' });
      expect(archive.state).toBe('archive_io_uncertain');
      expect(syncArchiveDirectory).toHaveBeenCalledTimes(5);
      await expect(readFile(filePath, 'utf8')).resolves.toBe(`${validLine}\n`);

      const restarted = new SessionArchive({ sessionsDir, resume: { sessionId } });
      await expect(restarted.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'uncertain' });
      expect(restarted.state).toBe('archive_io_uncertain');
      await expect(readFile(filePath, 'utf8')).resolves.toBe(`${validLine}\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed when the displaced archive is replaced with identical bytes after canonical install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-displaced-identity-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const sessionId = '20260102-030405-face';
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const validLine = JSON.stringify({
      role: 'user',
      content: 'preserved',
      _ts: 1,
      _ui: { id: 'old-user', createdAt: 1, author: 'user' },
    });
    const afterArchiveRepairInstall = vi.fn(async ({ displacedPath }: { readonly displacedPath: string }) => {
      const content = await readFile(displacedPath);
      await rm(displacedPath);
      await writeFile(displacedPath, content);
    });
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(filePath, `${validLine}\n{"partial"`, 'utf8');
      const before = await stat(filePath);
      const archive = new SessionArchive({
        sessionsDir,
        resume: {
          sessionId,
          repairOffset: Buffer.byteLength(`${validLine}\n`, 'utf8'),
          expectedFile: {
            size: before.size,
            mtimeMs: before.mtimeMs,
            dev: before.dev,
            ino: before.ino,
          },
        },
        afterArchiveRepairInstall,
      });

      await expect(archive.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'uncertain' });
      expect(afterArchiveRepairInstall).toHaveBeenCalledOnce();
      expect(archive.state).toBe('archive_io_uncertain');

      const restarted = new SessionArchive({ sessionsDir, resume: { sessionId } });
      await expect(restarted.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'uncertain' });
      expect(restarted.state).toBe('archive_io_uncertain');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('write 报错但完整目标已落盘时重新 fsync 并判定 committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-full-write-error-'));
    let failed = false;
    const io: Partial<SessionArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        const result = await handle.write(buffer, offset, length, position);
        if (!failed) {
          failed = true;
          throw new Error('reported failure after full write');
        }
        return result;
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac73',
        io,
      });

      await expect(archive.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'committed' });
      expect((await readFile(archive.filePath, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
      expect(archive.state).toBe('ready');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fsync 报错后按完整目标仲裁，无法重新 fsync 时冻结直到显式 reconcile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-sync-error-'));
    let syncBlocked = true;
    const io: Partial<SessionArchiveFileIo> = {
      sync: async (handle) => {
        if (syncBlocked) throw new Error('injected fsync failure');
        await handle.sync();
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac74',
        io,
      });
      const envelope = createSkillTurnEnvelope();

      await expect(archive.appendSkillTurnEnvelope(envelope)).resolves.toEqual({ status: 'uncertain' });
      expect(archive.state).toBe('archive_io_uncertain');
      await expect(archive.appendSkillTurnEnvelope({ ...envelope, transactionId: 'skill-tx-2' })).resolves.toEqual({
        status: 'uncertain',
      });
      await expect(archive.append([{ role: 'user', content: 'must freeze' }])).rejects.toMatchObject({
        code: 'archive_io_uncertain',
      });
      expect(() => archive.assertReady()).toThrow(/archive_io_uncertain/);

      syncBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'committed' });
      expect(archive.state).toBe('ready');
      expect(() => archive.assertReady()).not.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('仲裁读取失败时返回 uncertain、冻结归档，恢复读取后安全删除 torn tail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-read-error-'));
    let writeFailed = false;
    let readBlocked = true;
    const io: Partial<SessionArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (!writeFailed) {
          writeFailed = true;
          await handle.write(buffer, offset, Math.min(7, length), position);
          throw new Error('injected partial write');
        }
        return handle.write(buffer, offset, length, position);
      },
      read: async (handle, buffer, offset, length, position) => {
        if (writeFailed && readBlocked) throw new Error('injected read failure');
        return handle.read(buffer, offset, length, position);
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac75',
        io,
      });

      await expect(archive.appendActivity(createSkillActivities()[0]!)).resolves.toEqual({ status: 'uncertain' });
      expect(archive.state).toBe('archive_io_uncertain');

      readBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'not_committed' });
      expect(await readFile(archive.filePath)).toHaveLength(0);
      expect(archive.state).toBe('ready');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('临时修复副本 fsync 失败时保留原 torn tail，后续仲裁成功后才返回 not_committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-truncate-sync-error-'));
    let writeFailed = false;
    let readBlocked = true;
    let syncBlocked = true;
    let successfulSyncs = 0;
    const io: Partial<SessionArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (!writeFailed) {
          writeFailed = true;
          await handle.write(buffer, offset, Math.min(7, length), position);
          throw new Error('injected partial write');
        }
        return handle.write(buffer, offset, length, position);
      },
      read: async (handle, buffer, offset, length, position) => {
        if (writeFailed && readBlocked) throw new Error('injected read failure');
        return handle.read(buffer, offset, length, position);
      },
      sync: async (handle) => {
        if (syncBlocked) throw new Error('injected fsync failure');
        successfulSyncs++;
        await handle.sync();
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac76',
        io,
      });

      await expect(archive.appendActivity(createSkillActivities()[0]!)).resolves.toEqual({ status: 'uncertain' });
      readBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'uncertain' });
      expect((await readFile(archive.filePath)).length).toBeGreaterThan(0);
      expect(successfulSyncs).toBe(0);
      expect(archive.state).toBe('archive_io_uncertain');

      syncBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'not_committed' });
      expect(successfulSyncs).toBe(2);
      expect(archive.state).toBe('ready');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('torn tail 的 truncate 失败时保持 uncertain，恢复后再截断并返回 not_committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-truncate-error-'));
    let writeFailed = false;
    let readBlocked = true;
    let truncateBlocked = true;
    const io: Partial<SessionArchiveFileIo> = {
      write: async (handle, buffer, offset, length, position) => {
        if (!writeFailed) {
          writeFailed = true;
          await handle.write(buffer, offset, Math.min(7, length), position);
          throw new Error('injected partial write');
        }
        return handle.write(buffer, offset, length, position);
      },
      read: async (handle, buffer, offset, length, position) => {
        if (writeFailed && readBlocked) throw new Error('injected read failure');
        return handle.read(buffer, offset, length, position);
      },
      truncate: async (handle, length) => {
        if (truncateBlocked) throw new Error('injected truncate failure');
        await handle.truncate(length);
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac78',
        io,
      });

      await expect(archive.appendActivity(createSkillActivities()[0]!)).resolves.toEqual({ status: 'uncertain' });
      readBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'uncertain' });
      expect((await readFile(archive.filePath)).length).toBeGreaterThan(0);
      expect(archive.state).toBe('archive_io_uncertain');

      truncateBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'not_committed' });
      expect(await readFile(archive.filePath)).toHaveLength(0);
      expect(archive.state).toBe('ready');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('close 报错也进入三态仲裁，并在 close 恢复后用同一 ID 判定 committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-close-error-'));
    let closeBlocked = true;
    let closeCalls = 0;
    const io: Partial<SessionArchiveFileIo> = {
      close: async (handle) => {
        closeCalls++;
        await handle.close();
        if (closeBlocked) throw new Error('injected close failure after close');
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac77',
        io,
      });
      const envelope = createSkillTurnEnvelope();

      await expect(archive.appendSkillTurnEnvelope(envelope)).resolves.toEqual({ status: 'uncertain' });
      expect(archive.state).toBe('archive_io_uncertain');
      expect(closeCalls).toBeGreaterThanOrEqual(2);

      closeBlocked = false;
      await expect(archive.reconcile()).resolves.toEqual({ status: 'committed' });
      expect(archive.state).toBe('ready');
      expect((await readFile(archive.filePath, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('close 在真正关闭前报错时重试关闭并按稳定 ID 仲裁 committed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-pre-close-error-'));
    let closeCalls = 0;
    const io: Partial<SessionArchiveFileIo> = {
      close: async (handle) => {
        closeCalls++;
        if (closeCalls === 1) throw new Error('injected close failure before close');
        await handle.close();
      },
    };
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac79',
        io,
      });

      await expect(archive.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({
        status: 'committed',
      });
      expect(closeCalls).toBeGreaterThanOrEqual(3);
      expect(archive.state).toBe('ready');
      expect((await readFile(archive.filePath, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('相同 transactionId 的不同 payload 被判定为 conflict 并持续冻结', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-archive-id-conflict-'));
    try {
      const archive = new SessionArchive({
        sessionsDir: join(root, '.agentcode', 'sessions'),
        now: () => 101,
        randomHex: () => 'ac7a',
      });
      const envelope = createSkillTurnEnvelope();

      await expect(archive.appendSkillTurnEnvelope(envelope)).resolves.toEqual({ status: 'committed' });
      await expect(
        archive.appendSkillTurnEnvelope({
          ...envelope,
          summary: { ...envelope.summary, content: 'Conflicting result.', uiText: 'Conflicting result.' },
        }),
      ).resolves.toEqual({ status: 'uncertain' });
      await expect(archive.reconcile()).resolves.toEqual({ status: 'uncertain' });
      expect(archive.state).toBe('archive_io_uncertain');
      expect((await readFile(archive.filePath, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function createSkillActivities(): SkillSessionArchiveActivity[] {
  const base = {
    name: 'test',
    sourceId: 'bundled:test',
    packageHash: 'a'.repeat(64),
  } as const;
  return [
    { type: 'skill.activated', recordId: 'activity-1', ...base, createdAt: 1 },
    {
      type: 'skill.updated',
      recordId: 'activity-2',
      ...base,
      previousPackageHash: 'b'.repeat(64),
      createdAt: 2,
    },
    { type: 'skill.deactivated', recordId: 'activity-3', ...base, reason: 'user', createdAt: 3 },
    { type: 'skill.invalidated', recordId: 'activity-4', ...base, reason: 'definition missing', createdAt: 4 },
    {
      type: 'skill.run.started',
      recordId: 'activity-5',
      ...base,
      skillRunId: 'skill-run-1',
      childArchiveRef: 'archive/skill-run-1.jsonl',
      createdAt: 5,
    },
    {
      type: 'skill.run.completed',
      recordId: 'activity-6',
      ...base,
      skillRunId: 'skill-run-1',
      childArchiveRef: 'archive/skill-run-1.jsonl',
      summary: 'Tests passed.',
      fallback: false,
      createdAt: 6,
    },
    {
      type: 'skill.run.failed',
      recordId: 'activity-7',
      ...base,
      skillRunId: 'skill-run-2',
      childArchiveRef: 'archive/skill-run-2.jsonl',
      reason: 'provider_error',
      createdAt: 7,
    },
    {
      type: 'skill.run.stopped',
      recordId: 'activity-8',
      ...base,
      skillRunId: 'skill-run-3',
      childArchiveRef: 'archive/skill-run-3.jsonl',
      reason: 'user',
      createdAt: 8,
    },
  ];
}

function createSkillTurnEnvelope(): SkillTurnEnvelopeInput {
  return {
    schemaVersion: 1,
    transactionId: 'skill-tx-1',
    invocation: {
      role: 'user',
      content: '<skill-invocation name="test">--fast</skill-invocation>',
      provenance: 'skill-invocation',
      uiText: '/skill test --fast',
    },
    summary: {
      role: 'assistant',
      content: 'Tests passed.',
      provenance: 'skill-result',
      uiText: 'Tests passed.',
    },
    result: createSkillActivities()[5]! as SkillTurnEnvelopeInput['result'],
  };
}
