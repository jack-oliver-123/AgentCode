import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Buffer } from 'node:buffer';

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

export interface SkillRunArchiveOpenOptions {
  readonly workspaceRoot: string;
  readonly skillRunId: string;
  readonly platform?: 'win32' | 'posix';
  readonly windowsAcl?: WindowsAclPort;
  readonly limits?: Partial<SkillRunArchiveLimits>;
  readonly resume?: boolean;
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

export type SkillRunAppendResult = { readonly status: 'appended' | 'archive_limit' | 'already_terminal' };

export type SkillRunOperationAdmission =
  | { readonly ok: true; readonly operation: SkillRunArchiveOperation }
  | { readonly ok: false; readonly reason: 'archive_limit' };

const TERMINAL_TYPES = new Set(['completed', 'failed', 'stopped', 'archive_limit']);
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export class SkillRunArchiveOperation {
  #remaining: number;
  #closed = false;

  constructor(
    private readonly archive: SkillRunArchive,
    readonly operationId: string,
    allowance: number,
    private readonly abortController?: AbortController,
  ) {
    this.#remaining = allowance;
  }

  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.archive.appendOperationRecord(this, record);
  }

  finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.archive.releaseOperation(this.#remaining);
    this.#remaining = 0;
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

  closeWithoutRelease(): void {
    this.#closed = true;
    this.#remaining = 0;
  }
}

export class SkillRunArchive {
  readonly filePath: string;
  readonly recovery: SkillRunArchiveRecovery;
  readonly #root: string;
  readonly #platform: 'win32' | 'posix';
  readonly #windowsAcl: WindowsAclPort | undefined;
  readonly #limits: SkillRunArchiveLimits;
  #bytes: number;
  #reservedOperationBytes = 0;
  #terminal: boolean;
  #pending: Promise<void> = Promise.resolve();

  private constructor(
    root: string,
    filePath: string,
    platform: 'win32' | 'posix',
    windowsAcl: WindowsAclPort | undefined,
    limits: SkillRunArchiveLimits,
    recovery: SkillRunArchiveRecovery,
    bytes: number,
    terminal: boolean,
  ) {
    this.#root = root;
    this.filePath = filePath;
    this.#platform = platform;
    this.#windowsAcl = windowsAcl;
    this.#limits = limits;
    this.recovery = recovery;
    this.#bytes = bytes;
    this.#terminal = terminal;
  }

  static async open(options: SkillRunArchiveOpenOptions): Promise<SkillRunArchive> {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(options.skillRunId)) throw new Error('Invalid skillRunId.');
    const limits = resolveLimits(options.limits);
    const root = resolve(options.workspaceRoot);
    const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      throw new Error('Private archive root must be an existing directory without links.');
    }
    const canonicalRoot = await realpath(root);
    const archiveDir = await ensurePrivateDirectory(canonicalRoot, join(canonicalRoot, 'archive'), 0o700);
    let windowsAcl = options.windowsAcl;
    if (platform === 'win32') {
      windowsAcl ??= createWindowsAclPort();
      await windowsAcl.secureRoot(canonicalRoot);
      await windowsAcl.verifyChild(canonicalRoot, archiveDir);
    } else {
      await chmod(canonicalRoot, 0o700);
      await verifyPosix(canonicalRoot, 'directory', 0o700);
      await verifyPosix(archiveDir, 'directory', 0o700);
    }
    const filePath = join(archiveDir, `${options.skillRunId}.jsonl`);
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

