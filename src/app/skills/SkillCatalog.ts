import type { Dirent } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { ToolRegistry } from '../../tools/types.js';
import { findSafeDirectory } from '../../shared/safeFs.js';
import { readBoundedDirectory } from './boundedDirectory.js';
import { SKILL_LIMITS } from './limits.js';
import {
  SkillPackageReader,
  type ReadSkillPackageInput,
  type SkillPackagePreflight,
  type SkillPackagePreflightResult,
  type SkillPackageReadResult,
  type SkillPackageReaderPort,
} from './SkillPackageReader.js';
import type {
  SkillCatalogCandidate,
  SkillCatalogPromptItem,
  SkillCatalogSnapshot,
  SkillDefinition,
  SkillDiagnostic,
  SkillPackageSnapshot,
  SkillScope,
  SkillSource,
} from './types.js';

const SCOPE_PRIORITY: Readonly<Record<SkillScope, number>> = Object.freeze({
  'project-agentcode': 0,
  'project-agents': 1,
  'user-agentcode': 2,
  'user-agents': 3,
  bundled: 4,
});

const SOURCE_LABELS: Readonly<Record<SkillScope, string>> = Object.freeze({
  'project-agentcode': 'project .agentcode',
  'project-agents': 'project .agents',
  'user-agentcode': 'user .agentcode',
  'user-agents': 'user .agents',
  bundled: 'bundled',
});

const MAX_ROOT_ENTRIES = SKILL_LIMITS.maxCandidatesPerRoot * 8;

export interface SkillCatalogRoot {
  readonly scope: SkillScope;
  readonly path: string;
  readonly safeRoot?: string;
}

export interface SkillCatalogOpenOptions {
  readonly projectRoot: string;
  readonly homeDir: string;
  readonly bundledRoot: string;
  readonly toolRegistry: ToolRegistry;
  readonly packageReader?: SkillPackageReaderPort;
  readonly roots?: readonly SkillCatalogRoot[];
}

interface CandidateLocation {
  readonly scope: SkillScope;
  readonly root: string;
  readonly relativePackagePath: string;
  readonly nameHint: string;
  readonly preflight?: SkillPackagePreflight;
}

interface ValidCandidate {
  readonly snapshot: SkillPackageSnapshot;
  readonly location: CandidateLocation;
}

interface ScanResult {
  readonly signature: string;
  readonly effective: readonly SkillDefinition[];
  readonly shadowed: readonly SkillCatalogCandidate[];
  readonly quarantined: readonly SkillCatalogCandidate[];
  readonly diagnostics: readonly SkillDiagnostic[];
  readonly watchPlan: SkillCatalogWatchPlan;
}

export interface SkillCatalogWatchPlan {
  readonly roots: readonly string[];
  readonly candidateDirectories: readonly string[];
}

export interface SkillCatalogStartupErrorDetails {
  readonly source: string;
  readonly skillName?: string;
  readonly field?: string;
  readonly missingTools?: readonly string[];
  readonly diagnostics?: readonly SkillDiagnostic[];
}

export class SkillCatalogStartupError extends Error {
  readonly source: string;
  readonly skillName?: string;
  readonly field?: string;
  readonly missingTools: readonly string[];
  readonly diagnostics: readonly SkillDiagnostic[];
  readonly attemptedWatchPlan?: SkillCatalogWatchPlan;

  constructor(
    readonly code: 'bundled_skill_invalid',
    message: string,
    details: SkillCatalogStartupErrorDetails,
    attemptedWatchPlan?: SkillCatalogWatchPlan,
  ) {
    super(message);
    this.name = 'SkillCatalogStartupError';
    this.source = details.source;
    if (details.skillName !== undefined) this.skillName = details.skillName;
    if (details.field !== undefined) this.field = details.field;
    this.missingTools = Object.freeze([...(details.missingTools ?? [])]);
    this.diagnostics = Object.freeze([...(details.diagnostics ?? [])]);
    if (attemptedWatchPlan !== undefined) {
      this.attemptedWatchPlan = freezeWatchPlan(attemptedWatchPlan);
    }
  }
}

export class SkillCatalog {
  readonly #roots: readonly SkillCatalogRoot[];
  readonly #toolNames: ReadonlySet<string>;
  readonly #packageReader: SkillPackageReaderPort;
  #snapshot: SkillCatalogSnapshot;
  #signature: string;
  #watchPlan: SkillCatalogWatchPlan;
  #pendingReload: Promise<SkillCatalogSnapshot> = Promise.resolve(undefined as never);

