import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { assertPathWithin } from '../../shared/safeFs.js';
import { readBoundedDirectory } from './boundedDirectory.js';
import { SKILL_LIMITS } from './limits.js';
import { parseSkill } from './parseSkill.js';
import type {
  SkillDefinition,
  SkillDiagnostic,
  SkillPackageSnapshot,
  SkillResourceEntry,
  SkillResourceFileEntry,
  SkillScope,
  SkillSource,
} from './types.js';

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface ReadSkillPackageInput {
  readonly root: string;
  readonly relativePackagePath: string;
  readonly scope: SkillScope;
  readonly expectedPreflight?: SkillPackagePreflight;
}

export interface SkillPackagePreflight {
  readonly declaredBytes: number;
  readonly entryCount: number;
  readonly fingerprint: string;
}

export type SkillPackagePreflightResult =
  | { readonly ok: true; readonly preflight: SkillPackagePreflight }
  | { readonly ok: false; readonly diagnostics: readonly SkillDiagnostic[] };

export type SkillPackageReadResult =
  | { readonly ok: true; readonly snapshot: SkillPackageSnapshot; readonly diagnostics: readonly SkillDiagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly SkillDiagnostic[] };

export interface SkillResourceError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export type SkillResourceReadResult =
  | {
      readonly ok: true;
      readonly buffer: Buffer;
      readonly size: number;
      readonly resourceHash: string;
      readonly packageHash: string;
    }
  | { readonly ok: false; readonly error: SkillResourceError };

interface DirectoryProof {
  readonly lexicalPath: string;
  readonly canonicalPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
}

interface PackageLocation {
  readonly root: DirectoryProof;
  readonly packageDirectory: DirectoryProof;
}

const PACKAGE_LOCATION = Symbol('agentcode.skillPackageLocation');

type LocatedSkillDefinition = SkillDefinition & {
  readonly [PACKAGE_LOCATION]: PackageLocation;
};

interface ScannedEntry {
  readonly path: string;
  readonly absolutePath: string;
  readonly stats: Stats;
  readonly type: 'directory' | 'file';
}

export interface SkillPackageReaderPort {
  inspectPackage(input: ReadSkillPackageInput): Promise<SkillPackagePreflightResult>;
  readPackage(input: ReadSkillPackageInput): Promise<SkillPackageReadResult>;
  readResource(snapshot: SkillPackageSnapshot, requestedPath: string): Promise<SkillResourceReadResult>;
}

export interface SkillPackageReaderOptions {
  readonly afterRootLstat?: () => void | Promise<void>;
  readonly afterPackageRealpath?: () => void | Promise<void>;
  readonly afterPackageScan?: () => void | Promise<void>;
  readonly afterFilesRead?: () => void | Promise<void>;
}

class PackageReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PackageReadError';
  }
}

export class SkillPackageReader implements SkillPackageReaderPort {
  constructor(private readonly options: SkillPackageReaderOptions = {}) {}

  async inspectPackage(input: ReadSkillPackageInput): Promise<SkillPackagePreflightResult> {
    try {
      const prepared = await preparePackage(input, this.options);
      return { ok: true, preflight: prepared.preflight };
    } catch (error) {
      return { ok: false, diagnostics: [packageDiagnostic(error)] };
    }
  }

