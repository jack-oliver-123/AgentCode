import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open as openFile, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SessionQueueStore,
  type SessionQueueFileIo,
  type SessionQueueSkillPayload,
} from '../../../src/app/session/SessionQueueStore.js';
import { readSafeFile } from '../../../src/shared/safeFs.js';

vi.setConfig({ testTimeout: 30_000 });

const tempRoots: string[] = [];
const SESSION_ID = '20260720-100000-abcd';

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-queue-'));
  tempRoots.push(root);
  return root;
}

describe('SessionQueueStore v2', () => {
  it('persists typed prompt and Skill payloads with stable IDs and lowercase SHA-256 checksums', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({
      storageRoot: root,
      sessionId: SESSION_ID,
      now: () => Date.parse('2026-07-21T00:00:00.000Z'),
    });
    const skill: SessionQueueSkillPayload = {
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '--changed',
      argv: ['--changed'],
    };

    const promptResult = await store.add('first task', 'plan', {
      mutationId: 'mutation_prompt',
      queueItemId: 'item_prompt',
    });
    const skillResult = await store.addSkill(skill, 'default', {
      mutationId: 'mutation_skill',
      queueItemId: 'item_skill',
    });

    expect(promptResult).toMatchObject({
      accepted: true,
      status: 'committed',
      generation: 1,
      mutationId: 'mutation_prompt',
      queueItemId: 'item_prompt',
    });
    expect(skillResult).toMatchObject({ accepted: true, status: 'committed', generation: 2 });
    expect(store.snapshot()).toMatchObject({ generation: 2, version: 2, state: 'ready' });
    expect(store.snapshot().items.map((item) => item.payload)).toEqual([
      { kind: 'prompt', text: 'first task' },
      skill,
    ]);
    expect(store.snapshot().items.map((item) => [item.queueItemId, item.status])).toEqual([
      ['item_prompt', 'queued'],
      ['item_skill', 'queued'],
    ]);

    const files = await generationFiles(store);
    expect(files).toHaveLength(2);
    for (const file of files) {
      const persisted = JSON.parse(await readFile(join(store.queueDirectory, file), 'utf8')) as Record<string, unknown>;
      expect(persisted['schemaVersion']).toBe(2);
      expect(persisted['checksum']).toMatch(/^[0-9a-f]{64}$/u);
      const { checksum, ...withoutChecksum } = persisted;
      expect(checksum).toBe(createHash('sha256').update(JSON.stringify(withoutChecksum)).digest('hex'));
    }
  });

  it('treats reordered Skill payload keys as the same idempotent add intent', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const identity = { mutationId: 'reordered_skill', queueItemId: 'reordered_item' };
    const original: SessionQueueSkillPayload = {
      kind: 'skill',
      name: 'test',
      sourceId: 'project-agentcode:test:test',
      rawArguments: '--focus',
      argv: ['--focus'],
    };
    const reordered = {
      argv: ['--focus'],
      rawArguments: '--focus',
      sourceId: 'project-agentcode:test:test',
      name: 'test',
      kind: 'skill',
    } as SessionQueueSkillPayload;

    await expect(store.addSkill(original, 'default', identity)).resolves.toMatchObject({ status: 'committed' });
    await expect(store.addSkill(reordered, 'default', identity)).resolves.toMatchObject({ status: 'committed' });
    expect(store.snapshot().items).toHaveLength(1);
  });

  it('migrates v1 in memory, pauses non-empty recovery, marks running work interrupted, and removes legacy only after commit', async () => {
    const root = await tempRoot();
    const legacyPath = join(root, '.agentcode', 'sessions', `${SESSION_ID}.queue.json`);
    await mkdir(join(root, '.agentcode', 'sessions'), { recursive: true });
    await writeFile(legacyPath, JSON.stringify({
      schemaVersion: 1,
      sessionId: SESSION_ID,
      version: 7,
      paused: false,
      items: [{
        id: 'legacy_item',
        text: 'legacy prompt',
        enqueuedAt: Date.parse('2026-07-20T00:00:00.000Z'),
        agentMode: 'plan',
        status: 'running',
      }],
    }), 'utf8');

    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    expect(store.snapshot()).toMatchObject({
      generation: 0,
      restored: true,
      paused: true,
      items: [{
        queueItemId: 'legacy_item',
        agentMode: 'plan',
        status: 'queued',
        interrupted: true,
        payload: { kind: 'prompt', text: 'legacy prompt' },
      }],
    });
    expect(store.snapshot().diagnostics).toContainEqual(expect.objectContaining({
      code: 'interrupted',
      queueItemId: 'legacy_item',
    }));
    await expect(readFile(legacyPath, 'utf8')).resolves.toContain('legacy prompt');

    await expect(store.resume({ mutationId: 'resume_legacy' })).resolves.toMatchObject({
      status: 'committed',
      generation: 1,
    });
    await expect(readFile(legacyPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(store.snapshot()).toMatchObject({ paused: false, generation: 1 });
  });

  it('persists interrupted state when attempted work returns to the Queue', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await store.addSkill({
      kind: 'skill',
      name: 'test',
      sourceId: 'project:test',
      rawArguments: '',
      argv: [],
    }, 'default', { mutationId: 'retry_add', queueItemId: 'retry_item' });
    await store.startNext({ mutationId: 'retry_start' });
    await store.fail('retry_item', { mutationId: 'retry_fail' });

    expect(store.snapshot()).toMatchObject({
      paused: true,
      items: [{ queueItemId: 'retry_item', status: 'queued', interrupted: true }],
    });
    const restored = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    expect(restored.snapshot()).toMatchObject({
      paused: true,
      items: [{ queueItemId: 'retry_item', status: 'queued', interrupted: true }],
    });
  });

  it('uses a higher generation than every observed filename, including invalid and bad-checksum files', async () => {
    const root = await tempRoot();
    const original = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await original.add('kept', 'default', { mutationId: 'mutation_1', queueItemId: 'item_1' });
    await writeFile(
      join(original.queueDirectory, '00000000000000000099-invalid_high.json'),
      '{"schemaVersion":2,"checksum":"bad"',
      'utf8',
    );

    const restored = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    expect(restored.snapshot()).toMatchObject({ generation: 1, paused: true, state: 'ready' });
    expect(restored.snapshot().items[0]?.payload).toEqual({ kind: 'prompt', text: 'kept' });

    await expect(restored.resume({ mutationId: 'resume_after_invalid' })).resolves.toMatchObject({
      status: 'committed',
      generation: 100,
    });
    expect(await generationFiles(restored)).toContain('00000000000000000100-resume_after_invalid.json');
  });

  it('fails closed when two final targets claim the same generation', async () => {
    const root = await tempRoot();
    const seed = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const one = serializeState({ generation: 5, mutationId: 'mutation_a', paused: false, items: [] });
    const two = serializeState({ generation: 5, mutationId: 'mutation_b', paused: true, items: [] });
    await writeFile(join(seed.queueDirectory, '00000000000000000005-mutation_a.json'), one, 'utf8');
    await writeFile(join(seed.queueDirectory, '00000000000000000005-mutation_b.json'), two, 'utf8');

    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    expect(store.snapshot()).toMatchObject({ state: 'queue_io_uncertain', paused: true });
    await expect(store.add('blocked', 'default')).resolves.toMatchObject({
      accepted: false,
      status: 'uncertain',
    });
    await expect(store.startNext()).resolves.toMatchObject({ status: 'uncertain' });
  });

  it('retries a not-committed add with the same mutation/item identity without duplicating the item', async () => {
    const root = await tempRoot();
    let failFirstWrite = true;
    const store = await SessionQueueStore.open({
      storageRoot: root,
      sessionId: SESSION_ID,
      now: vi.fn()
        .mockReturnValueOnce(Date.parse('2026-07-21T00:00:00.000Z'))
        .mockReturnValue(Date.parse('2026-07-22T00:00:00.000Z')),
      io: {
        write: async (handle, buffer, offset, length, position) => {
          if (failFirstWrite) {
            failFirstWrite = false;
            await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            throw new Error('torn write');
          }
          return handle.write(buffer, offset, length, position);
        },
      },
    });
    const identity = { mutationId: 'stable_mutation', queueItemId: 'stable_item' } as const;

    const first = await store.add('retry me', 'default', identity);
    expect(first).toMatchObject({ accepted: false, status: 'not_committed', generation: 1 });
    expect(store.snapshot().items).toEqual([]);

    const second = await store.add('retry me', 'default', identity);
    expect(second).toMatchObject({ accepted: true, status: 'committed', generation: 2 });
    expect(store.snapshot().items).toHaveLength(1);
    expect(store.snapshot().items[0]).toMatchObject({
      queueItemId: 'stable_item',
      createdAt: '2026-07-21T00:00:00.000Z',
    });

    const third = await store.add('retry me', 'default', identity);
    expect(third).toMatchObject({ accepted: true, status: 'committed', generation: 2 });
    expect(store.snapshot().items).toHaveLength(1);
  });

  it('replays a completed add from durable mutation history after cleanup and restart without requeueing it', async () => {
    const root = await tempRoot();
    const identity = { mutationId: 'durable_add', queueItemId: 'durable_item' } as const;
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });

    const added = await store.add('run once', 'default', identity);
    expect(added).toMatchObject({ accepted: true, status: 'committed', generation: 1 });
    await store.startNext({ mutationId: 'durable_start' });
    await store.complete('durable_item', { mutationId: 'durable_complete' });
    await store.pause({ mutationId: 'durable_pause' });
    await store.resume({ mutationId: 'durable_resume' });
    expect(await generationFiles(store)).toEqual([
      '00000000000000000004-durable_pause.json',
      '00000000000000000005-durable_resume.json',
    ]);

    const restored = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const replay = await restored.add('run once', 'default', identity);

    expect(replay).toMatchObject({
      accepted: true,
      status: 'committed',
      generation: 1,
      queueItemId: 'durable_item',
    });
    expect(replay.item).toBeUndefined();
    expect(restored.snapshot().items).toEqual([]);
    expect(await generationFiles(restored)).toEqual([
      '00000000000000000004-durable_pause.json',
      '00000000000000000005-durable_resume.json',
    ]);
  });

  it('rejects conflicting reuse of a durable mutation id after cleanup and restart', async () => {
    const root = await tempRoot();
    const identity = { mutationId: 'durable_conflict', queueItemId: 'conflict_item' } as const;
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await store.add('original', 'default', identity);
    await store.startNext({ mutationId: 'conflict_start' });
    await store.complete('conflict_item', { mutationId: 'conflict_complete' });
    await store.pause({ mutationId: 'conflict_pause' });
    await store.resume({ mutationId: 'conflict_resume' });

    const restored = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await expect(restored.add('changed', 'default', identity)).rejects.toThrow(
      'Queue mutation identity conflict: durable_conflict',
    );
    await expect(restored.add('original', 'plan', identity)).rejects.toThrow(
      'Queue mutation identity conflict: durable_conflict',
    );
    await expect(restored.add('original', 'default', {
      mutationId: identity.mutationId,
      queueItemId: 'different_item',
    })).rejects.toThrow('Queue mutation identity conflict: durable_conflict');
    await expect(restored.pause({ mutationId: identity.mutationId })).rejects.toThrow(
      'Queue mutation identity conflict: durable_conflict',
    );
    expect(restored.snapshot().items).toEqual([]);
  });

  it('persists and replays a no-op mutation so its identity cannot be reused after restart', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });

    await expect(store.resume({ mutationId: 'durable_noop' })).resolves.toMatchObject({
      status: 'committed',
      generation: 1,
    });
    expect(await generationFiles(store)).toEqual([
      '00000000000000000001-durable_noop.json',
    ]);

    const restored = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await expect(restored.resume({ mutationId: 'durable_noop' })).resolves.toMatchObject({
      status: 'committed',
      generation: 1,
    });
    await expect(restored.pause({ mutationId: 'durable_noop' })).rejects.toThrow(
      'Queue mutation identity conflict: durable_noop',
    );
  });

  it.each([
    'file-fsync',
    'close',
    'directory-fsync',
    'read-back',
  ] as const)('reconciles a complete final file as committed after %s reports an error', async (stage) => {
    const root = await tempRoot();
    let fail = true;
    const io: Partial<SessionQueueFileIo> = {};
    if (stage === 'file-fsync') {
      io.sync = async (handle) => {
        await handle.sync();
        if (fail) {
          fail = false;
          throw new Error(stage);
        }
      };
    } else if (stage === 'close') {
      io.close = async (handle) => {
        await handle.close();
        if (fail) {
          fail = false;
          throw new Error(stage);
        }
      };
    } else if (stage === 'directory-fsync') {
      io.syncDirectory = async () => {
        if (fail) {
          fail = false;
          throw new Error(stage);
        }
      };
    } else {
      io.read = async (safeRoot, filePath, maxBytes) => {
        const result = await readSafeFile(safeRoot, filePath, maxBytes);
        if (fail && filePath.includes('queue-v2')) {
          fail = false;
          throw new Error(stage);
        }
        return result;
      };
    }
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID, io });

    await expect(store.add('durable', 'default', {
      mutationId: `mutation_${stage.replaceAll('-', '_')}`,
      queueItemId: `item_${stage.replaceAll('-', '_')}`,
    })).resolves.toMatchObject({ accepted: true, status: 'committed' });
    expect(store.snapshot()).toMatchObject({ state: 'ready', items: [{ payload: { text: 'durable' } }] });
  });

  it('keeps an unreadable torn target uncertain, freezes every mutation, and unfreezes only after reconcile', async () => {
    const root = await tempRoot();
    let blockReads = true;
    let tearWrite = true;
    const store = await SessionQueueStore.open({
      storageRoot: root,
      sessionId: SESSION_ID,
      io: {
        write: async (handle, buffer, offset, length, position) => {
          if (tearWrite) {
            tearWrite = false;
            await handle.write(buffer, offset, Math.max(1, Math.floor(length / 2)), position);
            throw new Error('torn');
          }
          return handle.write(buffer, offset, length, position);
        },
        read: async (safeRoot, filePath, maxBytes) => {
          if (blockReads && filePath.includes('queue-v2')) throw new Error('read unavailable');
          return readSafeFile(safeRoot, filePath, maxBytes);
        },
      },
    });

    await expect(store.add('uncertain', 'default', {
      mutationId: 'uncertain_mutation',
      queueItemId: 'uncertain_item',
    })).resolves.toMatchObject({ accepted: false, status: 'uncertain' });
    expect(store.snapshot()).toMatchObject({ state: 'queue_io_uncertain', paused: true, items: [] });
    await expect(store.pause()).resolves.toMatchObject({ status: 'uncertain' });
    await expect(store.resume()).resolves.toMatchObject({ status: 'uncertain' });
    await expect(store.startNext()).resolves.toMatchObject({ status: 'uncertain' });
    await expect(store.clear()).resolves.toMatchObject({ status: 'uncertain' });
    await expect(store.add('also blocked', 'default')).resolves.toMatchObject({ status: 'uncertain' });

    blockReads = false;
    await expect(store.reconcile()).resolves.toEqual({ status: 'not_committed' });
    expect(store.snapshot()).toMatchObject({ state: 'ready', paused: false, items: [] });
  });

  it('treats an exclusive-create target conflict as uncertain and never overwrites it', async () => {
    const root = await tempRoot();
    let injected = false;
    const store = await SessionQueueStore.open({
      storageRoot: root,
      sessionId: SESSION_ID,
      io: {
        openExclusive: async (filePath, mode) => {
          if (!injected) {
            injected = true;
            await writeFile(filePath, serializeState({
              generation: 1,
              mutationId: 'conflict_mutation',
              paused: true,
              items: [],
            }), { encoding: 'utf8', flag: 'wx', mode });
            const error = new Error('target exists') as NodeJS.ErrnoException;
            error.code = 'EEXIST';
            throw error;
          }
          return openFile(filePath, 'wx', mode);
        },
      },
    });

    await expect(store.add('must not overwrite', 'default', {
      mutationId: 'conflict_mutation',
      queueItemId: 'conflict_item',
    })).resolves.toMatchObject({ accepted: false, status: 'uncertain' });
    const persisted = JSON.parse(await readFile(
      join(store.queueDirectory, '00000000000000000001-conflict_mutation.json'),
      'utf8',
    ));
    expect(persisted).toMatchObject({ paused: true, items: [] });
  });

  it('never commits two different mutations for the same generation across store instances', async () => {
    const root = await tempRoot();
    let arrivals = 0;
    let release!: () => void;
    const bothFilesDurable = new Promise<void>((resolve) => {
      release = resolve;
    });
    const io: Partial<SessionQueueFileIo> = {
      syncDirectory: async () => {
        arrivals++;
        if (arrivals === 2) release();
        await bothFilesDurable;
      },
    };
    const first = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID, io });
    const second = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID, io });

    const results = await Promise.all([
      first.add('first writer', 'default', { mutationId: 'writer_a', queueItemId: 'item_a' }),
      second.add('second writer', 'default', { mutationId: 'writer_b', queueItemId: 'item_b' }),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['uncertain', 'uncertain']);
    expect(first.snapshot().state).toBe('queue_io_uncertain');
    expect(second.snapshot().state).toBe('queue_io_uncertain');
    expect(await generationFiles(first)).toEqual([
      '00000000000000000001-writer_a.json',
      '00000000000000000001-writer_b.json',
    ]);
  });

  it('rejects an oversized state before creating a generation file', async () => {
    const root = await tempRoot();
    const openExclusive = vi.fn(async (filePath: string, mode: number) => openFile(filePath, 'wx', mode));
    const store = await SessionQueueStore.open({
      storageRoot: root,
      sessionId: SESSION_ID,
      io: { openExclusive },
    });

    await expect(store.add('x'.repeat(4 * 1024 * 1024), 'default')).rejects.toThrow('Queue file exceeds');
    expect(openExclusive).not.toHaveBeenCalled();
    expect(store.snapshot()).toMatchObject({ generation: 0, items: [] });
  });

  it('starts and completes a large accepted item without duplicating its payload in mutation history', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const payload = 'x'.repeat(1_450_000);

    await expect(store.add(payload, 'default', {
      mutationId: 'large_add',
      queueItemId: 'large_item',
    })).resolves.toMatchObject({ status: 'committed' });
    await expect(store.startNext({ mutationId: 'large_start' })).resolves.toMatchObject({
      status: 'committed',
      queueItemId: 'large_item',
    });
    await expect(store.complete('large_item', { mutationId: 'large_complete' })).resolves.toMatchObject({
      status: 'committed',
    });
    expect(store.snapshot().items).toEqual([]);
  });

  it('bounds compact mutation history while retaining active-item idempotency and recent conflicts', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const identity = { mutationId: 'bounded_add', queueItemId: 'bounded_item' } as const;
    await store.add('kept active', 'default', identity);

    for (let index = 0; index < 40; index++) {
      const mutationId = `bounded_${String(index).padStart(2, '0')}`;
      if (index % 2 === 0) await store.pause({ mutationId });
      else await store.resume({ mutationId });
    }

    const latestFile = (await generationFiles(store)).at(-1)!;
    const persisted = JSON.parse(await readFile(join(store.queueDirectory, latestFile), 'utf8')) as {
      mutationHistory: Array<Record<string, unknown>>;
    };
    expect(persisted.mutationHistory.length).toBeLessThanOrEqual(32);
    expect(persisted.mutationHistory.every((entry) => !Object.hasOwn(entry, 'resultItem'))).toBe(true);
    await expect(store.add('kept active', 'default', identity)).resolves.toMatchObject({
      status: 'committed',
      queueItemId: 'bounded_item',
      item: { payload: { kind: 'prompt', text: 'kept active' } },
    });
    await expect(store.pause({ mutationId: 'bounded_39' })).rejects.toThrow(
      'Queue mutation identity conflict: bounded_39',
    );
  });

  it('keeps the current mutation parseable after compacting 32 active add identities', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    for (let index = 0; index < 32; index++) {
      const suffix = String(index).padStart(2, '0');
      await expect(store.add(`active ${suffix}`, 'default', {
        mutationId: `active_add_${suffix}`,
        queueItemId: `active_item_${suffix}`,
      })).resolves.toMatchObject({ status: 'committed' });
    }

    await expect(store.startNext({ mutationId: 'active_start' })).resolves.toMatchObject({
      status: 'committed',
      queueItemId: 'active_item_00',
    });
    const reopened = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    const snapshot = reopened.snapshot();
    expect(snapshot).toMatchObject({
      state: 'ready',
      paused: true,
    });
    expect(snapshot.items).toHaveLength(32);
    expect(snapshot.items[0]).toMatchObject({ queueItemId: 'active_item_00', interrupted: true });
    await expect(reopened.add('active 00', 'default', {
      mutationId: 'active_add_00',
      queueItemId: 'active_item_00',
    })).resolves.toMatchObject({ status: 'committed', queueItemId: 'active_item_00' });
  });

  it('rejects every possible torn byte offset of a directly-created final generation', async () => {
    const root = await tempRoot();
    const virtualDirectory = join(root, 'virtual-queue-v2');
    await mkdir(virtualDirectory);
    const serialized = Buffer.from(serializeState({
      generation: 1,
      mutationId: 'offset_mutation',
      paused: false,
      items: [{
        queueItemId: 'offset_item',
        createdAt: '2026-07-21T00:00:00.000Z',
        agentMode: 'default',
        status: 'queued',
        payload: { kind: 'prompt', text: 'byte offsets' },
      }],
    }));

    for (let tornAt = 0; tornAt < serialized.length; tornAt++) {
      const files = new Map<string, Buffer>();
      type MemoryHandle = { readonly filePath: string };
      const io: SessionQueueFileIo = {
        ensureDirectory: async () => virtualDirectory,
        listFileNames: async () => [...files.keys()].map((filePath) => basename(filePath)),
        openExclusive: async (filePath) => {
          if (files.has(filePath)) throw new Error('exclusive target exists');
          files.set(filePath, Buffer.alloc(0));
          return { filePath } as unknown as Awaited<ReturnType<typeof openFile>>;
        },
        write: async (handle, buffer, offset, _length, position) => {
          const filePath = (handle as unknown as MemoryHandle).filePath;
          const prefix = tornAt === 0 ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset, offset + tornAt));
          const current = files.get(filePath) ?? Buffer.alloc(0);
          const next = Buffer.alloc(Math.max(current.length, position + prefix.length));
          current.copy(next);
          prefix.copy(next, position);
          files.set(filePath, next);
          throw new Error(`torn at ${tornAt}`);
        },
        sync: async () => undefined,
        close: async () => undefined,
        syncDirectory: async () => undefined,
        read: async (_safeRoot, filePath, maxBytes) => {
          const body = files.get(filePath);
          if (body === undefined) return undefined;
          return {
            buffer: body.subarray(0, maxBytes),
            truncated: body.length > maxBytes,
            canonicalPath: filePath,
            fingerprint: { size: body.length, mtimeMs: 0, dev: 0, ino: 0 },
          };
        },
        syncPath: async () => undefined,
        removeFile: async (filePath) => {
          files.delete(filePath);
        },
      };
      const store = await SessionQueueStore.open({
        storageRoot: root,
        sessionId: 'offset-test',
        now: () => Date.parse('2026-07-21T00:00:00.000Z'),
        io,
      });
      const result = await store.add('byte offsets', 'default', {
        mutationId: 'offset_mutation',
        queueItemId: 'offset_item',
      });
      expect(result.status, `offset ${tornAt}`).toBe('not_committed');
      expect(store.snapshot().items, `offset ${tornAt}`).toEqual([]);
    }
  });

  it('keeps the latest two valid generations after later commits', async () => {
    const root = await tempRoot();
    const store = await SessionQueueStore.open({ storageRoot: root, sessionId: SESSION_ID });
    await store.add('one', 'default', { mutationId: 'mutation_1', queueItemId: 'item_1' });
    await store.add('two', 'default', { mutationId: 'mutation_2', queueItemId: 'item_2' });
    await store.pause({ mutationId: 'mutation_3' });
    await store.resume({ mutationId: 'mutation_4' });

    expect(await generationFiles(store)).toEqual([
      '00000000000000000003-mutation_3.json',
      '00000000000000000004-mutation_4.json',
    ]);
  });
});

async function generationFiles(store: SessionQueueStore): Promise<string[]> {
  return (await readdir(store.queueDirectory))
    .filter((name) => name.endsWith('.json'))
    .sort();
}

function serializeState(input: {
  generation: number;
  mutationId: string;
  paused: boolean;
  items: readonly unknown[];
}): string {
  const withoutChecksum = {
    schemaVersion: 2,
    generation: input.generation,
    mutationId: input.mutationId,
    paused: input.paused,
    items: input.items,
  };
  const checksum = createHash('sha256').update(JSON.stringify(withoutChecksum)).digest('hex');
  return `${JSON.stringify({ ...withoutChecksum, checksum }, null, 2)}\n`;
}