  private constructor(
    roots: readonly SkillCatalogRoot[],
    toolNames: ReadonlySet<string>,
    packageReader: SkillPackageReaderPort,
    snapshot: SkillCatalogSnapshot,
    signature: string,
    watchPlan: SkillCatalogWatchPlan,
  ) {
    this.#roots = roots;
    this.#toolNames = toolNames;
    this.#packageReader = packageReader;
    this.#snapshot = snapshot;
    this.#signature = signature;
    this.#watchPlan = watchPlan;
    this.#pendingReload = Promise.resolve(snapshot);
  }

  static async open(options: SkillCatalogOpenOptions): Promise<SkillCatalog> {
    const roots = Object.freeze(
      (options.roots ?? deriveRoots(options)).map((root) =>
        Object.freeze({
          scope: root.scope,
          path: resolve(root.path),
          ...(root.safeRoot === undefined ? {} : { safeRoot: resolve(root.safeRoot) }),
        }),
      ),
    );
    const toolNames = new Set(options.toolRegistry.list().map((tool) => tool.name));
    const packageReader = options.packageReader ?? new SkillPackageReader();
    const result = await scanCatalog(roots, toolNames, packageReader);
    const snapshot = createSnapshot(1, result);
    return new SkillCatalog(roots, toolNames, packageReader, snapshot, result.signature, result.watchPlan);
  }

  get snapshot(): SkillCatalogSnapshot {
    return this.#snapshot;
  }

  getWatchPlan(): SkillCatalogWatchPlan {
    return this.#watchPlan;
  }

  reload(): Promise<SkillCatalogSnapshot> {
    const operation = this.#pendingReload.then(async () => {
      const result = await scanCatalog(this.#roots, this.#toolNames, this.#packageReader);
      this.#watchPlan = result.watchPlan;
      if (result.signature === this.#signature) return this.#snapshot;
      this.#snapshot = createSnapshot(this.#snapshot.generation + 1, result);
      this.#signature = result.signature;
      return this.#snapshot;
    });
    this.#pendingReload = operation.catch(() => this.#snapshot);
    return operation;
  }
}