  async readPackage(input: ReadSkillPackageInput): Promise<SkillPackageReadResult> {
    try {
      const prepared = await preparePackage(input, this.options);
      const {
        canonicalPackage,
        canonicalRoot,
        entries,
        lexicalPackage,
        lexicalRoot,
        normalizedPackage,
        packageStats,
        preflight,
        rootStats,
      } = prepared;
      if (
        input.expectedPreflight !== undefined &&
        (input.expectedPreflight.fingerprint !== preflight.fingerprint ||
          input.expectedPreflight.declaredBytes !== preflight.declaredBytes ||
          input.expectedPreflight.entryCount !== preflight.entryCount)
      ) {
        throw new PackageReadError(
          'candidate_changed_during_scan',
          'Skill package changed after metadata preflight.',
        );
      }

      const fileContents = new Map<string, Buffer>();
      for (const entry of entries) {
        if (entry.type !== 'file') continue;
        await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
        await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
        const fileLimit = entry.path === 'SKILL.md' ? SKILL_LIMITS.maxSkillFileBytes : SKILL_LIMITS.maxResourceBytes;
        fileContents.set(entry.path, await readHeldFile(canonicalPackage, entry.absolutePath, entry.stats, fileLimit));
        await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
        await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
      }
      await this.options.afterFilesRead?.();
      await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
      await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
      const postReadPreflight = createPreflight(await scanPackage(canonicalPackage));
      await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
      await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
      if (!samePreflight(preflight, postReadPreflight)) {
        throw new PackageReadError(
          'candidate_changed_during_scan',
          'Skill package changed while it was being read.',
        );
      }

      const skillBytes = fileContents.get('SKILL.md')!;
      let skillText: string;
      try {
        skillText = TEXT_DECODER.decode(skillBytes);
      } catch {
        throw new PackageReadError('skill_file_not_utf8', 'SKILL.md must be valid UTF-8.');
      }
      const packageName = normalizedPackage.split('/').at(-1)!;
      const parsed = parseSkill(skillText, { directoryName: packageName });
      if (!parsed.ok) return { ok: false, diagnostics: parsed.diagnostics };

      const resources = entries
        .filter((entry) => entry.path !== 'SKILL.md')
        .map((entry): SkillResourceEntry => {
          if (entry.type === 'directory') {
            return { path: entry.path, type: 'directory', size: 0, sha256: null };
          }
          const content = fileContents.get(entry.path)!;
          return { path: entry.path, type: 'file', size: content.byteLength, sha256: sha256(content) };
        })
        .sort(compareResourceEntries);
      const definitionHash = sha256(skillBytes);
      const packageHash = sha256(
        Buffer.from(
          JSON.stringify({ schema: 'agentcode-skill-package-v1', definitionHash, resources }),
          'utf8',
        ),
      );
      const source = createSource(input.scope, normalizedPackage, parsed.value.name);
      const frozenResources = deepFreeze(resources);
      const location = Object.freeze({
        root: directoryProof(lexicalRoot, canonicalRoot, rootStats),
        packageDirectory: directoryProof(lexicalPackage, canonicalPackage, packageStats),
      });
      const definition: SkillDefinition = deepFreeze({
        ...parsed.value,
        source,
        definitionHash,
        packageHash,
        resources: frozenResources,
        [PACKAGE_LOCATION]: location,
      });
      const snapshot: SkillPackageSnapshot = deepFreeze({
        definition,
        source,
        definitionHash,
        packageHash,
        resources: frozenResources,
      });
      return deepFreeze({ ok: true, snapshot, diagnostics: parsed.diagnostics });
    } catch (error) {
      return {
        ok: false,
        diagnostics: [packageDiagnostic(error)],
      };
    }
  }

  async readResource(snapshot: SkillPackageSnapshot, requestedPath: string): Promise<SkillResourceReadResult> {
    const normalized = normalizeSkillResourcePath(requestedPath);
    if (!normalized.ok) return normalized;
    const entry = snapshot.resources.find((candidate) => candidate.path === normalized.path);
    if (entry === undefined) return resourceFailure('skill_resource_not_found', 'Skill resource was not found.');
    if (entry.type !== 'file') return resourceFailure('skill_resource_not_file', 'Skill resource is not a file.');
    const location = (snapshot.definition as LocatedSkillDefinition)[PACKAGE_LOCATION];
    if (location === undefined) {
      return resourceFailure('stale_skill_package', 'Skill package snapshot is no longer available.');
    }

    try {
      await assertDirectoryProof(location.root);
      await assertDirectoryProof(location.packageDirectory, location.root.canonicalPath);
      const absolutePath = join(location.packageDirectory.canonicalPath, ...normalized.path.split('/'));
      const currentStats = await lstat(absolutePath);
      validateFileStats(currentStats);
      const buffer = await readHeldFile(
        location.packageDirectory.canonicalPath,
        absolutePath,
        currentStats,
        SKILL_LIMITS.maxResourceBytes,
      );
      await assertDirectoryProof(location.packageDirectory, location.root.canonicalPath);
      await assertDirectoryProof(location.root);
      const resourceHash = sha256(buffer);
      if (resourceHash !== entry.sha256 || buffer.byteLength !== entry.size) {
        return resourceFailure('stale_skill_resource', 'Skill resource changed after the run snapshot was captured.');
      }
      return {
        ok: true,
        buffer: Buffer.from(buffer),
        size: buffer.byteLength,
        resourceHash,
        packageHash: snapshot.packageHash,
      };
    } catch {
      return resourceFailure('stale_skill_resource', 'Skill resource changed after the run snapshot was captured.');
    }
  }
}