    if (created && platform !== 'win32') {
      await chmod(filePath, 0o600);
    }
    const fileInfo = await lstat(filePath);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.nlink !== 1) {
      throw new Error('Private archive file must be a regular single-link file.');
    }
    const canonicalFile = await realpath(filePath);
    assertPathWithin(archiveDir, canonicalFile);
    if (platform === 'win32') await windowsAcl!.verifyChild(canonicalRoot, filePath);
    else await verifyPosix(filePath, 'file', 0o600);

    if (created) {
      return new SkillRunArchive(
        canonicalRoot,
        filePath,
        platform,
        windowsAcl,
        limits,
        Object.freeze({ status: 'new' }),
        0,
        false,
      );
    }

    const content = await readExistingArchive(filePath, fileInfo, limits.maxArchiveBytes);
    const inspected = inspectArchiveBuffer(content);
    if (inspected.status === 'corrupt') throw new Error('Existing child archive is corrupt.');
    return new SkillRunArchive(
      canonicalRoot,
      filePath,
      platform,
      windowsAcl,
      limits,
      inspected,
      content.byteLength,
      inspected.status !== 'interrupted',
    );
  }

  static async inspect(filePath: string): Promise<SkillRunArchiveInspection> {
    return inspectArchiveBuffer(await readFile(filePath));
  }

  get state(): 'open' | 'terminal' {
    return this.#terminal ? 'terminal' : 'open';
  }

  get bytesWritten(): number {
    return this.#bytes;
  }

  append(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#terminal) return { status: 'already_terminal' };
      const bytes = encodedSkillRunRecordBytes(record);
      if (
        TERMINAL_TYPES.has(record.type) ||
        bytes > this.#limits.maxNonterminalRecordBytes ||
        this.#bytes + this.#reservedOperationBytes + bytes + this.#limits.terminalReserveBytes >
          this.#limits.maxArchiveBytes
      ) {
        return this.#archiveLimit('nonterminal_admission');
      }
      await this.#write(record);
      return { status: 'appended' };
    });
  }

  finish(record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#terminal) return { status: 'already_terminal' };
      if (!TERMINAL_TYPES.has(record.type) || record.type === 'archive_limit') {
        throw new Error('finish requires completed, failed, or stopped terminal record.');
      }
      this.#reservedOperationBytes = 0;
      const bytes = encodedSkillRunRecordBytes(record);
      if (bytes > this.#limits.terminalReserveBytes || this.#bytes + bytes > this.#limits.maxArchiveBytes) {
        return this.#archiveLimit('terminal_record_too_large');
      }
      await this.#write(record);
      this.#terminal = true;
      return { status: 'appended' };
    });
  }

  admitOperation(input: {
    readonly operationId: string;
    readonly abortController?: AbortController;
  }): Promise<SkillRunOperationAdmission> {
    return this.#serialize(async () => {
      if (
        this.#terminal ||
        this.#bytes + this.#reservedOperationBytes + this.#limits.operationAllowanceBytes +
          this.#limits.terminalReserveBytes >
          this.#limits.maxArchiveBytes
      ) {
        if (!this.#terminal) await this.#archiveLimit('operation_admission');
        return { ok: false, reason: 'archive_limit' };
      }
      this.#reservedOperationBytes += this.#limits.operationAllowanceBytes;
      return {
        ok: true,
        operation: new SkillRunArchiveOperation(
          this,
          input.operationId,
          this.#limits.operationAllowanceBytes,
          input.abortController,
        ),
      };
    });
  }

  appendOperationRecord(operation: SkillRunArchiveOperation, record: SkillRunArchiveRecord): Promise<SkillRunAppendResult> {
    return this.#serialize(async () => {
      if (this.#terminal) return { status: 'already_terminal' };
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
          await this.#write(marker);
          this.#reservedOperationBytes -= markerBytes;
          operation.consume(markerBytes);
        }
        this.#reservedOperationBytes -= operation.remaining;
        operation.closeWithoutRelease();
        return this.#archiveLimit('operation_allowance');
      }
      await this.#write(record);
      this.#reservedOperationBytes -= bytes;
      operation.consume(bytes);
      return { status: 'appended' };
    });
  }

  releaseOperation(remaining: number): void {
    this.#reservedOperationBytes = Math.max(0, this.#reservedOperationBytes - remaining);
  }

  async #archiveLimit(reason: string): Promise<SkillRunAppendResult> {
    if (this.#terminal) return { status: 'already_terminal' };
    this.#reservedOperationBytes = 0;
    const record = { type: 'archive_limit', reason };
    const bytes = encodedSkillRunRecordBytes(record);
    if (bytes > this.#limits.terminalReserveBytes || this.#bytes + bytes > this.#limits.maxArchiveBytes) {
      throw new Error('Child archive terminal reserve is insufficient.');
    }
    await this.#write(record);
    this.#terminal = true;
    return { status: 'archive_limit' };
  }

  async #write(record: SkillRunArchiveRecord): Promise<void> {
    const body = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    const handle = await open(this.filePath, constants.O_WRONLY | constants.O_APPEND);
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    this.#bytes += body.byteLength;
    if (this.#platform === 'win32') await this.#windowsAcl!.verifyChild(this.#root, this.filePath);
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(operation);
    this.#pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function encodedSkillRunRecordBytes(record: SkillRunArchiveRecord): number {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8');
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
  if (limits.terminalReserveBytes >= limits.maxArchiveBytes) throw new RangeError('terminal reserve must be smaller than archive limit.');
  if (limits.operationAllowanceBytes + limits.terminalReserveBytes > limits.maxArchiveBytes) {
    throw new RangeError('operation allowance and terminal reserve exceed archive limit.');
  }
  return Object.freeze(limits);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inspectArchiveBuffer(content: Buffer): SkillRunArchiveInspection {
  if (content.byteLength > 0 && content[content.byteLength - 1] !== 0x0a) {
    return { status: 'corrupt' };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return { status: 'corrupt' };
  }

  let started: SkillRunArchiveRecord | undefined;
  let terminal: SkillRunArchiveRecord | undefined;
  let recordIndex = 0;
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (terminal !== undefined) return { status: 'corrupt' };
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed) || typeof parsed.type !== 'string') return { status: 'corrupt' };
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

  if (terminal === undefined) {
    return started === undefined
      ? { status: 'interrupted' }
      : { status: 'interrupted', started };
  }
  if (terminal.type !== 'archive_limit' && started === undefined) return { status: 'corrupt' };
  return {
    status: terminal.type as 'completed' | 'failed' | 'stopped' | 'archive_limit',
    ...(started === undefined ? {} : { started }),
    terminal,
  };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function readExistingArchive(filePath: string, expected: Stats, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1) {
      throw new Error('Existing child archive is not a regular single-link file.');
    }
    if (!sameArchiveIdentity(expected, opened)) {
      throw new Error('Existing child archive changed while it was opened.');
    }
    if (opened.size > maxBytes) {
      throw new Error('Existing child archive exceeds the configured byte limit.');
    }
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const read = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    if (!sameArchiveIdentity(opened, after) || offset !== buffer.byteLength) {
      throw new Error('Existing child archive changed while it was read.');
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

function sameArchiveIdentity(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.nlink === right.nlink
  );
}
