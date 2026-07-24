import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { ChatMessage as ProviderChatMessage } from '../providers/types.js';
import { AgentCodeError } from '../shared/errors.js';
import { createId } from '../shared/ids.js';
import {
  type FileFingerprint,
  fingerprintsMatch,
  openSafeFileForUpdate,
} from '../shared/safeFs.js';
import {
  archiveSessionActivity,
  type ArchivedSessionMessage,
  createArchivedSkillTurnEnvelope,
  cloneProviderMessage,
  type SessionArchiveActivity,
  type SkillSessionArchiveActivity,
  type SkillTurnEnvelopeInput,
} from './archiveSchema.js';

export { parseSessionArchiveActivity } from './archiveSchema.js';
export type {
  ArchivedSkillTurnEnvelope,
  LegacySessionArchiveActivity,
  SessionArchiveActivity,
  SkillSessionArchiveActivity,
  SkillTerminalArchiveActivity,
  SkillTurnEnvelopeInput,
} from './archiveSchema.js';

const FILE_MODE = 0o600;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;
const SESSION_ID_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

export type ArchiveCommitStatus = 'committed' | 'not_committed' | 'uncertain';
export type SessionArchiveState = 'ready' | 'archive_io_uncertain';

export interface ArchiveCommitResult {
  readonly status: ArchiveCommitStatus;
}

export interface SessionArchiveResumeOptions {
  sessionId: string;
  repairOffset?: number;
  expectedFile?: FileFingerprint;
}

