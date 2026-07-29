import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  chmod,
  type FileHandle,
  link,
  lstat,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { assertPathWithin, ensurePrivateDirectory } from '../../shared/safeFs.js';
import { createWindowsAclPort, type WindowsAclPort } from '../../shared/windowsAcl.js';
import { SKILL_LIMITS } from './limits.js';

export type SkillRunArchiveRecord = Readonly<Record<string, unknown>> & { readonly type: string };

export interface SkillRunArchiveLimits {
  readonly maxArchiveBytes: number;
  readonly terminalReserveBytes: number;
  readonly maxNonterminalRecordBytes: number;
  readonly operationAllowanceBytes: number;
}

export interface SkillRunArchiveFileIo {
  open(path: string, flags: number): Promise<FileHandle>;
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
  close(handle: FileHandle): Promise<void>;
}

export interface SkillRunArchiveOpenOptions {
  readonly workspaceRoot: string;
  readonly skillRunId: string;
  readonly platform?: 'win32' | 'posix';
  readonly windowsAcl?: WindowsAclPort;
  readonly limits?: Partial<SkillRunArchiveLimits>;
  readonly io?: Partial<SkillRunArchiveFileIo>;
  readonly resume?: boolean;
  readonly afterArchiveRead?: () => void | Promise<void>;
  readonly beforeArchiveRepairCommit?: () => void | Promise<void>;
  readonly afterArchiveRepairInstall?: (input: { readonly displacedPath: string }) => void | Promise<void>;
  readonly syncArchiveDirectory?: (directory: string) => Promise<void>;
}

export type SkillRunArchiveInspection =
  | {
      readonly status: 'interrupted';
      readonly started?: SkillRunArchiveRecord;
      readonly terminal?: undefined;
    }
  | {
      readonly status: 'completed' | 'failed' | 'stopped' | 'archive_limit';
      readonly started?: SkillRunArchiveRecord;
      readonly terminal: SkillRunArchiveRecord;
    }
  | { readonly status: 'corrupt'; readonly terminal?: undefined };

export type SkillRunArchiveRecovery =
  | { readonly status: 'new' }
  | Exclude<SkillRunArchiveInspection, { readonly status: 'corrupt' }>;

export type SkillRunAppendOutcome = 'appended' | 'archive_limit' | 'already_terminal';

export type SkillRunAppendResult =
  | {
      readonly status: 'committed';
      readonly outcome: SkillRunAppendOutcome;
      readonly recordId?: string;
    }
  | { readonly status: 'not_committed'; readonly recordId: string }
  | { readonly status: 'uncertain'; readonly recordId?: string };

export type SkillRunOperationAdmission =
  | { readonly ok: true; readonly operation: SkillRunArchiveOperation }
  | { readonly ok: false; readonly reason: 'archive_limit' | 'archive_io_uncertain' };

interface PreparedRecord {
  readonly sourceFingerprint: string;
  readonly record: SkillRunArchiveRecord;
  readonly recordId: string;
  readonly body: Buffer;
}

interface ArchiveIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
  readonly birthtimeMs: number;
}

const TERMINAL_TYPES = new Set(['completed', 'failed', 'stopped', 'archive_limit']);
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const GENERATED_RECORD_ID_BYTES = 64;

const DEFAULT_FILE_IO: SkillRunArchiveFileIo = {
  open: (path, flags) => open(path, flags),
  read: (handle, buffer, offset, length, position) => handle.read(buffer, offset, length, position),
  write: (handle, buffer, offset, length, position) => handle.write(buffer, offset, length, position),
  sync: (handle) => handle.sync(),
  truncate: (handle, length) => handle.truncate(length),
  close: (handle) => handle.close(),
};

export class SkillRunArchiveOperation {
  #remaining: number;
  #closed = false;
  #handle: FileHandle | undefined;