async function scanCatalog(
  roots: readonly SkillCatalogRoot[],
  toolNames: ReadonlySet<string>,
  packageReader: SkillPackageReaderPort,
): Promise<ScanResult> {
  const quarantined: SkillCatalogCandidate[] = [];
  const rootDiagnostics: SkillDiagnostic[] = [];
  const candidates: CandidateLocation[] = [];
  const overflowCandidates: CandidateLocation[] = [];
  const candidateDirectories: string[] = [];

  for (const root of roots) {
    const scanned = await scanRoot(root);
    candidates.push(...scanned.candidates);
    overflowCandidates.push(...scanned.overflowCandidates);
    rootDiagnostics.push(...scanned.diagnostics);
    candidateDirectories.push(...scanned.candidateDirectories);
  }
  const attemptedWatchPlan = createWatchPlan(roots, candidateDirectories);
  for (const candidate of overflowCandidates) {
    failOrQuarantine(
      candidate,
      [diagnostic('candidate_limit_exceeded', 'Skill candidate exceeds the per-root candidate limit.')],
      quarantined,
      attemptedWatchPlan,
    );
  }

  const inspected: CandidateLocation[] = [];
  for (const candidate of candidates) {
    const input = toReadInput(candidate);
    let preflightResult: SkillPackagePreflightResult;
    try {
      preflightResult = await packageReader.inspectPackage(input);
    } catch {
      preflightResult = {
        ok: false as const,
        diagnostics: [diagnostic('package_preflight_failed', 'Skill package metadata could not be inspected.')],
      };
    }
    if (!preflightResult.ok) {
      failOrQuarantine(candidate, preflightResult.diagnostics, quarantined, attemptedWatchPlan);
      continue;
    }
    inspected.push({ ...candidate, preflight: preflightResult.preflight });
  }

  const allocationOrder = [...inspected].sort(compareAllocationOrder);
  let remainingBytes = SKILL_LIMITS.maxRescanBytes;
  const valid: ValidCandidate[] = [];
  for (const candidate of allocationOrder) {
    const preflight = candidate.preflight!;
    if (preflight.declaredBytes > remainingBytes) {
      failOrQuarantine(
        candidate,
        [diagnostic('rescan_budget_exhausted', 'Skill package did not fit in the complete rescan budget.')],
        quarantined,
        attemptedWatchPlan,
      );
      continue;
    }
    remainingBytes -= preflight.declaredBytes;

    let packageResult: SkillPackageReadResult;
    try {
      packageResult = await packageReader.readPackage({
        ...toReadInput(candidate),
        expectedPreflight: preflight,
      });
    } catch {
      packageResult = {
        ok: false as const,
        diagnostics: [diagnostic('package_read_failed', 'Skill package could not be read safely.')],
      };
    }
    if (!packageResult.ok) {
      failOrQuarantine(candidate, packageResult.diagnostics, quarantined, attemptedWatchPlan);
      continue;
    }

    const missingTools = packageResult.snapshot.definition.visibleTools.filter((name) => !toolNames.has(name));
    if (missingTools.length > 0) {
      failOrQuarantine(
        candidate,
        [
          diagnostic(
            'missing_visible_tool',
            `Skill declares tools outside the startup tool universe: ${missingTools.join(', ')}.`,
            'metadata.agentcode.visible-tools',
          ),
        ],
        quarantined,
        attemptedWatchPlan,
        packageResult.snapshot.definition.name,
        missingTools,
      );
      continue;
    }
    valid.push({ snapshot: packageResult.snapshot, location: candidate });
  }

  const duplicateKeys = new Set<string>();
  const groupedByScopeAndName = new Map<string, ValidCandidate[]>();
  for (const candidate of valid) {
    const key = `${candidate.location.scope}:${foldForPlatform(candidate.snapshot.definition.name)}`;
    const group = groupedByScopeAndName.get(key) ?? [];
    group.push(candidate);
    groupedByScopeAndName.set(key, group);
  }
  for (const [key, group] of groupedByScopeAndName) {
    if (group.length <= 1) continue;
    duplicateKeys.add(key);
    for (const candidate of group) {
      quarantined.push(
        candidateStatus(
          candidate.location,
          [diagnostic('duplicate_skill_name', 'Multiple candidates in one scope declare the same Skill name.')],
          candidate.snapshot.definition.name,
          candidate.snapshot.packageHash,
        ),
      );
    }
  }

  const eligible = valid
    .filter((candidate) => {
      const key = `${candidate.location.scope}:${foldForPlatform(candidate.snapshot.definition.name)}`;
      return !duplicateKeys.has(key);
    })
    .sort(compareValidCandidates);
  const effectiveByFoldedName = new Map<string, ValidCandidate>();
  const shadowed: SkillCatalogCandidate[] = [];
  for (const candidate of eligible) {
    const key = foldForPlatform(candidate.snapshot.definition.name);
    if (!effectiveByFoldedName.has(key)) {
      effectiveByFoldedName.set(key, candidate);
      continue;
    }
    shadowed.push(
      candidateStatus(
        candidate.location,
        [diagnostic('shadowed_skill', 'A higher-priority Skill with the same name is effective.')],
        candidate.snapshot.definition.name,
        candidate.snapshot.packageHash,
      ),
    );
  }

  const effective = [...effectiveByFoldedName.values()]
    .map((candidate) => candidate.snapshot.definition)
    .sort((left, right) => compareUtf8(left.name, right.name));
  shadowed.sort(compareCatalogCandidates);
  quarantined.sort(compareCatalogCandidates);
  const diagnostics = [
    ...rootDiagnostics,
    ...[...quarantined, ...shadowed].flatMap((candidate) => candidate.diagnostics),
  ];
  const signature = JSON.stringify({
    effective: effective.map((definition) => [definition.name, definition.source.sourceId, definition.packageHash]),
    shadowed: shadowed.map(signatureCandidate),
    quarantined: quarantined.map(signatureCandidate),
    rootDiagnostics: rootDiagnostics.map((entry) => [entry.code, entry.message, entry.field ?? null]),
  });
  return { signature, effective, shadowed, quarantined, diagnostics, watchPlan: attemptedWatchPlan };
}