export interface SessionArchiveFileIo {
  read(
    handle: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
  write(
    handle: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  sync(handle: FileHandle): Promise<void>;
  truncate(handle: FileHandle, length: number): Promise<void>;
  chmod(handle: FileHandle, mode: number): Promise<void>;
  close(handle: FileHandle): Promise<void>;
}

export interface SessionArchiveOptions {
  sessionsDir: string;
  resume?: SessionArchiveResumeOptions;
  now?: () => number;
  createUiId?: (author: 'user' | 'agent') => string;
  randomHex?: () => string;
  /** Injectable held-handle operations for crash-boundary tests. */
  io?: Partial<SessionArchiveFileIo>;
}

export interface SessionArchivePort {
  append(messages: readonly ProviderChatMessage[]): Promise<void>;
  appendActivity?(activity: SessionArchiveActivity): Promise<unknown>;
  appendSkillTurnEnvelope?(envelope: SkillTurnEnvelopeInput): Promise<ArchiveCommitResult>;
  reconcile?(): Promise<ArchiveCommitResult>;
  readonly state?: SessionArchiveState;
  assertReady?(): void;
}

export interface StrictSessionArchivePort extends SessionArchivePort {
  appendActivity(activity: SessionArchiveActivity): Promise<ArchiveCommitResult>;
  appendSkillTurnEnvelope(envelope: SkillTurnEnvelopeInput): Promise<ArchiveCommitResult>;
  reconcile(): Promise<ArchiveCommitResult>;
  readonly state: SessionArchiveState;
  assertReady(): void;
}

export class ArchiveIoUncertainError extends AgentCodeError {
  readonly code = 'archive_io_uncertain';

  constructor() {
    super({
      code: 'archive_io_uncertain',
      message: 'Session archive is frozen in archive_io_uncertain state.',
      retryable: false,
    });
    this.name = 'ArchiveIoUncertainError';
  }
}

interface StrictRecord {
  readonly kind: 'activity' | 'skill-turn';
  readonly id: string;
  readonly serialized: string;
}

type IdentityInspection = 'absent' | 'match' | 'conflict';

export class SessionArchive implements StrictSessionArchivePort {
  readonly sessionId: string;
  readonly filePath: string;

  private readonly sessionsDir: string;
  private readonly storageRoot: string;
  private readonly now: () => number;
  private readonly createUiId: (author: 'user' | 'agent') => string;
  private readonly io: SessionArchiveFileIo;
  private repairOffset: number | undefined;
  private expectedFile: FileFingerprint | undefined;
  private pending: Promise<void> = Promise.resolve();
  private currentState: SessionArchiveState = 'ready';
  private unresolvedRecord: StrictRecord | undefined;

  constructor(options: SessionArchiveOptions) {
    this.sessionsDir = resolve(options.sessionsDir);
    this.storageRoot = dirname(dirname(this.sessionsDir));
    this.now = options.now ?? Date.now;
    this.createUiId = options.createUiId ?? ((author) => createId(author === 'user' ? 'user' : 'assistant'));
    this.io = createFileIo(options.io);

    const sessionId =
      options.resume?.sessionId ?? createSessionId(this.now(), options.randomHex?.() ?? randomBytes(2).toString('hex'));
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new Error(`Invalid session ID: ${sessionId}`);
    }
    if (
      options.resume?.repairOffset !== undefined &&
      (!Number.isSafeInteger(options.resume.repairOffset) || options.resume.repairOffset < 0)
    ) {
      throw new RangeError('repairOffset must be a non-negative safe integer.');
    }

    this.sessionId = sessionId;
    this.filePath = join(this.sessionsDir, `${sessionId}.jsonl`);
    this.repairOffset = options.resume?.repairOffset;
    this.expectedFile = options.resume?.expectedFile;
    if (this.repairOffset !== undefined && this.expectedFile === undefined) {
      throw new Error('A repair offset requires the restored file fingerprint.');
    }
  }

  get state(): SessionArchiveState {
    return this.currentState;
  }

  assertReady(): void {
    if (this.currentState !== 'ready') throw new ArchiveIoUncertainError();
  }

  append(messages: readonly ProviderChatMessage[]): Promise<void> {
    const snapshot = messages.map(cloneProviderMessage);
    return this.serialize(async () => {
      this.assertReady();
      try {
        await this.appendRecords(snapshot.map((message) => this.archiveMessage(message)));
      } catch (error) {
        console.warn(`[SessionArchive] 会话存档失败: ${this.filePath}`, error);
      }
    });
  }

  appendActivity(activity: SessionArchiveActivity): Promise<ArchiveCommitResult> {
    const snapshot = structuredClone(activity);
    return this.serialize(async () => {
      if (this.currentState !== 'ready') return { status: 'uncertain' };
      const record = archiveSessionActivity(snapshot);
      if (isSkillActivity(snapshot)) {
        return this.appendStrictRecord({
          kind: 'activity',
          id: snapshot.recordId,
          serialized: JSON.stringify(record),
        });
      }
      try {
        await this.appendRecords([record]);
        return { status: 'committed' };
      } catch (error) {
        console.warn(`[SessionArchive] 会话活动存档失败: ${this.filePath}`, error);
        return { status: 'not_committed' };
      }
    });
  }

  appendSkillTurnEnvelope(envelope: SkillTurnEnvelopeInput): Promise<ArchiveCommitResult> {
    const snapshot = structuredClone(envelope);
    return this.serialize(async () => {
      if (this.currentState !== 'ready') return { status: 'uncertain' };
      const archived = createArchivedSkillTurnEnvelope(snapshot);
      return this.appendStrictRecord({
        kind: 'skill-turn',
        id: archived.transactionId,
        serialized: JSON.stringify(archived),
      });
    });
  }

  reconcile(): Promise<ArchiveCommitResult> {
    return this.serialize(async () => {
      if (this.unresolvedRecord === undefined) {
        return { status: this.currentState === 'ready' ? 'committed' : 'uncertain' };
      }
      return this.reconcileRecord(this.unresolvedRecord);
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async appendStrictRecord(record: StrictRecord): Promise<ArchiveCommitResult> {
    let handle: FileHandle | undefined;
    let reconciledAfterFailure = false;
    let result: ArchiveCommitResult;
    try {
      const opened = await this.openArchive();
      handle = opened.handle;
      try {
        const complete = await this.prepareOpenedArchive(handle, opened.fingerprint);
        const inspection = inspectIdentity(complete, record);
        if (inspection === 'conflict') {
          this.markUncertain(record);
          result = { status: 'uncertain' };
        } else if (inspection === 'match') {
          await this.io.sync(handle);
          result = { status: 'committed' };
        } else {
          const body = Buffer.from(`${record.serialized}\n`, 'utf8');
          if (complete.length + body.length > MAX_SESSION_BYTES) {
            throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
          }
          await writeAtEnd(this.io, handle, body, complete.length);
          await this.io.sync(handle);
          if (process.platform !== 'win32') await this.io.chmod(handle, FILE_MODE);
          result = { status: 'committed' };
        }
      } catch {
        reconciledAfterFailure = true;
        this.markUncertain(record);
        result = await this.reconcileHeldRecord(handle, opened.fingerprint, record);
      }
    } catch {
      this.markUncertain(record);
      return this.reconcileRecord(record);
    }

    try {
      await this.io.close(handle);
      handle = undefined;
    } catch {
      if (handle !== undefined) await this.io.close(handle).catch(() => undefined);
      this.markUncertain(record);
      return this.reconcileRecord(record);
    }

    if (reconciledAfterFailure && result.status !== 'uncertain') {
      this.currentState = 'ready';
      this.unresolvedRecord = undefined;
    }
    return result;
  }

  private async reconcileHeldRecord(
    handle: FileHandle,
    fingerprint: FileFingerprint,
    record: StrictRecord,
  ): Promise<ArchiveCommitResult> {
    try {
      const complete = await this.prepareOpenedArchive(handle, fingerprint);
      const inspection = inspectIdentity(complete, record);
      if (inspection === 'conflict') return { status: 'uncertain' };
      await this.io.sync(handle);
      return { status: inspection === 'match' ? 'committed' : 'not_committed' };
    } catch {
      return { status: 'uncertain' };
    }
  }

  private async reconcileRecord(record: StrictRecord): Promise<ArchiveCommitResult> {
    let handle: FileHandle | undefined;
    try {
      const opened = await this.openArchive();
      handle = opened.handle;
      const result = await this.reconcileHeldRecord(handle, opened.fingerprint, record);
      await this.io.close(handle);
      handle = undefined;
      if (result.status === 'uncertain') {
        this.markUncertain(record);
        return result;
      }
      this.currentState = 'ready';
      this.unresolvedRecord = undefined;
      return result;
    } catch {
      if (handle !== undefined) await this.io.close(handle).catch(() => undefined);
      this.markUncertain(record);
      return { status: 'uncertain' };
    }
  }

  private markUncertain(record: StrictRecord): void {
    this.currentState = 'archive_io_uncertain';
    this.unresolvedRecord = record;
  }

  private async appendRecords(records: readonly unknown[]): Promise<void> {
    if (records.length === 0) return;

    const opened = await this.openArchive();
    const { handle } = opened;
    try {
      const complete = await this.prepareOpenedArchive(handle, opened.fingerprint);
      const body = Buffer.from(`${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
      if (complete.length + body.length > MAX_SESSION_BYTES) {
        throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
      }
      await writeAtEnd(this.io, handle, body, complete.length);
      await this.io.sync(handle);
      if (process.platform !== 'win32') await this.io.chmod(handle, FILE_MODE);
    } finally {
      await this.io.close(handle);
    }
  }

  private openArchive() {
    return openSafeFileForUpdate(this.storageRoot, this.filePath, FILE_MODE, false);
  }

  private async prepareOpenedArchive(handle: FileHandle, fingerprint: FileFingerprint): Promise<Buffer> {
    if (this.repairOffset !== undefined) {
      if (
        this.expectedFile === undefined ||
        !fingerprintsMatch(this.expectedFile, fingerprint) ||
        this.repairOffset > fingerprint.size
      ) {
        throw new Error('Session archive changed after restore; refusing to apply a stale repair offset.');
      }
      await this.io.truncate(handle, this.repairOffset);
      await this.io.sync(handle);
      this.repairOffset = undefined;
      this.expectedFile = undefined;
    }

    const current = await readArchive(this.io, handle);
    const completeLength = lastCompleteLineOffset(current);
    if (completeLength < current.length) {
      await this.io.truncate(handle, completeLength);
      await this.io.sync(handle);
      return current.subarray(0, completeLength);
    }
    return current;
  }

  private archiveMessage(message: ProviderChatMessage): ArchivedSessionMessage {
    const timestamp = this.now();
    if (message.role === 'tool') {
      return { ...message, _ts: timestamp };
    }
    if ('toolCalls' in message) {
      return { ...message, toolCalls: message.toolCalls.map((call) => ({ ...call })), _ts: timestamp };
    }
    if (message.provenance === 'steer') return { ...message, _ts: timestamp };
    const author = message.role === 'user' ? 'user' : 'agent';
    return {
      ...message,
      _ts: timestamp,
      _ui: { id: this.createUiId(author), createdAt: timestamp, author },
    };
  }
}

function createFileIo(overrides: Partial<SessionArchiveFileIo> | undefined): SessionArchiveFileIo {
  return {
    read: overrides?.read ?? ((handle, buffer, offset, length, position) => handle.read(buffer, offset, length, position)),
    write:
      overrides?.write ?? ((handle, buffer, offset, length, position) => handle.write(buffer, offset, length, position)),
    sync: overrides?.sync ?? ((handle) => handle.sync()),
    truncate: overrides?.truncate ?? ((handle, length) => handle.truncate(length)),
    chmod: overrides?.chmod ?? ((handle, mode) => handle.chmod(mode)),
    close: overrides?.close ?? ((handle) => handle.close()),
  };
}

function isSkillActivity(activity: SessionArchiveActivity): activity is SkillSessionArchiveActivity {
  return activity.type.startsWith('skill.');
}

async function readArchive(io: SessionArchiveFileIo, handle: FileHandle): Promise<Buffer> {
  const stats = await handle.stat();
  if (stats.size > MAX_SESSION_BYTES) {
    throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
  }
  const buffer = Buffer.alloc(stats.size);
  let offset = 0;
  while (offset < buffer.length) {
    const result = await io.read(handle, buffer, offset, buffer.length - offset, offset);
    if (result.bytesRead === 0) throw new Error('Session archive read made no progress.');
    offset += result.bytesRead;
  }
  return buffer;
}

function lastCompleteLineOffset(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  const index = buffer.lastIndexOf(0x0a);
  return index < 0 ? 0 : index + 1;
}

function inspectIdentity(buffer: Buffer, target: StrictRecord): IdentityInspection {
  let matches = 0;
  let conflicts = 0;
  let start = 0;
  for (let index = 0; index < buffer.length; index++) {
    if (buffer[index] !== 0x0a) continue;
    const end = index > start && buffer[index - 1] === 0x0d ? index - 1 : index;
    const text = buffer.subarray(start, end).toString('utf8');
    start = index + 1;
    if (text.trim().length === 0) continue;
    try {
      const value: unknown = JSON.parse(text);
      if (!hasTargetIdentity(value, target)) continue;
      if (text === target.serialized) matches++;
      else conflicts++;
    } catch {
      // A newline-terminated unknown or invalid record is framing-complete and must be preserved.
    }
  }
  if (conflicts > 0 || matches > 1) return 'conflict';
  return matches === 1 ? 'match' : 'absent';
}

function hasTargetIdentity(value: unknown, target: StrictRecord): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (target.kind === 'activity') {
    return typeof record['_activity'] === 'string' && record['recordId'] === target.id;
  }
  return record['_record'] === 'skill-turn' && record['transactionId'] === target.id;
}

async function writeAtEnd(
  io: SessionArchiveFileIo,
  handle: FileHandle,
  buffer: Buffer,
  initialPosition: number,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const result = await io.write(handle, buffer, offset, buffer.length - offset, initialPosition + offset);
    if (result.bytesWritten === 0) throw new Error('Session archive write made no progress.');
    offset += result.bytesWritten;
  }
}

function createSessionId(timestamp: number, randomHex: string): string {
  if (!/^[0-9a-f]{4}$/i.test(randomHex)) {
    throw new Error('Session random suffix must contain exactly four hexadecimal characters.');
  }
  const date = new Date(timestamp);
  const datePart = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const timePart = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${datePart}-${timePart}-${randomHex.toLowerCase()}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}
