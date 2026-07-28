import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, link, lstat, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { ChatMessage as ProviderChatMessage } from '../providers/types.js';
import { AgentCodeError } from '../shared/errors.js';
import { createId } from '../shared/ids.js';
import {
  type FileFingerprint,
  fingerprintsMatch,
  openSafeFileForUpdate,
  toFileFingerprint,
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
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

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
  beforeArchiveRepairCommit?: () => void | Promise<void>;
  afterArchiveRepairInstall?: (input: { readonly displacedPath: string }) => void | Promise<void>;
  syncArchiveDirectory?: (directory: string) => Promise<void>;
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

interface OpenedSessionArchive {
  handle: FileHandle;
  fingerprint: FileFingerprint;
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
  private readonly beforeArchiveRepairCommit: SessionArchiveOptions['beforeArchiveRepairCommit'];
  private readonly afterArchiveRepairInstall: SessionArchiveOptions['afterArchiveRepairInstall'];
  private readonly syncArchiveDirectory: (directory: string) => Promise<void>;
  private repairOffset: number | undefined;
  private expectedFile: FileFingerprint | undefined;
  private pending: Promise<void> = Promise.resolve();
  private currentState: SessionArchiveState = 'ready';
  private unresolvedRecord: StrictRecord | undefined;
  private repairMarkerOwned = false;
  private repairCleanupUncertain = false;

  constructor(options: SessionArchiveOptions) {
    this.sessionsDir = resolve(options.sessionsDir);
    this.storageRoot = dirname(dirname(this.sessionsDir));
    this.now = options.now ?? Date.now;
    this.createUiId = options.createUiId ?? ((author) => createId(author === 'user' ? 'user' : 'assistant'));
    this.io = createFileIo(options.io);
    this.beforeArchiveRepairCommit = options.beforeArchiveRepairCommit;
    this.afterArchiveRepairInstall = options.afterArchiveRepairInstall;
    this.syncArchiveDirectory = options.syncArchiveDirectory ?? syncSessionDirectory;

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
    let opened: OpenedSessionArchive | undefined;
    let reconciledAfterFailure = false;
    let result: ArchiveCommitResult;
    try {
      opened = await this.openArchive();
      try {
        const complete = await this.prepareOpenedArchive(opened);
        const inspection = inspectIdentity(complete, record);
        if (inspection === 'conflict') {
          this.markUncertain(record);
          result = { status: 'uncertain' };
        } else if (inspection === 'match') {
          await this.io.sync(opened.handle);
          result = { status: 'committed' };
        } else {
          const body = Buffer.from(`${record.serialized}\n`, 'utf8');
          if (complete.length + body.length > MAX_SESSION_BYTES) {
            throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
          }
          await writeAtEnd(this.io, opened.handle, body, complete.length);
          await this.io.sync(opened.handle);
          if (process.platform !== 'win32') await this.io.chmod(opened.handle, FILE_MODE);
          result = { status: 'committed' };
        }
      } catch {
        reconciledAfterFailure = true;
        this.markUncertain(record);
        result = await this.reconcileHeldRecord(opened, record);
      }
    } catch {
      this.markUncertain(record);
      return this.reconcileRecord(record);
    }

    try {
      await this.io.close(opened.handle);
      opened = undefined;
    } catch {
      if (opened !== undefined) await this.io.close(opened.handle).catch(() => undefined);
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
    opened: OpenedSessionArchive,
    record: StrictRecord,
  ): Promise<ArchiveCommitResult> {
    try {
      const complete = await this.prepareOpenedArchive(opened);
      const inspection = inspectIdentity(complete, record);
      if (inspection === 'conflict') return { status: 'uncertain' };
      await this.io.sync(opened.handle);
      return { status: inspection === 'match' ? 'committed' : 'not_committed' };
    } catch {
      return { status: 'uncertain' };
    }
  }

  private async reconcileRecord(record: StrictRecord): Promise<ArchiveCommitResult> {
    let opened: OpenedSessionArchive | undefined;
    try {
      opened = await this.openArchive();
      const result = await this.reconcileHeldRecord(opened, record);
      await this.io.close(opened.handle);
      opened = undefined;
      if (result.status === 'uncertain') {
        this.markUncertain(record);
        return result;
      }
      this.currentState = 'ready';
      this.unresolvedRecord = undefined;
      return result;
    } catch {
      if (opened !== undefined) await this.io.close(opened.handle).catch(() => undefined);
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
    try {
      const complete = await this.prepareOpenedArchive(opened);
      const body = Buffer.from(`${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
      if (complete.length + body.length > MAX_SESSION_BYTES) {
        throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
      }
      await writeAtEnd(this.io, opened.handle, body, complete.length);
      await this.io.sync(opened.handle);
      if (process.platform !== 'win32') await this.io.chmod(opened.handle, FILE_MODE);
    } finally {
      await this.io.close(opened.handle);
    }
  }

  private async openArchive(): Promise<OpenedSessionArchive> {
    try {
      if (this.repairCleanupUncertain) {
        throw new Error('Session archive repair marker cleanup is uncertain.');
      }
      if (this.repairMarkerOwned) {
        try {
          await lstat(this.filePath);
        } catch (error) {
          if (isNodeError(error) && error.code === 'ENOENT') {
            throw new Error('Session archive target is absent during unresolved repair.');
          }
          throw error;
        }
      } else {
        await assertNoSessionRepairMarker(this.filePath);
      }
      const opened = await openSafeFileForUpdate(this.storageRoot, this.filePath, FILE_MODE, false);
      return { handle: opened.handle, fingerprint: opened.fingerprint };
    } catch (error) {
      this.currentState = 'archive_io_uncertain';
      throw error;
    }
  }

  private async prepareOpenedArchive(opened: OpenedSessionArchive): Promise<Buffer> {
    const current = await readArchive(this.io, opened.handle);
    opened.fingerprint = toFileFingerprint(await opened.handle.stat());
    let repairOffset: number | undefined;
    if (this.repairOffset !== undefined) {
      if (
        this.expectedFile === undefined ||
        !fingerprintsMatch(this.expectedFile, opened.fingerprint) ||
        this.repairOffset > opened.fingerprint.size
      ) {
        throw new Error('Session archive changed after restore; refusing to apply a stale repair offset.');
      }
      repairOffset = this.repairOffset;
    } else {
      const completeLength = lastCompleteLineOffset(current);
      if (completeLength < current.length) repairOffset = completeLength;
    }

    if (repairOffset !== undefined && repairOffset < current.length) {
      const repaired = current.subarray(0, repairOffset);
      await this.replaceTornArchive(opened, current, repaired);
      this.repairOffset = undefined;
      this.expectedFile = undefined;
      return repaired;
    }
    this.repairOffset = undefined;
    this.expectedFile = undefined;
    return current;
  }

  private async replaceTornArchive(
    opened: OpenedSessionArchive,
    current: Buffer,
    repaired: Buffer,
  ): Promise<void> {
    const directory = dirname(this.filePath);
    const stem = basename(this.filePath);
    const suffix = randomBytes(8).toString('hex');
    const tempPath = join(directory, `.${stem}.${suffix}.repair`);
    const displacedPath = join(directory, `.${stem}.${suffix}.torn`);
    let tempHandle: FileHandle | undefined;
    let installed: Stats | undefined;
    let installationCommitted = false;
    await this.ensureRepairMarker();
    try {
      tempHandle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, FILE_MODE);
      await tempHandle.writeFile(current);
      await this.io.truncate(tempHandle, repaired.length);
      await this.io.sync(tempHandle);
      if (process.platform !== 'win32') await this.io.chmod(tempHandle, FILE_MODE);
      await this.io.close(tempHandle);
      tempHandle = undefined;

      await this.beforeArchiveRepairCommit?.();
      const displacedFingerprint = opened.fingerprint;
      await this.io.close(opened.handle);
      await rename(this.filePath, displacedPath);
      await assertStableSessionFile(this.io, displacedPath, displacedFingerprint, current);

      await link(tempPath, this.filePath);
      await rm(tempPath, { force: true });
      installed = await lstat(this.filePath);
      assertRegularSingleLink(installed);
      const next = await this.openArchive();
      opened.handle = next.handle;
      opened.fingerprint = next.fingerprint;
      const installedContent = await readArchive(this.io, opened.handle);
      opened.fingerprint = toFileFingerprint(await opened.handle.stat());
      if (!installedContent.equals(repaired)) {
        throw new Error('Repaired session archive content changed during installation.');
      }
      await this.afterArchiveRepairInstall?.({ displacedPath });
      await assertStableSessionFile(this.io, displacedPath, displacedFingerprint, current);
      await this.syncArchiveDirectory(directory);
      installationCommitted = true;
      await rm(sessionRepairMarkerPath(this.filePath));
      await this.syncArchiveDirectory(directory);
      this.repairMarkerOwned = false;
    } catch (error) {
      if (installationCommitted) this.repairCleanupUncertain = true;
      if (installed !== undefined) {
        await this.io.close(opened.handle).catch(() => undefined);
        if (!installationCommitted) {
          try {
            const target = await lstat(this.filePath);
            if (fingerprintsMatch(toFileFingerprint(installed), toFileFingerprint(target))) {
              await rename(this.filePath, join(directory, `.${stem}.${randomBytes(8).toString('hex')}.repair-failed`));
            }
          } catch {
            // Preserve every ambiguous target while the repair marker keeps future opens fail closed.
          }
        }
      }
      await this.ensureRepairMarker().catch(() => undefined);
      await this.syncArchiveDirectory(directory).catch(() => undefined);
      throw error;
    } finally {
      await tempHandle?.close().catch(() => undefined);
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  private async ensureRepairMarker(): Promise<void> {
    const markerPath = sessionRepairMarkerPath(this.filePath);
    if (this.repairMarkerOwned) {
      try {
        await lstat(markerPath);
        return;
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      }
    }
    const marker = await open(markerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, FILE_MODE);
    try {
      await marker.writeFile('session archive repair requires reconciliation\n', 'utf8');
      await marker.sync();
    } finally {
      await marker.close();
    }
    this.repairMarkerOwned = true;
    await this.syncArchiveDirectory(dirname(this.filePath));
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

function sessionRepairMarkerPath(filePath: string): string {
  return `${filePath}.repair-uncertain`;
}

async function assertNoSessionRepairMarker(filePath: string): Promise<void> {
  try {
    await lstat(sessionRepairMarkerPath(filePath));
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Session archive has an unresolved torn-tail repair.');
}

async function assertStableSessionFile(
  io: SessionArchiveFileIo,
  filePath: string,
  expected: FileFingerprint,
  expectedContent: Buffer,
): Promise<void> {
  const info = await lstat(filePath);
  assertRegularSingleLink(info);
  if (!fingerprintsMatch(expected, toFileFingerprint(info)) || info.size !== expectedContent.length) {
    throw new Error('Session archive changed before torn-tail repair commit.');
  }
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW);
  try {
    const content = await readArchive(io, handle);
    if (!content.equals(expectedContent)) {
      throw new Error('Session archive changed during torn-tail repair commit.');
    }
  } finally {
    await io.close(handle);
  }
}

function assertRegularSingleLink(info: Stats): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error('Session archive repair target must be a regular single-link file.');
  }
}

async function syncSessionDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function readArchive(io: SessionArchiveFileIo, handle: FileHandle): Promise<Buffer> {
  const before = await handle.stat();
  assertRegularSingleLink(before);
  if (before.size > MAX_SESSION_BYTES) {
    throw new RangeError(`Session archive exceeds ${MAX_SESSION_BYTES} bytes.`);
  }
  const buffer = Buffer.alloc(before.size);
  let offset = 0;
  while (offset < buffer.length) {
    const result = await io.read(handle, buffer, offset, buffer.length - offset, offset);
    if (result.bytesRead === 0) throw new Error('Session archive read made no progress.');
    offset += result.bytesRead;
  }
  const after = await handle.stat();
  if (!fingerprintsMatch(toFileFingerprint(before), toFileFingerprint(after)) || offset !== buffer.length) {
    throw new Error('Session archive changed while it was read.');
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