async function scanRoot(root: SkillCatalogRoot): Promise<{
  candidates: CandidateLocation[];
  overflowCandidates: CandidateLocation[];
  candidateDirectories: string[];
  diagnostics: SkillDiagnostic[];
}> {
  let entries: Dirent<string>[];
  let scannedRoot = root.path;
  try {
    if (root.safeRoot !== undefined) {
      const safeDirectory = await findSafeDirectory(root.safeRoot, root.path);
      if (safeDirectory === undefined) {
        return { candidates: [], overflowCandidates: [], candidateDirectories: [], diagnostics: [] };
      }
      scannedRoot = safeDirectory;
    } else {
      const stats = await lstat(root.path);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error('unsafe root');
      }
    }
    const listed = await readBoundedDirectory(scannedRoot, MAX_ROOT_ENTRIES);
    if (listed.truncated) {
      const diagnostics = Object.freeze([
        diagnostic('root_entry_limit_exceeded', 'Skill root contains more entries than can be scanned safely.'),
      ]);
      if (root.scope === 'bundled') {
        throw new SkillCatalogStartupError(
          'bundled_skill_invalid',
          'Bundled Skill root exceeds the entry limit.',
          { source: 'bundled', diagnostics },
        );
      }
      return { candidates: [], overflowCandidates: [], candidateDirectories: [], diagnostics: [...diagnostics] };
    }
    entries = [...listed.entries];
  } catch (error) {
    if (error instanceof SkillCatalogStartupError) throw error;
    if (isNodeError(error) && error.code === 'ENOENT' && root.scope !== 'bundled') {
      return { candidates: [], overflowCandidates: [], candidateDirectories: [], diagnostics: [] };
    }
    if (root.scope === 'bundled') {
      const diagnostics = Object.freeze([
        diagnostic('bundled_root_unavailable', 'Bundled Skill root is unavailable.'),
      ]);
      throw new SkillCatalogStartupError(
        'bundled_skill_invalid',
        'Bundled Skill source "bundled" is unavailable.',
        { source: 'bundled', diagnostics },
      );
    }
    return { candidates: [], overflowCandidates: [], candidateDirectories: [], diagnostics: [] };
  }

  const directoryNames = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name.normalize('NFC'))
    .sort(compareUtf8);
  if (root.scope === 'bundled' && directoryNames.length > SKILL_LIMITS.maxCandidatesPerRoot) {
    const diagnostics = Object.freeze([
      diagnostic('candidate_limit_exceeded', 'Bundled Skill root exceeds the candidate limit.'),
    ]);
    throw new SkillCatalogStartupError(
      'bundled_skill_invalid',
      'Bundled Skill root exceeds the candidate limit.',
      { source: 'bundled', diagnostics },
    );
  }
  const toCandidate = (name: string): CandidateLocation => ({
    scope: root.scope,
    root: scannedRoot,
    relativePackagePath: name,
    nameHint: name,
  });
  return {
    candidates: directoryNames.slice(0, SKILL_LIMITS.maxCandidatesPerRoot).map(toCandidate),
    overflowCandidates: directoryNames.slice(SKILL_LIMITS.maxCandidatesPerRoot).map(toCandidate),
    candidateDirectories: directoryNames.map((name) => join(scannedRoot, name)),
    diagnostics: [],
  };
}

function createSnapshot(generation: number, result: ScanResult): SkillCatalogSnapshot {
  const entries = result.effective.map((definition) => [definition.name, definition] as const);
  const effectiveByName = new ImmutableMap(entries);
  const catalogPromptItems: readonly SkillCatalogPromptItem[] = Object.freeze(
    result.effective.map((definition) =>
      Object.freeze({
        name: definition.name,
        description: definition.description,
        sourceLabel: definition.source.label,
        packageHash: definition.packageHash,
      }),
    ),
  );
  return Object.freeze({
    generation,
    effectiveByName,
    shadowed: Object.freeze([...result.shadowed]),
    quarantined: Object.freeze([...result.quarantined]),
    diagnostics: Object.freeze([...result.diagnostics]),
    catalogPromptItems,
    watchState: 'static',
  });
}

class ImmutableMap<K, V> implements ReadonlyMap<K, V> {
  readonly #map: Map<K, V>;