  constructor(
    private readonly archive: SkillRunArchive,
    readonly operationId: string,
    allowance: number,
    handle: FileHandle,
    private readonly abortController?: AbortController,
  ) {
    this.#remaining = allowance;
    this.#handle = handle;
  }

  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.archive.appendOperationRecord(this, record);
  }

  finish(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#closed = true;
    const remaining = this.#remaining;
    this.#remaining = 0;
    return this.archive.releaseOperation(remaining, this.takeHandle());
  }

  get remaining(): number {
    return this.#remaining;
  }

  consume(bytes: number): void {
    this.#remaining -= bytes;
  }

  abort(): void {
    this.abortController?.abort();
  }

  get handle(): FileHandle {
    if (this.#closed || this.#handle === undefined) throw new Error('Child archive operation is closed.');
    return this.#handle;
  }

  closeWithoutRelease(): FileHandle | undefined {
    this.#closed = true;
    this.#remaining = 0;
    return this.takeHandle();
  }

  replaceHandleAfterRepair(handle: FileHandle): void {
    if (this.#closed || this.#handle === undefined) throw new Error('Child archive operation is closed.');
    this.#handle = handle;
  }

  private takeHandle(): FileHandle | undefined {
    const handle = this.#handle;
    this.#handle = undefined;
    return handle;
  }
}

export class SkillRunArchive {
  readonly filePath: string;
  readonly recovery: SkillRunArchiveRecovery;
  readonly #root: string;
  readonly #archiveDirectory: string;
  #canonicalFile: string;
  #identity: ArchiveIdentity;
  readonly #skillRunId: string;
  readonly #platform: 'win32' | 'posix';
  readonly #windowsAcl: WindowsAclPort | undefined;
  readonly #limits: SkillRunArchiveLimits;
  readonly #io: SkillRunArchiveFileIo;
  readonly #beforeArchiveRepairCommit: SkillRunArchiveOpenOptions['beforeArchiveRepairCommit'];
  readonly #afterArchiveRepairInstall: SkillRunArchiveOpenOptions['afterArchiveRepairInstall'];
  readonly #syncArchiveDirectory: (directory: string) => Promise<void>;
  #knownContent: Buffer;
  #bytes: number;
  #sequence: number;
  #reservedOperationBytes = 0;
  #terminal: boolean;
  #uncertain = false;
  #pendingRecord: PreparedRecord | undefined;
  #pending: Promise<void> = Promise.resolve();

  private constructor(input: {
    readonly root: string;
    readonly archiveDirectory: string;
    readonly filePath: string;
    readonly canonicalFile: string;
    readonly identity: ArchiveIdentity;
    readonly skillRunId: string;
    readonly platform: 'win32' | 'posix';
    readonly windowsAcl: WindowsAclPort | undefined;
    readonly limits: SkillRunArchiveLimits;
    readonly io: SkillRunArchiveFileIo;
    readonly beforeArchiveRepairCommit: SkillRunArchiveOpenOptions['beforeArchiveRepairCommit'];
    readonly afterArchiveRepairInstall: SkillRunArchiveOpenOptions['afterArchiveRepairInstall'];
    readonly syncArchiveDirectory: (directory: string) => Promise<void>;
    readonly recovery: SkillRunArchiveRecovery;
    readonly content: Buffer;
    readonly terminal: boolean;
  }) {
    this.#root = input.root;
    this.#archiveDirectory = input.archiveDirectory;
    this.filePath = input.filePath;
    this.#canonicalFile = input.canonicalFile;
    this.#identity = input.identity;
    this.#skillRunId = input.skillRunId;
    this.#platform = input.platform;
    this.#windowsAcl = input.windowsAcl;
    this.#limits = input.limits;
    this.#io = input.io;
    this.#beforeArchiveRepairCommit = input.beforeArchiveRepairCommit;
    this.#afterArchiveRepairInstall = input.afterArchiveRepairInstall;
    this.#syncArchiveDirectory = input.syncArchiveDirectory;
    this.recovery = input.recovery;
    this.#knownContent = Buffer.from(input.content);
    this.#bytes = input.content.byteLength;
    this.#sequence = countRecords(input.content);
    this.#terminal = input.terminal;
  }

  static async open(options: SkillRunArchiveOpenOptions): Promise<SkillRunArchive> {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(options.skillRunId)) throw new Error('Invalid skillRunId.');
    const limits = resolveLimits(options.limits);
    const root = resolve(options.workspaceRoot);
    const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    const syncArchiveDirectory = options.syncArchiveDirectory ?? syncDirectoryEntry;
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new Error('Private archive root must be an existing directory without links.');
    }
    const canonicalRoot = await realpath(root);
    const archiveDirectory = await ensurePrivateDirectory(canonicalRoot, join(canonicalRoot, 'archive'), 0o700);
    const canonicalArchiveDirectory = await realpath(archiveDirectory);
    assertPathWithin(canonicalRoot, canonicalArchiveDirectory);
    let windowsAcl = options.windowsAcl;
    if (platform === 'win32') {
      windowsAcl ??= createWindowsAclPort();
      await windowsAcl.secureRoot(canonicalRoot);
      await windowsAcl.verifyChild(canonicalRoot, canonicalArchiveDirectory);
    } else {
      await chmod(canonicalRoot, 0o700);
      await verifyPosix(canonicalRoot, 'directory', 0o700);
      await verifyPosix(canonicalArchiveDirectory, 'directory', 0o700);
    }

    const filePath = join(canonicalArchiveDirectory, `${options.skillRunId}.jsonl`);
    await assertNoRepairMarker(filePath);
    let created = false;
    try {
      const handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      created = true;
    } catch (error) {
      if (!options.resume || !isNodeError(error) || error.code !== 'EEXIST') throw error;
    }

    if (created && platform !== 'win32') await chmod(filePath, 0o600);
    let fileInfo = await lstat(filePath);
    assertRegularArchiveFile(fileInfo);
    const canonicalFile = await realpath(filePath);
    assertPathWithin(canonicalArchiveDirectory, canonicalFile);
    if (platform === 'win32') await windowsAcl!.verifyChild(canonicalRoot, filePath);
    else await verifyPosix(filePath, 'file', 0o600);

    let content = created ? Buffer.alloc(0) : await readExistingArchive(filePath, fileInfo, limits.maxArchiveBytes);
    if (content.byteLength === 0) {
      await syncArchiveDirectory(canonicalArchiveDirectory);
    }
    if (!created && content.byteLength > 0 && content[content.byteLength - 1] !== 0x0a) {
      await options.afterArchiveRead?.();
      const repairOffset = Math.max(0, content.lastIndexOf(0x0a) + 1);
      const repaired = content.subarray(0, repairOffset);
      if (inspectArchiveBuffer(repaired).status === 'corrupt') {
        throw new Error('Existing child archive is corrupt.');
      }
      await assertStableRecoveryPath({
        root: canonicalRoot,
        archiveDirectory: canonicalArchiveDirectory,
        filePath,
        canonicalFile,
        expected: fileInfo,
        platform,
        windowsAcl,
      });
      const replacement = await replaceTornArchiveFile({
        root: canonicalRoot,
        archiveDirectory: canonicalArchiveDirectory,
        filePath,
        expected: fileInfo,
        expectedContent: content,
        repairedContent: repaired,
        platform,
        windowsAcl,
        syncDirectory: syncArchiveDirectory,
        ...(options.beforeArchiveRepairCommit === undefined
          ? {}
          : { beforeCommit: options.beforeArchiveRepairCommit }),
        ...(options.afterArchiveRepairInstall === undefined
          ? {}
          : { afterInstall: options.afterArchiveRepairInstall }),
      });
      fileInfo = replacement.info;
      if (!samePath(replacement.canonicalFile, filePath)) {
        throw new Error('Repaired child archive target changed unexpectedly.');
      }
      content = Buffer.from(repaired);
    }

    const inspected = created ? undefined : inspectArchiveBuffer(content);
    if (inspected?.status === 'corrupt') throw new Error('Existing child archive is corrupt.');
    const recovery: SkillRunArchiveRecovery = created
      ? Object.freeze({ status: 'new' })
      : inspected!;
    return new SkillRunArchive({
      root: canonicalRoot,
      archiveDirectory: canonicalArchiveDirectory,
      filePath,
      canonicalFile,
      identity: archiveIdentity(fileInfo),
      skillRunId: options.skillRunId,
      platform,
      windowsAcl,
      limits,
      io: { ...DEFAULT_FILE_IO, ...options.io },
      beforeArchiveRepairCommit: options.beforeArchiveRepairCommit,
      afterArchiveRepairInstall: options.afterArchiveRepairInstall,
      syncArchiveDirectory,
      recovery,
      content,
      terminal: !created && recovery.status !== 'interrupted',
    });
  }

  static async inspect(filePath: string): Promise<SkillRunArchiveInspection> {
    return inspectArchiveBuffer(await readFile(filePath));
  }

  get state(): 'open' | 'terminal' | 'archive_io_uncertain' {
    if (this.#uncertain) return 'archive_io_uncertain';
    return this.#terminal ? 'terminal' : 'open';
  }

  get bytesWritten(): number {
    return this.#bytes;
  }

  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#uncertain) return { status: 'uncertain' };
      if (this.#terminal) return { status: 'committed', outcome: 'already_terminal' };
      const bytes = encodedSkillRunRecordBytes(record);
      if (
        TERMINAL_TYPES.has(record.type) ||
        bytes > this.#limits.maxNonterminalRecordBytes ||
        this.#bytes + this.#reservedOperationBytes + bytes + this.#limits.terminalReserveBytes >
          this.#limits.maxArchiveBytes
      ) {
        return this.#archiveLimit('nonterminal_admission');
      }
      return this.#commitRecord(record, 'appended');
    });
  }

  finish(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#uncertain) return { status: 'uncertain' };
      if (this.#terminal) return { status: 'committed', outcome: 'already_terminal' };
      if (!TERMINAL_TYPES.has(record.type) || record.type === 'archive_limit') {
        throw new Error('finish requires completed, failed, or stopped terminal record.');
      }
      this.#reservedOperationBytes = 0;
      const bytes = encodedSkillRunRecordBytes(record);
      if (bytes > this.#limits.terminalReserveBytes || this.#bytes + bytes > this.#limits.maxArchiveBytes) {
        return this.#archiveLimit('terminal_record_too_large');
      }
      const result = await this.#commitRecord(record, 'appended');
      if (result.status === 'committed' && result.outcome === 'appended') this.#terminal = true;
      return result;
    });
  }

  admitOperation(input: {
    readonly operationId: string;
    readonly abortController?: AbortController;
  }): Promise<SkillRunOperationAdmission> {
    return this.#serialize(async () => {
      if (this.#uncertain) return { ok: false, reason: 'archive_io_uncertain' };
      if (
        this.#terminal ||
        this.#bytes + this.#reservedOperationBytes + this.#limits.operationAllowanceBytes +
          this.#limits.terminalReserveBytes >
          this.#limits.maxArchiveBytes
      ) {
        if (!this.#terminal) {
          const terminal = await this.#archiveLimit('operation_admission');
          if (terminal.status === 'uncertain') return { ok: false, reason: 'archive_io_uncertain' };
        }
        return { ok: false, reason: 'archive_limit' };
      }

      let handle: FileHandle | undefined;
      try {
        handle = await this.#openValidated(constants.O_RDWR | NO_FOLLOW);
        const opened = await handle.stat();
        if (opened.size !== this.#bytes) throw new Error('Child archive size changed before operation admission.');
      } catch {
        if (handle !== undefined) await this.#io.close(handle).catch(() => undefined);
        this.#uncertain = true;
        return { ok: false, reason: 'archive_io_uncertain' };
      }

      this.#reservedOperationBytes += this.#limits.operationAllowanceBytes;
      return {
        ok: true,
        operation: new SkillRunArchiveOperation(
          this,
          input.operationId,
          this.#limits.operationAllowanceBytes,
          handle,
          input.abortController,
        ),
      };
    });
  }

  appendOperationRecord(operation: SkillRunArchiveOperation, record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#uncertain) return { status: 'uncertain' };
      if (this.#terminal) return { status: 'committed', outcome: 'already_terminal' };
      const bytes = encodedSkillRunRecordBytes(record);
      if (bytes > operation.remaining || bytes > this.#limits.maxNonterminalRecordBytes) {
        operation.abort();
        const marker = {
          type: 'operation.truncated',
          operationId: operation.operationId,
          omittedBytes: bytes,
        };
        const markerBytes = encodedSkillRunRecordBytes(marker);
        if (markerBytes <= operation.remaining) {
          const markerResult = await this.#commitRecord(marker, 'appended', operation);
          if (markerResult.status !== 'committed') return markerResult;
          this.#reservedOperationBytes -= markerBytes;
          operation.consume(markerBytes);
        }
        this.#reservedOperationBytes -= operation.remaining;
        const handle = operation.closeWithoutRelease();
        if (handle !== undefined) {
          try {
            await this.#io.close(handle);
          } catch {
            this.#uncertain = true;
            return { status: 'uncertain' };
          }
        }
        return this.#archiveLimit('operation_allowance');
      }
      const result = await this.#commitRecord(record, 'appended', operation);
      if (result.status === 'committed' && result.outcome === 'appended') {
        this.#reservedOperationBytes -= bytes;
        operation.consume(bytes);
      } else if (result.status === 'uncertain') {
        operation.abort();
        const handle = operation.closeWithoutRelease();
        if (handle !== undefined) await this.#io.close(handle).catch(() => undefined);
      }
      return result;
    });
  }

  releaseOperation(remaining: number, handle: FileHandle | undefined): Promise<void> {
    return this.#serialize(async () => {
      this.#reservedOperationBytes = Math.max(0, this.#reservedOperationBytes - remaining);
      if (handle === undefined) return;
      try {
        await this.#io.close(handle);
      } catch {
        this.#uncertain = true;
      }
    });
  }

  async #archiveLimit(_reason: string): Promise<SkillRunAppendResult> {
    if (this.#uncertain) return { status: 'uncertain' };
    if (this.#terminal) return { status: 'committed', outcome: 'already_terminal' };
    this.#reservedOperationBytes = 0;
    const record = { type: 'archive_limit' };
    const bytes = encodedSkillRunRecordBytes(record);
    if (bytes > this.#limits.terminalReserveBytes || this.#bytes + bytes > this.#limits.maxArchiveBytes) {
      this.#uncertain = true;
      return { status: 'uncertain' };
    }
    const result = await this.#commitRecord(record, 'archive_limit');
    if (result.status === 'committed' && result.outcome === 'archive_limit') this.#terminal = true;
    return result;
  }

  async #commitRecord(
    record: SkillRunArchiveRecord,
    outcome: SkillRunAppendOutcome,
    operation?: SkillRunArchiveOperation,
  ): Promise<SkillRunAppendResult> {
    const prepared = this.#prepareRecord(record);
    if (prepared === undefined) return { status: 'uncertain' };
    const status = await this.#writePrepared(prepared, operation);
    if (status === 'uncertain') {
      this.#uncertain = true;
      return { status: 'uncertain', recordId: prepared.recordId };
    }
    if (status === 'not_committed') {
      this.#pendingRecord = prepared;
      return { status: 'not_committed', recordId: prepared.recordId };
    }
    this.#knownContent = Buffer.concat([this.#knownContent, prepared.body]);
    this.#bytes += prepared.body.byteLength;
    this.#sequence++;
    this.#pendingRecord = undefined;
    return { status: 'committed', outcome, recordId: prepared.recordId };
  }

  #prepareRecord(record: SkillRunArchiveRecord): PreparedRecord | undefined {
    const sourceFingerprint = JSON.stringify(record);
    const pending = this.#pendingRecord;
    if (pending !== undefined) {
      if (pending.sourceFingerprint === sourceFingerprint) return pending;
      this.#uncertain = true;
      return undefined;
    }
    const suppliedRecordId = record['recordId'];
    if (
      suppliedRecordId !== undefined &&
      (typeof suppliedRecordId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(suppliedRecordId))
    ) {
      throw new Error('Child archive recordId is invalid.');
    }
    const recordId = typeof suppliedRecordId === 'string'
      ? suppliedRecordId
      : createHash('sha256')
          .update(`${this.#skillRunId}\0${this.#sequence + 1}\0${sourceFingerprint}`, 'utf8')
          .digest('hex');
    const normalized = suppliedRecordId === undefined ? { ...record, recordId } : record;
    return {
      sourceFingerprint,
      record: normalized,
      recordId,
      body: Buffer.from(`${JSON.stringify(normalized)}\n`, 'utf8'),
    };
  }

  async #writePrepared(
    prepared: PreparedRecord,
    operation?: SkillRunArchiveOperation,
  ): Promise<'committed' | 'not_committed' | 'uncertain'> {
    let handle = operation?.handle;
    const ownsHandle = operation === undefined;
    try {
      if (handle === undefined) {
        handle = await this.#openValidated(constants.O_RDWR | NO_FOLLOW);
        const opened = await handle.stat();
        if (opened.size !== this.#bytes) throw new Error('Child archive size changed before append.');
      } else {
        await this.#validateHeldOperationHandle(handle, this.#bytes);
      }
    } catch {
      if (ownsHandle && handle !== undefined) await this.#io.close(handle).catch(() => undefined);
      this.#uncertain = true;
      return 'uncertain';
    }

    try {
      await writeAll(this.#io, handle, prepared.body, this.#bytes);
      await this.#io.sync(handle);
      if (operation !== undefined) {
        await this.#validateHeldOperationHandle(handle, this.#bytes + prepared.body.byteLength);
      } else {
        await this.#io.close(handle);
      }
      return 'committed';
    } catch {
      if (ownsHandle) await this.#io.close(handle).catch(() => undefined);
      return this.#reconcilePrepared(prepared, operation);
    }
  }

  async #reconcilePrepared(
    prepared: PreparedRecord,
    operation?: SkillRunArchiveOperation,
  ): Promise<'committed' | 'not_committed' | 'uncertain'> {
    let handle = operation?.handle;
    const ownsHandle = operation === undefined;
    try {
      if (handle === undefined) handle = await this.#openValidated(constants.O_RDWR | NO_FOLLOW);
      else await this.#validateHeldOperationHandle(handle);
      const current = await readHandle(this.#io, handle, this.#limits.maxArchiveBytes);
      if (operation !== undefined) await this.#validateHeldOperationHandle(handle, current.byteLength);
      if (current.byteLength < this.#knownContent.byteLength) return 'uncertain';
      if (!current.subarray(0, this.#knownContent.byteLength).equals(this.#knownContent)) return 'uncertain';
      const suffix = current.subarray(this.#knownContent.byteLength);
      if (suffix.equals(prepared.body)) {
        await this.#io.sync(handle);
        if (operation !== undefined) await this.#validateHeldOperationHandle(handle, current.byteLength);
        else {
          await this.#io.close(handle);
          handle = undefined;
        }
        return 'committed';
      }
      if (suffix.byteLength === 0) {
        await this.#io.sync(handle);
        if (operation !== undefined) await this.#validateHeldOperationHandle(handle, current.byteLength);
        else {
          await this.#io.close(handle);
          handle = undefined;
        }
        return 'not_committed';
      }
      if (suffix.byteLength < prepared.body.byteLength && prepared.body.subarray(0, suffix.byteLength).equals(suffix)) {
        const opened = await handle.stat();
        assertRegularArchiveFile(opened);
        if (!sameArchiveIdentity(this.#identity, opened) || opened.size !== current.byteLength) return 'uncertain';
        await this.#io.close(handle);
        handle = undefined;
        const replacement = await replaceTornArchiveFile({
          root: this.#root,
          archiveDirectory: this.#archiveDirectory,
          filePath: this.filePath,
          expected: opened,
          expectedContent: current,
          repairedContent: this.#knownContent,
          platform: this.#platform,
          windowsAcl: this.#windowsAcl,
          syncDirectory: this.#syncArchiveDirectory,
          ...(this.#beforeArchiveRepairCommit === undefined
            ? {}
            : { beforeCommit: this.#beforeArchiveRepairCommit }),
          ...(this.#afterArchiveRepairInstall === undefined
            ? {}
            : { afterInstall: this.#afterArchiveRepairInstall }),
        });
        this.#identity = archiveIdentity(replacement.info);
        this.#canonicalFile = replacement.canonicalFile;
        if (operation !== undefined) {
          const nextHandle = await this.#openValidated(constants.O_RDWR | NO_FOLLOW);
          operation.replaceHandleAfterRepair(nextHandle);
        }
        return 'not_committed';
      }
      return 'uncertain';
    } catch {
      return 'uncertain';
    } finally {
      if (ownsHandle && handle !== undefined) await this.#io.close(handle).catch(() => undefined);
    }
  }

  async #validateHeldOperationHandle(handle: FileHandle, expectedSize?: number): Promise<void> {
    await this.#validateArchivePath(false);
    const opened = await handle.stat();
    assertRegularArchiveFile(opened);
    if (!sameArchiveIdentity(this.#identity, opened)) {
      throw new Error('Child archive operation handle identity changed.');
    }
    if (expectedSize !== undefined && opened.size !== expectedSize) {
      throw new Error('Child archive size changed during an operation.');
    }
  }

  async #openValidated(flags: number, verifyAcl = true): Promise<FileHandle> {
    await this.#validateArchivePath(verifyAcl);
    const handle = await this.#io.open(this.filePath, flags);
    try {
      const opened = await handle.stat();
      assertRegularArchiveFile(opened);
      if (!sameArchiveIdentity(this.#identity, opened)) {
        throw new Error('Child archive identity changed while opening it.');
      }
      return handle;
    } catch (error) {
      await this.#io.close(handle).catch(() => undefined);
      throw error;
    }
  }

  async #validateArchivePath(verifyAcl = true): Promise<void> {
    const info = await lstat(this.filePath);
    assertRegularArchiveFile(info);
    if (!sameArchiveIdentity(this.#identity, info)) throw new Error('Child archive identity changed.');
    const canonical = await realpath(this.filePath);
    assertPathWithin(this.#archiveDirectory, canonical);
    if (!samePath(canonical, this.#canonicalFile)) throw new Error('Child archive target changed.');
    if (this.#platform === 'win32') {
      if (verifyAcl) await this.#windowsAcl!.verifyChild(this.#root, this.filePath);
    }
    else await verifyPosix(this.filePath, 'file', 0o600);
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(operation);
    this.#pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function encodedSkillRunRecordBytes(record: SkillRunArchiveRecord): number {
  const normalized = typeof record['recordId'] === 'string'
    ? record
    : { ...record, recordId: '0'.repeat(GENERATED_RECORD_ID_BYTES) };
  return Buffer.byteLength(`${JSON.stringify(normalized)}\n`, 'utf8');
}

function resolveLimits(input: Partial<SkillRunArchiveLimits> | undefined): SkillRunArchiveLimits {
  const limits = {
    maxArchiveBytes: input?.maxArchiveBytes ?? SKILL_LIMITS.maxChildArchiveBytes,
    terminalReserveBytes: input?.terminalReserveBytes ?? SKILL_LIMITS.childTerminalReserveBytes,
    maxNonterminalRecordBytes: input?.maxNonterminalRecordBytes ?? SKILL_LIMITS.maxChildNonterminalRecordBytes,
    operationAllowanceBytes: input?.operationAllowanceBytes ?? SKILL_LIMITS.childOperationAllowanceBytes,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer.`);
  }
  if (limits.terminalReserveBytes >= limits.maxArchiveBytes) {
    throw new RangeError('terminal reserve must be smaller than archive limit.');
  }
  if (limits.operationAllowanceBytes + limits.terminalReserveBytes > limits.maxArchiveBytes) {
    throw new RangeError('operation allowance and terminal reserve exceed archive limit.');
  }
  return Object.freeze(limits);
}

async function writeAll(io: SkillRunArchiveFileIo, handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const result = await io.write(handle, buffer, offset, buffer.byteLength - offset, position + offset);
    if (result.bytesWritten <= 0) throw new Error('Child archive write made no progress.');
    offset += result.bytesWritten;
  }
}

async function readHandle(io: SkillRunArchiveFileIo, handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const before = await handle.stat();
  assertRegularArchiveFile(before);
  if (before.size > maxBytes) throw new Error('Child archive exceeds the configured byte limit.');
  const buffer = Buffer.alloc(before.size);
  let offset = 0;
  while (offset < buffer.byteLength) {
    const result = await io.read(handle, buffer, offset, buffer.byteLength - offset, offset);
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
  const after = await handle.stat();
  if (!sameArchiveIdentity(archiveIdentity(before), after) || after.size !== before.size || offset !== buffer.byteLength) {
    throw new Error('Child archive changed while it was read.');
  }
  return buffer;
}

async function verifyPosix(path: string, kind: 'directory' | 'file', mode: number): Promise<void> {
  const info = await stat(path);
  if ((kind === 'directory' && !info.isDirectory()) || (kind === 'file' && !info.isFile())) {
    throw new Error('Private archive path has an unexpected type.');
  }
  if (process.platform !== 'win32' && (info.mode & 0o777) !== mode) {
    throw new Error('Private archive path has an unsafe mode.');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('Private archive path has an unexpected owner.');
  }
  const linkInfo = await lstat(path);
  if (linkInfo.isSymbolicLink()) throw new Error('Private archive path must not be a link.');
}

function assertRegularArchiveFile(info: Stats): void {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error('Private archive file must be a regular single-link file.');
  }
}

function archiveIdentity(info: Stats): ArchiveIdentity {
  return { dev: info.dev, ino: info.ino, nlink: info.nlink, birthtimeMs: info.birthtimeMs };
}

function sameArchiveIdentity(expected: ArchiveIdentity, actual: Stats): boolean {
  return (
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.nlink === actual.nlink &&
    expected.birthtimeMs === actual.birthtimeMs
  );
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const normalized = resolve(value);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  return normalize(left) === normalize(right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectArchiveBuffer(content: Buffer): SkillRunArchiveInspection {
  if (content.byteLength > 0 && content[content.byteLength - 1] !== 0x0a) return { status: 'corrupt' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return { status: 'corrupt' };
  }

  let started: SkillRunArchiveRecord | undefined;
  let terminal: SkillRunArchiveRecord | undefined;
  let recordIndex = 0;
  const recordIds = new Set<string>();
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (terminal !== undefined) return { status: 'corrupt' };
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return { status: 'corrupt' };
      if (parsed['recordId'] !== undefined) {
        if (typeof parsed['recordId'] !== 'string' || recordIds.has(parsed['recordId'])) return { status: 'corrupt' };
        recordIds.add(parsed['recordId']);
      }
      const record = parsed as SkillRunArchiveRecord;
      if (record.type === 'started') {
        if (recordIndex !== 0 || started !== undefined) return { status: 'corrupt' };
        started = record;
      }
      if (TERMINAL_TYPES.has(record.type)) terminal = record;
      recordIndex++;
    } catch {
      return { status: 'corrupt' };
    }
  }

  if (terminal === undefined) return started === undefined ? { status: 'interrupted' } : { status: 'interrupted', started };
  if (terminal.type !== 'archive_limit' && started === undefined) return { status: 'corrupt' };
  return {
    status: terminal.type as 'completed' | 'failed' | 'stopped' | 'archive_limit',
    ...(started === undefined ? {} : { started }),
    terminal,
  };
}

function countRecords(content: Buffer): number {
  let count = 0;
  for (const byte of content) if (byte === 0x0a) count++;
  return count;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function replaceTornArchiveFile(input: {
  readonly root: string;
  readonly archiveDirectory: string;
  readonly filePath: string;
  readonly expected: Stats;
  readonly expectedContent: Buffer;
  readonly repairedContent: Buffer;
  readonly platform: 'win32' | 'posix';
  readonly windowsAcl: WindowsAclPort | undefined;
  readonly syncDirectory: (directory: string) => Promise<void>;
  readonly beforeCommit?: () => void | Promise<void>;
  readonly afterInstall?: (input: { readonly displacedPath: string }) => void | Promise<void>;
}): Promise<{ readonly info: Stats; readonly canonicalFile: string }> {
  const suffix = randomUUID();
  const stem = basename(input.filePath);
  const tempPath = join(input.archiveDirectory, `.${stem}.${suffix}.repair`);
  const displacedPath = join(input.archiveDirectory, `.${stem}.${suffix}.torn`);
  const markerPath = repairMarkerPath(input.filePath);
  let tempHandle: FileHandle | undefined;
  let installed: Stats | undefined;
  let markerCreated = false;
  let installationCommitted = false;
  try {
    const markerHandle = await open(markerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
    try {
      await markerHandle.writeFile('archive repair requires reconciliation\n', 'utf8');
      await markerHandle.sync();
    } finally {
      await markerHandle.close();
    }
    markerCreated = true;
    if (input.platform === 'win32') await input.windowsAcl!.verifyChild(input.root, markerPath);
    else {
      await chmod(markerPath, 0o600);
      await verifyPosix(markerPath, 'file', 0o600);
    }
    await input.syncDirectory(input.archiveDirectory);

    tempHandle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
    await tempHandle.writeFile(input.repairedContent);
    await tempHandle.sync();
    await tempHandle.close();
    tempHandle = undefined;
    if (input.platform === 'win32') await input.windowsAcl!.verifyChild(input.root, tempPath);
    else {
      await chmod(tempPath, 0o600);
      await verifyPosix(tempPath, 'file', 0o600);
    }

    await input.beforeCommit?.();
    await rename(input.filePath, displacedPath);
    const displaced = await lstat(displacedPath);
    assertRegularArchiveFile(displaced);
    if (
      !sameArchiveIdentity(archiveIdentity(input.expected), displaced) ||
      displaced.size !== input.expectedContent.byteLength
    ) {
      throw new Error('Existing child archive changed before torn-tail repair commit.');
    }
    const displacedContent = await readExistingArchive(displacedPath, displaced, input.expectedContent.byteLength);
    if (!displacedContent.equals(input.expectedContent)) {
      throw new Error('Existing child archive changed before torn-tail repair commit.');
    }

    // Linking is exclusive: a concurrently recreated target makes repair fail closed instead of overwriting it.
    await link(tempPath, input.filePath);
    await rm(tempPath, { force: true });
    installed = await lstat(input.filePath);
    assertRegularArchiveFile(installed);
    const repairedContent = await readExistingArchive(input.filePath, installed, input.repairedContent.byteLength);
    if (!repairedContent.equals(input.repairedContent)) {
      throw new Error('Repaired child archive content changed during installation.');
    }
    const canonicalFile = await realpath(input.filePath);
    assertPathWithin(input.archiveDirectory, canonicalFile);
    if (input.platform === 'win32') await input.windowsAcl!.verifyChild(input.root, input.filePath);
    else await verifyPosix(input.filePath, 'file', 0o600);

    await input.afterInstall?.({ displacedPath });
    const preserved = await lstat(displacedPath);
    assertRegularArchiveFile(preserved);
    const preservedContent = await readExistingArchive(displacedPath, preserved, input.expectedContent.byteLength);
    if (
      !sameArchiveIdentity(archiveIdentity(input.expected), preserved) ||
      preserved.size !== input.expectedContent.byteLength ||
      !preservedContent.equals(input.expectedContent)
    ) {
      throw new Error('Existing child archive changed during torn-tail repair commit.');
    }
    await input.syncDirectory(input.archiveDirectory);
    installationCommitted = true;
    await rm(markerPath);
    await input.syncDirectory(input.archiveDirectory);
    markerCreated = false;
    return { info: installed, canonicalFile };
  } catch (error) {
    if (installed !== undefined && !installationCommitted) {
      try {
        const current = await lstat(input.filePath);
        if (sameArchiveIdentity(archiveIdentity(installed), current)) {
          await rename(input.filePath, join(input.archiveDirectory, `.${stem}.${randomUUID()}.repair-failed`));
        }
      } catch {
        // The original bytes remain at displacedPath; leave every ambiguous target untouched.
      }
    }
    if (markerCreated) await ensureArchiveRepairMarker(markerPath).catch(() => undefined);
    await input.syncDirectory(input.archiveDirectory).catch(() => undefined);
    throw error;
  } finally {
    await tempHandle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (!markerCreated) await rm(markerPath, { force: true }).catch(() => undefined);
  }
}

function repairMarkerPath(filePath: string): string {
  return `${filePath}.repair-uncertain`;
}

async function assertNoRepairMarker(filePath: string): Promise<void> {
  try {
    await lstat(repairMarkerPath(filePath));
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Child archive has an unresolved torn-tail repair.');
}

async function ensureArchiveRepairMarker(markerPath: string): Promise<void> {
  try {
    await lstat(markerPath);
    return;
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
  }
  const handle = await open(markerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
  try {
    await handle.writeFile('archive repair requires reconciliation\n', 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectoryEntry(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readExistingArchive(filePath: string, expected: Stats, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await handle.stat();
    assertRegularArchiveFile(opened);
    if (!sameFullIdentity(expected, opened)) throw new Error('Existing child archive changed while it was opened.');
    if (opened.size > maxBytes) throw new Error('Existing child archive exceeds the configured byte limit.');
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const read = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    if (!sameFullIdentity(opened, after) || offset !== buffer.byteLength) {
      throw new Error('Existing child archive changed while it was read.');
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

async function assertStableRecoveryPath(input: {
  readonly root: string;
  readonly archiveDirectory: string;
  readonly filePath: string;
  readonly canonicalFile: string;
  readonly expected: Stats;
  readonly platform: 'win32' | 'posix';
  readonly windowsAcl: WindowsAclPort | undefined;
}): Promise<void> {
  const current = await lstat(input.filePath);
  assertRegularArchiveFile(current);
  if (!sameFullIdentity(input.expected, current)) {
    throw new Error('Existing child archive changed before torn-tail repair.');
  }
  const canonical = await realpath(input.filePath);
  assertPathWithin(input.archiveDirectory, canonical);
  if (!samePath(canonical, input.canonicalFile)) {
    throw new Error('Existing child archive target changed before torn-tail repair.');
  }
  if (input.platform === 'win32') await input.windowsAcl!.verifyChild(input.root, input.filePath);
  else await verifyPosix(input.filePath, 'file', 0o600);
}

function sameFullIdentity(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.nlink === right.nlink
  );
}