function samePreflight(left: SkillPackagePreflight, right: SkillPackagePreflight): boolean {
  return (
    left.fingerprint === right.fingerprint &&
    left.declaredBytes === right.declaredBytes &&
    left.entryCount === right.entryCount
  );
}

async function preparePackage(input: ReadSkillPackageInput, options: SkillPackageReaderOptions): Promise<{
  readonly normalizedPackage: string;
  readonly lexicalRoot: string;
  readonly rootStats: Stats;
  readonly canonicalRoot: string;
  readonly lexicalPackage: string;
  readonly packageStats: Stats;
  readonly canonicalPackage: string;
  readonly entries: readonly ScannedEntry[];
  readonly preflight: SkillPackagePreflight;
}> {
  const normalizedPackage = normalizeRelativePackagePath(input.relativePackagePath);
  const lexicalRoot = resolve(input.root);
  const rootStats = await lstat(lexicalRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new PackageReadError('unsafe_skill_root', 'Skill root is not a safe directory.');
  }
  await options.afterRootLstat?.();
  const canonicalRoot = await realpath(lexicalRoot);
  await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
  const lexicalPackage = join(lexicalRoot, ...normalizedPackage.split('/'));
  await assertSafeDirectoryChain(lexicalRoot, lexicalPackage);
  const packageStats = await lstat(lexicalPackage);
  assertSafeDirectory(packageStats);
  await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
  const canonicalPackage = await realpath(lexicalPackage);
  await options.afterPackageRealpath?.();
  await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
  await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
  assertPathWithin(canonicalRoot, canonicalPackage);
  const entries = await scanPackage(canonicalPackage);
  await options.afterPackageScan?.();
  await assertStableDirectory(lexicalPackage, packageStats, canonicalPackage, canonicalRoot);
  await assertStableDirectory(lexicalRoot, rootStats, canonicalRoot);
  const preflight = createPreflight(entries);
  return {
    normalizedPackage,
    lexicalRoot,
    rootStats,
    canonicalRoot,
    lexicalPackage,
    packageStats,
    canonicalPackage,
    entries,
    preflight,
  };
}

function createPreflight(entries: readonly ScannedEntry[]): SkillPackagePreflight {
  const skillEntry = entries.find((entry) => entry.path === 'SKILL.md' && entry.type === 'file');
  if (skillEntry === undefined) {
    throw new PackageReadError('missing_skill_entry', 'Skill package does not contain a regular SKILL.md.');
  }
  let declaredBytes = 0;
  const fingerprintEntries: Array<Record<string, string | number>> = [];
  for (const entry of entries) {
    if (entry.type === 'file') {
      const limit = entry.path === 'SKILL.md' ? SKILL_LIMITS.maxSkillFileBytes : SKILL_LIMITS.maxResourceBytes;
      if (entry.stats.size > limit) {
        throw new PackageReadError(
          entry.path === 'SKILL.md' ? 'skill_file_too_large' : 'resource_too_large',
          'Skill package contains a file above its configured byte limit.',
        );
      }
      declaredBytes += entry.stats.size;
      if (declaredBytes > SKILL_LIMITS.maxPackageBytes) {
        throw new PackageReadError('package_too_large', 'Skill package exceeds the configured total byte limit.');
      }
    }
    fingerprintEntries.push({
      path: entry.path,
      type: entry.type,
      size: entry.stats.size,
      mtimeMs: entry.stats.mtimeMs,
      ctimeMs: entry.stats.ctimeMs,
      dev: entry.stats.dev,
      ino: entry.stats.ino,
      nlink: entry.stats.nlink,
    });
  }
  fingerprintEntries.sort((left, right) =>
    Buffer.compare(Buffer.from(String(left['path']), 'utf8'), Buffer.from(String(right['path']), 'utf8')),
  );
  return Object.freeze({
    declaredBytes,
    entryCount: entries.length,
    fingerprint: sha256(Buffer.from(JSON.stringify(fingerprintEntries), 'utf8')),
  });
}

