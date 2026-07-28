import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { listSessions, loadSession } from '../../../src/session/SessionRestore.js';
import {
  SessionArchive,
  type SkillSessionArchiveActivity,
  type SkillTurnEnvelopeInput,
} from '../../../src/session/SessionArchive.js';

describe('SessionRestore', () => {
  it('AC4: 跳过坏行，语义丢弃未闭合工具调用但保留后续 turn，且不产生物理 repairOffset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-invalid-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    const firstLine = archivedText('user', '有效用户消息', 1, 'u-1');
    const secondLine = archivedText('assistant', '有效回复', 2, 'a-1');
    const orphanLine = JSON.stringify({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'orphan-call', name: 'read_file', argumentsText: '{}' }],
      _ts: 3,
    });
    const raw = `${firstLine}\n{bad-json\n${secondLine}\n${orphanLine}\n${archivedText('user', '应被截断', 4, 'u-2')}\n`;
    try {
      await writeFile(filePath, raw, 'utf8');

      const restored = await loadSession(filePath);

      expect(restored.providerContext).toEqual([
        { role: 'user', content: '有效用户消息' },
        { role: 'assistant', content: '有效回复' },
        { role: 'user', content: '应被截断' },
      ]);
      expect(restored.messages.map((message) => message.parts[0])).toEqual([
        { type: 'text', text: '有效用户消息' },
        { type: 'text', text: '有效回复' },
        { type: 'text', text: '应被截断' },
      ]);
      expect(restored.source?.sessionId).toBe('20260102-030405-abcd');
      expect(restored.source?.repairOffset).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('AC4: 在完整 turn 边界插入超过 24 小时的合成 user 提醒', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-gap-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    const firstTs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const secondTs = firstTs + 25 * 60 * 60 * 1000;
    try {
      await writeFile(
        filePath,
        `${[
          archivedText('user', '第一段', firstTs, 'u-1'),
          archivedText('assistant', '第一段回复', firstTs + 1000, 'a-1'),
          archivedText('user', '第二段', secondTs, 'u-2'),
          archivedText('assistant', '第二段回复', secondTs + 1000, 'a-2'),
        ].join('\n')}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath);
      const reminder = restored.providerContext[2];

      expect(reminder).toMatchObject({ role: 'user' });
      expect(reminder?.content).toMatch(/^\[距上次对话已超过 25 小时，本段对话发生于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}\]$/);
      expect(restored.providerContext[3]).toEqual({ role: 'user', content: '第二段' });
      expect(restored.messages).toHaveLength(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('工具调用与结果跨 24 小时时将提醒延后到工具链闭合后的安全边界', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-tool-gap-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    const firstTs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const secondTs = firstTs + 25 * 60 * 60 * 1000;
    try {
      await writeFile(
        filePath,
        `${[
          archivedText('user', '执行工具', firstTs, 'u-1'),
          JSON.stringify({
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call-gap', name: 'read_file', argumentsText: '{}' }],
            _ts: firstTs + 1,
          }),
          JSON.stringify({
            role: 'tool',
            toolCallId: 'call-gap',
            toolName: 'read_file',
            content: 'ok',
            isError: false,
            _ts: secondTs,
          }),
          archivedText('assistant', '完成', secondTs + 1, 'a-1'),
        ].join('\n')}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath);
      expect(restored.providerContext.map((message) => message.role)).toEqual([
        'user',
        'assistant',
        'tool',
        'user',
        'assistant',
      ]);
      expect(restored.providerContext[3]?.content).toContain('距上次对话已超过 25 小时');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('保留完整的多工具调用结果链，并显式剥离归档元数据', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-tools-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    try {
      const lines = [
        archivedText('user', '执行工具', 1, 'u-1'),
        JSON.stringify({
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call-1', name: 'read_file', argumentsText: '{}' },
            { id: 'call-2', name: 'glob_files', argumentsText: '{}' },
          ],
          _ts: 2,
        }),
        JSON.stringify({ role: 'tool', toolCallId: 'call-2', toolName: 'glob_files', content: 'b', isError: false, _ts: 3 }),
        JSON.stringify({ role: 'tool', toolCallId: 'call-1', toolName: 'read_file', content: 'a', isError: false, _ts: 4 }),
        archivedText('assistant', '完成', 5, 'a-1'),
      ];
      await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');

      const restored = await loadSession(filePath);

      expect(restored.providerContext).toHaveLength(5);
      expect(restored.providerContext[1]).toMatchObject({ toolCalls: [{ id: 'call-1' }, { id: 'call-2' }] });
      expect(restored.providerContext[1]).not.toHaveProperty('_ts');
      expect(restored.providerContext[2]).not.toHaveProperty('_ui');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('没有可选 _ui 的文本归档仍恢复到 Provider，但不伪造 TUI 消息', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-no-ui-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    try {
      await writeFile(
        filePath,
        `${[
          JSON.stringify({ role: 'user', content: 'provider only', _ts: 1 }),
          JSON.stringify({ role: 'assistant', content: 'provider reply', _ts: 2 }),
        ].join('\n')}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath);
      expect(restored.providerContext).toEqual([
        { role: 'user', content: 'provider only' },
        { role: 'assistant', content: 'provider reply' },
      ]);
      expect(restored.messages).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores typed activities and Steer provenance without creating TUI turns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-activities-'));
    const filePath = join(root, '20260102-030405-abcd.jsonl');
    try {
      await writeFile(
        filePath,
        `${[
          archivedText('user', 'question', 1, 'u-1'),
          archivedText('assistant', 'answer', 2, 'a-1'),
          JSON.stringify({
            role: 'user',
            content: '<steer-guidance>focus</steer-guidance>',
            provenance: 'steer',
            _ts: 3,
          }),
          JSON.stringify({
            _activity: 'steer',
            type: 'steer',
            id: 's-1',
            runId: 'r-1',
            text: 'focus',
            createdAt: 3,
            _ts: 3,
          }),
          JSON.stringify({ _activity: 'run.stopped', type: 'run.stopped', runId: 'r-1', createdAt: 4, _ts: 4 }),
          JSON.stringify({
            _activity: 'review.result',
            type: 'review.result',
            reviewId: 'review-1',
            content: { findings: [], summary: 'done' },
            createdAt: 5,
            _ts: 5,
          }),
        ].join('\n')}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath);

      expect(restored.providerContext).toEqual([
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: '<steer-guidance>focus</steer-guidance>', provenance: 'steer' },
      ]);
      expect(restored.messages.map((message) => message.id)).toEqual(['u-1', 'a-1']);
      expect(restored.activities).toEqual([
        { type: 'steer', id: 's-1', runId: 'r-1', text: 'focus', createdAt: 3 },
        { type: 'run.stopped', runId: 'r-1', createdAt: 4 },
        { type: 'review.result', reviewId: 'review-1', content: { findings: [], summary: 'done' }, createdAt: 5 },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('扫描普通 JSONL 文件，按 mtime 倒序返回最近 10 条和合法消息数', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-list-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const baseTime = new Date('2026-01-01T00:00:00.000Z');
    try {
      await mkdir(sessionsDir, { recursive: true });
      for (let index = 0; index < 12; index++) {
        const id = `202601${String(index + 1).padStart(2, '0')}-030405-${index.toString(16).padStart(4, '0')}`;
        const path = join(sessionsDir, `${id}.jsonl`);
        await writeFile(path, `${archivedText('user', `message-${index}`, index + 1, `u-${index}`)}\n{bad`, 'utf8');
        const modified = new Date(baseTime.getTime() + index * 1000);
        await utimes(path, modified, modified);
      }
      await writeFile(join(sessionsDir, 'ignore.txt'), 'ignored', 'utf8');

      const summaries = await listSessions(root);

      expect(summaries).toHaveLength(10);
      expect(summaries[0]?.sessionId).toContain('20260112');
      expect(summaries[0]?.messageCount).toBe(1);
      expect(summaries[0]?.turnCount).toBe(1);
      expect(summaries[9]?.sessionId).toContain('20260103');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('恢复全部 Skill activity，跳过未知 activity 且保持旧 JSONL 兼容', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-skill-activities-'));
    const filePath = join(root, '20260102-030405-ac71.jsonl');
    const activities = createArchivedSkillActivities();
    try {
      await writeFile(
        filePath,
        `${archivedText('user', 'legacy user', 1, 'legacy-u')}\n${activities.join('\n')}\n${JSON.stringify({
          _activity: 'skill.future',
          schemaVersion: 99,
          type: 'skill.future',
          recordId: 'future-1',
          createdAt: 99,
        })}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath);

      expect(restored.providerContext[0]).toEqual({ role: 'user', content: 'legacy user' });
      expect(restored.activities?.map((activity) => activity.type)).toEqual([
        'skill.activated',
        'skill.updated',
        'skill.deactivated',
        'skill.invalidated',
        'skill.run.started',
        'skill.run.completed',
        'skill.run.failed',
        'skill.run.stopped',
      ]);
      expect(restored.activities?.[1]).toMatchObject({ previousPackageHash: 'b'.repeat(64) });
      expect(restored.activities?.[5]).toMatchObject({ childArchiveRef: 'archive/run-1.jsonl', fallback: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('projects a parent-started isolated Skill without a parent terminal as interrupted without replaying it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-interrupted-skill-'));
    const sessionId = '20260102-030405-ac69';
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    await mkdir(sessionsDir, { recursive: true });
    const started = {
      _activity: 'skill.run.started',
      schemaVersion: 1,
      type: 'skill.run.started',
      recordId: 'skill-run-start-run-69',
      name: 'test',
      sourceId: 'project-agentcode:test:test',
      packageHash: 'a'.repeat(64),
      skillRunId: 'run-69',
      childArchiveRef: 'archive/run-69.jsonl',
      createdAt: 10,
      _ts: 10,
    };
    try {
      await writeFile(filePath, `${JSON.stringify(started)}\n`, 'utf8');

      const restored = await loadSession(filePath, root);

      expect(restored.messages).toEqual([]);
      expect(restored.providerContext).toEqual([]);
      expect(restored.activities).toEqual([
        expect.objectContaining({ type: 'skill.run.started', skillRunId: 'run-69' }),
        expect.objectContaining({
          type: 'skill.run.interrupted',
          recordId: 'skill-run-start-run-69-interrupted',
          skillRunId: 'run-69',
          childArchiveRef: 'archive/run-69.jsonl',
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('未知或损坏的 tagged record 不得降级恢复为 legacy message 或计入 turnCount', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-tagged-records-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const filePath = join(sessionsDir, '20260102-030405-ac70.jsonl');
    const disguisedRecords = [
      {
        _record: 'future-envelope',
        schemaVersion: 77,
        role: 'user',
        content: 'must not become a user turn',
        _ts: 1,
        _ui: { id: 'future-user', createdAt: 1, author: 'user' },
      },
      {
        _record: 'skill-turn',
        schemaVersion: 1,
        transactionId: 'malformed-envelope',
        role: 'assistant',
        content: 'must not become an assistant message',
        _ts: 2,
        _ui: { id: 'future-agent', createdAt: 2, author: 'agent' },
      },
      {
        _activity: 'skill.future',
        type: 'skill.future',
        role: 'user',
        content: 'must not become an activity turn',
        _ts: 3,
        _ui: { id: 'future-activity', createdAt: 3, author: 'user' },
      },
    ];
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(
        filePath,
        `${disguisedRecords.map((record) => JSON.stringify(record)).join('\n')}\n${archivedText('user', 'known', 4, 'known-user')}\n`,
        'utf8',
      );

      const restored = await loadSession(filePath, root);
      const summaries = await listSessions(root);

      expect(restored.providerContext).toEqual([{ role: 'user', content: 'known' }]);
      expect(restored.messages.map((message) => message.id)).toEqual(['known-user']);
      expect(restored.activities).toEqual([]);
      expect(summaries[0]).toMatchObject({ messageCount: 1, turnCount: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('只展开完整已知 skill-turn，并以 uiText 构造 TUI、以 content 构造 Provider turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-skill-turn-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    try {
      const archive = new SessionArchive({
        sessionsDir,
        now: () => 42,
        randomHex: () => 'ac72',
      });
      await archive.appendSkillTurnEnvelope(createSkillTurnEnvelope());

      const restored = await loadSession(archive.filePath, root);
      const summaries = await listSessions(root);

      expect(restored.providerContext).toEqual([
        {
          role: 'user',
          content: '<skill-invocation name="test">--fast</skill-invocation>',
          provenance: 'skill-invocation',
          uiText: '/skill test --fast',
        },
        { role: 'assistant', content: 'Tests passed.', provenance: 'skill-result', uiText: 'Tests passed.' },
      ]);
      expect(restored.messages.map((message) => message.parts[0])).toEqual([
        { type: 'text', text: '/skill test --fast' },
        { type: 'text', text: 'Tests passed.' },
      ]);
      expect(restored.activities).toEqual([createSkillTurnEnvelope().result]);
      expect(summaries[0]).toMatchObject({ messageCount: 2, turnCount: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('未闭合工具调用后的未知完整未来行仍按 byte 保留，framing repair 后可追加并恢复新 turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-framing-'));
    const sessionsDir = join(root, '.agentcode', 'sessions');
    const sessionId = '20260102-030405-ac73';
    const filePath = join(sessionsDir, `${sessionId}.jsonl`);
    const knownLine = archivedText('user', 'known', 1, 'u-known');
    const orphanLine = JSON.stringify({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'orphan-call', name: 'read_file', argumentsText: '{}' }],
      _ts: 2,
    });
    const unknownLine = JSON.stringify({ _record: 'future-envelope', schemaVersion: 77, payload: { keep: true } });
    const completePrefix = Buffer.from(`${knownLine}\n${orphanLine}\n${unknownLine}\n`, 'utf8');
    try {
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(filePath, Buffer.concat([completePrefix, Buffer.from('{"torn":', 'utf8')]));

      const first = await loadSession(filePath, root);
      expect(first.providerContext).toEqual([{ role: 'user', content: 'known' }]);
      expect(first.source?.repairOffset).toBe(completePrefix.length);
      const before = await stat(filePath);
      const archive = new SessionArchive({
        sessionsDir,
        resume: {
          sessionId,
          repairOffset: first.source!.repairOffset!,
          expectedFile: {
            size: before.size,
            mtimeMs: before.mtimeMs,
            dev: before.dev,
            ino: before.ino,
          },
        },
      });
      await expect(archive.appendSkillTurnEnvelope(createSkillTurnEnvelope())).resolves.toEqual({ status: 'committed' });

      const repaired = await readFile(filePath);
      expect(repaired.subarray(0, completePrefix.length).equals(completePrefix)).toBe(true);
      expect(repaired.toString('utf8')).not.toContain('"torn"');
      const second = await loadSession(filePath, root);
      expect(second.providerContext).toEqual([
        { role: 'user', content: 'known' },
        {
          role: 'user',
          content: '<skill-invocation name="test">--fast</skill-invocation>',
          provenance: 'skill-invocation',
          uiText: '/skill test --fast',
        },
        { role: 'assistant', content: 'Tests passed.', provenance: 'skill-result', uiText: 'Tests passed.' },
      ]);
      expect(second.activities).toEqual([createSkillTurnEnvelope().result]);
      expect(second.source?.repairOffset).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('不展开缺少任一 payload 或未换行终止的 skill-turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentcode-restore-incomplete-envelope-'));
    const filePath = join(root, '20260102-030405-ac74.jsonl');
    const envelope = {
      _record: 'skill-turn',
      schemaVersion: 1,
      transactionId: 'tx-incomplete',
      invocation: {
        role: 'user',
        content: 'provider input',
        provenance: 'skill-invocation',
        uiText: '/skill test',
        _ts: 1,
        _ui: { id: 'u', createdAt: 1, author: 'user' },
      },
      summary: {
        role: 'assistant',
        content: 'summary',
        provenance: 'skill-result',
        uiText: 'summary',
        _ts: 2,
        _ui: { id: 'a', createdAt: 2, author: 'agent' },
      },
    };
    try {
      await writeFile(filePath, `${JSON.stringify(envelope)}\n${JSON.stringify({ ...envelope, result: createSkillTurnEnvelope().result })}`, 'utf8');

      const restored = await loadSession(filePath);
      expect(restored.providerContext).toEqual([]);
      expect(restored.messages).toEqual([]);
      expect(restored.activities).toEqual([]);
      expect(restored.source?.repairOffset).toBe(Buffer.byteLength(`${JSON.stringify(envelope)}\n`, 'utf8'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function archivedText(role: 'user' | 'assistant', content: string, timestamp: number, id: string): string {
  return JSON.stringify({
    role,
    content,
    _ts: timestamp,
    _ui: { id, createdAt: timestamp, author: role === 'user' ? 'user' : 'agent' },
  });
}

function createArchivedSkillActivities(): string[] {
  const base = {
    schemaVersion: 1,
    name: 'test',
    sourceId: 'bundled:test',
    packageHash: 'a'.repeat(64),
  } as const;
  const records: SkillSessionArchiveActivity[] = [
    { type: 'skill.activated', recordId: 'r-1', ...base, createdAt: 2 },
    {
      type: 'skill.updated',
      recordId: 'r-2',
      ...base,
      previousPackageHash: 'b'.repeat(64),
      createdAt: 3,
    },
    { type: 'skill.deactivated', recordId: 'r-3', ...base, reason: 'user', createdAt: 4 },
    { type: 'skill.invalidated', recordId: 'r-4', ...base, reason: 'missing', createdAt: 5 },
    {
      type: 'skill.run.started',
      recordId: 'r-5',
      ...base,
      skillRunId: 'run-1',
      childArchiveRef: 'archive/run-1.jsonl',
      createdAt: 6,
    },
    {
      type: 'skill.run.completed',
      recordId: 'r-6',
      ...base,
      skillRunId: 'run-1',
      childArchiveRef: 'archive/run-1.jsonl',
      summary: 'done',
      fallback: false,
      createdAt: 7,
    },
    {
      type: 'skill.run.failed',
      recordId: 'r-7',
      ...base,
      skillRunId: 'run-2',
      childArchiveRef: 'archive/run-2.jsonl',
      reason: 'provider_error',
      createdAt: 8,
    },
    {
      type: 'skill.run.stopped',
      recordId: 'r-8',
      ...base,
      skillRunId: 'run-3',
      childArchiveRef: 'archive/run-3.jsonl',
      reason: 'user',
      createdAt: 9,
    },
  ];
  return records.map((record) => JSON.stringify({ _activity: record.type, schemaVersion: 1, ...record, _ts: record.createdAt }));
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
    result: {
      type: 'skill.run.completed',
      recordId: 'result-1',
      skillRunId: 'skill-run-1',
      name: 'test',
      sourceId: 'bundled:test',
      packageHash: 'a'.repeat(64),
      childArchiveRef: 'archive/skill-run-1.jsonl',
      summary: 'Tests passed.',
      fallback: false,
      createdAt: 42,
    },
  };
}
