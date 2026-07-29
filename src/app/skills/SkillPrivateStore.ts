import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { posix } from 'node:path';

import { createId } from '../../shared/ids.js';
import { ensurePrivateDirectory } from '../../shared/safeFs.js';
import { createWindowsAclPort, type WindowsAclPort } from '../../shared/windowsAcl.js';
import type { SkillPackageReaderPort, SkillResourceError } from './SkillPackageReader.js';
import type { SkillPackageSnapshot } from './types.js';

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export interface SkillPrivateStoreOpenOptions {
  readonly safeRoot: string;
  readonly root: string;
  readonly reader: SkillPackageReaderPort;
  readonly platform?: 'win32' | 'posix';
  readonly windowsAcl?: WindowsAclPort;
  readonly createId?: () => string;
}

export interface SkillMaterialization {
  readonly kind: 'materialized';
  readonly materializationId: string;
  readonly path: string;
  readonly size: number;
  readonly copiedSha256: string;
  readonly packageHash: string;
  readonly mutableBySessionOwner: true;
}

export class SkillMaterializationReadError extends Error {
  readonly resourceError: SkillResourceError;

  constructor(error: SkillResourceError) {
    super(error.message);
    this.name = 'SkillMaterializationReadError';
    this.resourceError = Object.freeze({ ...error });
  }
}

export class SkillPrivateStore {
  readonly #root: string;
  readonly #reader: SkillPackageReaderPort;
  readonly #platform: 'win32' | 'posix';
  readonly #windowsAcl: WindowsAclPort | undefined;
  readonly #createId: () => string;

  private constructor(
    root: string,
    reader: SkillPackageReaderPort,
    platform: 'win32' | 'posix',
    windowsAcl: WindowsAclPort | undefined,
    createId: () => string,
  ) {
    this.#root = root;
    this.#reader = reader;
    this.#platform = platform;
    this.#windowsAcl = windowsAcl;
    this.#createId = createId;
  }

  static async open(options: SkillPrivateStoreOpenOptions): Promise<SkillPrivateStore> {
    const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
    let canonicalRoot: string;
    try {
      canonicalRoot = await ensurePrivateDirectory(options.safeRoot, options.root, 0o700);
    } catch {
      throw new Error('Unable to establish a private workspace directory.');
    }
    let windowsAcl = options.windowsAcl;
    try {
      if (platform === 'win32') {
        windowsAcl ??= createWindowsAclPort();
        await windowsAcl.secureRoot(canonicalRoot);
      } else {
        await chmod(canonicalRoot, 0o700);
        await verifyPosixPath(canonicalRoot, 'directory', 0o700);
      }
    } catch {
      throw new Error('Unable to establish a private workspace ACL.');
    }
    return new SkillPrivateStore(
      canonicalRoot,
      options.reader,
      platform,
      windowsAcl,
      options.createId ?? (() => createId('materialization')),
    );
  }

  async materialize(
    snapshot: SkillPackageSnapshot,
    resourcePath: string,
    assertCanExecute?: () => void,
  ): Promise<SkillMaterialization> {
    assertCanExecute?.();
    const resource = await this.#reader.readResource(snapshot, resourcePath);
    if (!resource.ok) throw new SkillMaterializationReadError(resource.error);

    const materializationId = this.#createId();
    if (!/^[A-Za-z0-9_-]{1,160}$/u.test(materializationId)) {
      throw new Error('Materialization ID is invalid.');
    }
    let baseDirectory: string;
    assertCanExecute?.();
    try {
      baseDirectory = await ensurePrivateDirectory(this.#root, join(this.#root, 'materialized'), 0o700);
      if (this.#platform === 'win32') {
        await this.#windowsAcl!.verifyChild(this.#root, baseDirectory);
      } else {
        await verifyPosixPath(baseDirectory, 'directory', 0o700);
      }
    } catch {
      throw new Error('Unable to verify a private child ACL.');
    }
    const materializationDirectory = join(baseDirectory, materializationId);
    assertCanExecute?.();
    await mkdir(materializationDirectory, { recursive: false, mode: 0o700 });
    const fileName = posix.basename(resourcePath.normalize('NFC'));
    const outputPath = join(materializationDirectory, fileName);
    const handle = await open(
      outputPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
      0o600,
    );
    try {
      assertCanExecute?.();
      await handle.writeFile(resource.buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }

    try {
      if (this.#platform === 'win32') {
        await this.#windowsAcl!.verifyChild(this.#root, materializationDirectory);
        await this.#windowsAcl!.verifyChild(this.#root, outputPath);
      } else {
        await chmod(materializationDirectory, 0o700);
        await chmod(outputPath, 0o600);
        await verifyPosixPath(materializationDirectory, 'directory', 0o700);
        await verifyPosixPath(outputPath, 'file', 0o600);
      }
    } catch {
      throw new Error('Unable to verify a private child ACL.');
    }

    const copiedSha256 = await hashHeldFile(outputPath, resource.size);
    if (copiedSha256 !== resource.resourceHash) {
      throw new Error('Materialized skill resource failed its copy hash verification.');
    }
    return Object.freeze({
      kind: 'materialized',
      materializationId,
      path: outputPath,
      size: resource.size,
      copiedSha256,
      packageHash: resource.packageHash,
      mutableBySessionOwner: true,
    });
  }
}

async function verifyPosixPath(path: string, kind: 'directory' | 'file', expectedMode: number): Promise<void> {
  const value = await stat(path);
  if ((kind === 'directory' && !value.isDirectory()) || (kind === 'file' && !value.isFile())) {
    throw new Error('Private path has an unexpected type.');
  }
  if ((value.mode & 0o777) !== expectedMode) throw new Error('Private path has an unsafe mode.');
  if (typeof process.getuid === 'function' && value.uid !== process.getuid()) {
    throw new Error('Private path has an unexpected owner.');
  }
}

async function hashHeldFile(path: string, expectedSize: number): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== expectedSize) {
      throw new Error('Materialized file changed before verification.');
    }
    const buffer = Buffer.alloc(expectedSize);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    if (offset !== expectedSize || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error('Materialized file changed during verification.');
    }
    return createHash('sha256').update(buffer).digest('hex');
  } finally {
    await handle.close();
  }
}