export function normalizeSkillResourcePath(value: string):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: SkillResourceError } {
  if (
    value.length === 0 ||
    isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value) ||
    value.startsWith('\\\\') ||
    value.includes('\\') ||
    containsControlCharacters(value)
  ) {
    return resourceFailure('invalid_resource_path', 'Skill resource path must be a safe relative path.');
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return resourceFailure('invalid_resource_path', 'Skill resource path must be a safe relative path.');
  }
  const normalized = segments.map((segment) => segment.normalize('NFC')).join('/');
  return { ok: true, path: normalized };
}

function containsControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  }
  return false;
}

async function scanPackage(packageDirectory: string): Promise<ScannedEntry[]> {
  const entries: ScannedEntry[] = [];
  const normalizedPaths = new Set<string>();

  const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
    const listed = await readBoundedDirectory(
      directory,
      SKILL_LIMITS.maxEntriesPerPackage - entryCount,
    );
    if (listed.truncated) {
      throw new PackageReadError('package_entry_limit_exceeded', 'Skill package contains too many entries.');
    }
    entryCount += listed.entries.length;
    const children = [...listed.entries].sort((left, right) =>
      Buffer.compare(Buffer.from(left.name.normalize('NFC'), 'utf8'), Buffer.from(right.name.normalize('NFC'), 'utf8')),
    );
    for (const child of children) {
      const normalizedName = child.name.normalize('NFC');
      if (normalizedName.length === 0 || normalizedName === '.' || normalizedName === '..' || normalizedName.includes('/')) {
        throw new PackageReadError('unsafe_package_entry', 'Skill package contains an unsafe entry name.');
      }
      const candidatePath = prefix.length === 0 ? normalizedName : `${prefix}/${normalizedName}`;
      const normalizedPath = normalizeSkillResourcePath(candidatePath);
      if (!normalizedPath.ok) {
        throw new PackageReadError('unsafe_package_entry', 'Skill package contains an unsafe entry name.');
      }
      const resourcePath = normalizedPath.path;
      if (normalizedPaths.has(resourcePath)) {
        throw new PackageReadError('duplicate_normalized_path', 'Skill package paths collide after normalization.');
      }
      normalizedPaths.add(resourcePath);
      const absolutePath = join(directory, child.name);
      const stats = await lstat(absolutePath);
      if (stats.isSymbolicLink()) {
        throw new PackageReadError('unsafe_package_entry', 'Skill package links are not allowed.');
      }
      if (stats.isDirectory()) {
        if (depth + 1 > SKILL_LIMITS.maxRelativeDepth) {
          throw new PackageReadError('package_depth_exceeded', 'Skill package exceeds the relative depth limit.');
        }
        entries.push({ path: resourcePath, absolutePath, stats, type: 'directory' });
        await visit(absolutePath, resourcePath, depth + 1);
      } else if (stats.isFile()) {
        validateFileStats(stats);
        entries.push({ path: resourcePath, absolutePath, stats, type: 'file' });
      } else {
        throw new PackageReadError('unsafe_package_entry', 'Skill package contains a non-regular entry.');
      }
    }
  };

  let entryCount = 0;
  await visit(packageDirectory, '', 0);
  return entries;
}