  constructor(entries: readonly (readonly [K, V])[]) {
    this.#map = new Map(entries);
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: K): V | undefined {
    return this.#map.get(key);
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  entries(): MapIterator<[K, V]> {
    return this.#map.entries();
  }

  keys(): MapIterator<K> {
    return this.#map.keys();
  }

  values(): MapIterator<V> {
    return this.#map.values();
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.#map) callbackfn.call(thisArg, value, key, this);
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  get [Symbol.toStringTag](): string {
    return 'ImmutableMap';
  }
}

function deriveRoots(options: SkillCatalogOpenOptions): readonly SkillCatalogRoot[] {
  return [
    { scope: 'project-agentcode', path: join(options.projectRoot, '.agentcode', 'skills'), safeRoot: options.projectRoot },
    { scope: 'project-agents', path: join(options.projectRoot, '.agents', 'skills'), safeRoot: options.projectRoot },
    { scope: 'user-agentcode', path: join(options.homeDir, '.agentcode', 'skills'), safeRoot: options.homeDir },
    { scope: 'user-agents', path: join(options.homeDir, '.agents', 'skills'), safeRoot: options.homeDir },
    { scope: 'bundled', path: options.bundledRoot },
  ];
}

function toReadInput(candidate: CandidateLocation): ReadSkillPackageInput {
  return {
    root: candidate.root,
    relativePackagePath: candidate.relativePackagePath,
    scope: candidate.scope,
  };
}

function failOrQuarantine(
  candidate: CandidateLocation,
  diagnostics: readonly SkillDiagnostic[],
  quarantined: SkillCatalogCandidate[],
  attemptedWatchPlan: SkillCatalogWatchPlan,
  name = candidate.nameHint,
  missingTools: readonly string[] = [],
): void {
  if (candidate.scope === 'bundled') {
    const source = `bundled/${candidate.relativePackagePath.normalize('NFC').replaceAll('\\', '/')}`;
    const field = diagnostics.find((item) => item.field !== undefined)?.field;
    const details = diagnostics.map((item) => item.message).join(' ');
    const fieldLabel = field === undefined ? '' : ` at field "${field}"`;
    throw new SkillCatalogStartupError(
      'bundled_skill_invalid',
      `Bundled Skill "${name}" from "${source}" is invalid${fieldLabel}: ${details}`,
      {
        source,
        skillName: name,
        ...(field === undefined ? {} : { field }),
        missingTools,
        diagnostics,
      },
      attemptedWatchPlan,
    );
  }
  quarantined.push(candidateStatus(candidate, diagnostics, name));
}

function createWatchPlan(
  roots: readonly SkillCatalogRoot[],
  candidateDirectories: readonly string[],
): SkillCatalogWatchPlan {
  return freezeWatchPlan({
    roots: roots.map((root) => root.path),
    candidateDirectories: [...new Set(candidateDirectories.map((path) => resolve(path)))].sort(compareUtf8),
  });
}

function freezeWatchPlan(plan: SkillCatalogWatchPlan): SkillCatalogWatchPlan {
  return Object.freeze({
    roots: Object.freeze([...plan.roots]),
    candidateDirectories: Object.freeze([...plan.candidateDirectories]),
  });
}

function candidateStatus(
  candidate: CandidateLocation,
  diagnostics: readonly SkillDiagnostic[],
  name = candidate.nameHint,
  packageHash?: string,
): SkillCatalogCandidate {
  return Object.freeze({
    name,
    source: sourceForCandidate(candidate, name),
    ...(packageHash !== undefined ? { packageHash } : {}),
    diagnostics: Object.freeze([...diagnostics]),
  });
}

function sourceForCandidate(candidate: CandidateLocation, name: string): SkillSource {
  const normalizedPath = candidate.relativePackagePath.normalize('NFC').replaceAll('\\', '/');
  const stablePath = process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
  return Object.freeze({
    scope: candidate.scope,
    sourceId: `${candidate.scope}:${stablePath}:${name}`,
    relativePackagePath: normalizedPath,
    label: SOURCE_LABELS[candidate.scope],
  });
}

function diagnostic(code: string, message: string, field?: string): SkillDiagnostic {
  return Object.freeze({
    code,
    severity: 'error',
    message,
    recoverable: true,
    ...(field === undefined ? {} : { field }),
  });
}

function compareAllocationOrder(left: CandidateLocation, right: CandidateLocation): number {
  const leftBundled = left.scope === 'bundled' ? 0 : 1;
  const rightBundled = right.scope === 'bundled' ? 0 : 1;
  return (
    leftBundled - rightBundled ||
    SCOPE_PRIORITY[left.scope] - SCOPE_PRIORITY[right.scope] ||
    compareUtf8(left.relativePackagePath, right.relativePackagePath)
  );
}

function compareValidCandidates(left: ValidCandidate, right: ValidCandidate): number {
  return (
    SCOPE_PRIORITY[left.location.scope] - SCOPE_PRIORITY[right.location.scope] ||
    compareUtf8(left.location.relativePackagePath, right.location.relativePackagePath)
  );
}

function compareCatalogCandidates(left: SkillCatalogCandidate, right: SkillCatalogCandidate): number {
  return (
    SCOPE_PRIORITY[left.source.scope] - SCOPE_PRIORITY[right.source.scope] ||
    compareUtf8(left.source.relativePackagePath, right.source.relativePackagePath)
  );
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function foldForPlatform(value: string): string {
  const normalized = value.normalize('NFC');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function signatureCandidate(candidate: SkillCatalogCandidate): unknown {
  return [
    candidate.name,
    candidate.source.sourceId,
    candidate.packageHash ?? null,
    candidate.diagnostics.map((entry) => entry.code),
  ];
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