async function readHeldFile(
  packageDirectory: string,
  absolutePath: string,
  expected: Stats,
  maxBytes: number,
): Promise<Buffer> {
  await assertSafeDirectoryChain(packageDirectory, absolutePath, true);
  validateFileStats(expected);
  if (expected.size > maxBytes) throw new PackageReadError('resource_too_large', 'Skill resource is too large.');
  const canonicalPackage = await realpath(packageDirectory);
  const canonicalTarget = await realpath(absolutePath);
  assertPathWithin(canonicalPackage, canonicalTarget);
  const handle = await open(absolutePath, constants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await handle.stat();
    validateFileStats(opened);
    if (!sameIdentity(expected, opened)) {
      throw new PackageReadError('candidate_changed_during_scan', 'Skill package changed while it was being read.');
    }
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const after = await handle.stat();
    if (!sameIdentity(opened, after) || after.size !== opened.size || offset !== opened.size) {
      throw new PackageReadError('candidate_changed_during_scan', 'Skill package changed while it was being read.');
    }
    return offset === buffer.length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function assertSafeDirectoryChain(root: string, target: string, excludeTarget = false): Promise<void> {
  const lexicalRoot = resolve(root);
  const lexicalTarget = resolve(target);
  assertPathWithin(lexicalRoot, lexicalTarget);
  const segments = relative(lexicalRoot, lexicalTarget).split(sep).filter(Boolean);
  let current = lexicalRoot;
  const count = excludeTarget ? Math.max(segments.length - 1, 0) : segments.length;
  for (const segment of segments.slice(0, count)) {
    current = join(current, segment);
    const stats = await lstat(current);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new PackageReadError('unsafe_package_entry', 'Skill package contains an unsafe directory.');
    }
  }
}

function validateFileStats(stats: Stats): void {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new PackageReadError('unsafe_package_entry', 'Skill package files must be regular single-link files.');
  }
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function assertSafeDirectory(stats: Stats): void {
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('directory is unsafe');
}

async function assertStableDirectory(
  lexicalPath: string,
  expected: Stats,
  canonicalPath: string,
  containmentRoot?: string,
): Promise<void> {
  try {
    const current = await lstat(lexicalPath);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.nlink !== expected.nlink ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino
    ) {
      throw new Error('directory identity changed');
    }
    const currentCanonical = await realpath(lexicalPath);
    const normalize = (value: string): string => {
      const normalized = resolve(value);
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    if (normalize(currentCanonical) !== normalize(canonicalPath)) throw new Error('directory target changed');
    if (containmentRoot !== undefined) assertPathWithin(containmentRoot, currentCanonical);
  } catch {
    throw new PackageReadError(
      'candidate_changed_during_scan',
      'Skill root changed while the package was being read.',
    );
  }
}

function directoryProof(lexicalPath: string, canonicalPath: string, stats: Stats): DirectoryProof {
  return Object.freeze({
    lexicalPath,
    canonicalPath,
    dev: stats.dev,
    ino: stats.ino,
    nlink: stats.nlink,
  });
}

async function assertDirectoryProof(proof: DirectoryProof, containmentRoot?: string): Promise<void> {
  const expected = await lstat(proof.lexicalPath);
  if (
    !expected.isDirectory() ||
    expected.isSymbolicLink() ||
    expected.dev !== proof.dev ||
    expected.ino !== proof.ino ||
    expected.nlink !== proof.nlink
  ) {
    throw new PackageReadError('candidate_changed_during_scan', 'Skill package directory identity changed.');
  }
  await assertStableDirectory(proof.lexicalPath, expected, proof.canonicalPath, containmentRoot);
}

function normalizeRelativePackagePath(value: string): string {
  const normalized = normalizeSkillResourcePath(value);
  if (!normalized.ok) {
    throw new PackageReadError('invalid_package_path', 'Skill package path must be a safe relative path.');
  }
  return normalized.path;
}

function createSource(scope: SkillScope, relativePackagePath: string, name: string): SkillSource {
  const labelByScope: Record<SkillScope, string> = {
    'project-agentcode': 'project .agentcode',
    'project-agents': 'project .agents',
    'user-agentcode': 'user .agentcode',
    'user-agents': 'user .agents',
    bundled: 'bundled',
  };
  const stablePath = process.platform === 'win32' ? relativePackagePath.toLowerCase() : relativePackagePath;
  return deepFreeze({
    scope,
    sourceId: `${scope}:${stablePath}:${name}`,
    relativePackagePath,
    label: labelByScope[scope],
  });
}

function compareResourceEntries(left: SkillResourceEntry, right: SkillResourceEntry): number {
  return Buffer.compare(Buffer.from(left.path, 'utf8'), Buffer.from(right.path, 'utf8'));
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function resourceFailure(
  code: string,
  message: string,
): { readonly ok: false; readonly error: SkillResourceError } {
  return { ok: false, error: { code, message, retryable: false } };
}

function packageDiagnostic(error: unknown): SkillDiagnostic {
  return {
    code: error instanceof PackageReadError ? error.code : 'package_read_failed',
    severity: 'error',
    message: error instanceof PackageReadError ? error.message : 'Skill package could not be read safely.',
    recoverable: true,
  };
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
