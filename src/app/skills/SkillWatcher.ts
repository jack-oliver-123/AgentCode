import { type Dirent, type Stats, watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { SKILL_LIMITS } from './limits.js';
import { readBoundedDirectory } from './boundedDirectory.js';
import { SkillCatalogStartupError, type SkillCatalog } from './SkillCatalog.js';
import type { SkillCatalogSnapshot } from './types.js';

export interface SkillWatchHandle {
  close(): void;
}

export interface SkillWatchBackend {
  watch(path: string, onChange: () => void, onError: (error: Error) => void): SkillWatchHandle;
}

export type SkillWatcherStatus = 'ready' | 'reloading' | 'degraded' | 'disposed';
export type SkillWatcherTrigger = 'event' | 'poll' | 'manual';

export interface SkillWatcherState {
  readonly status: SkillWatcherStatus;
  readonly handleCount: number;
  readonly pollingTargetCount: number;
  readonly reloadCount: number;
  readonly maxConcurrentReloads: number;
  readonly blockAllBundledSkills: boolean;
  readonly blockedBundledSkillNames: readonly string[];
  readonly lastTrigger?: SkillWatcherTrigger;
  readonly lastError?: string;
}

export interface SkillWatcherOpenOptions {
  readonly catalog: SkillCatalog;
  readonly backend?: SkillWatchBackend;
  readonly debounceMs?: number;
  readonly pollingMs?: number;
  readonly maxHandles?: number;
  readonly onPublished?: (snapshot: SkillCatalogSnapshot, state: SkillWatcherState) => void;
}

interface FingerprintTarget {
  readonly path: string;
  readonly kind: 'root' | 'candidate';
}

interface WatchPlan {
  readonly watchPaths: readonly string[];
  readonly pollingTargets: readonly FingerprintTarget[];
  readonly exceedsHandleCap: boolean;
  readonly traversalLimited: boolean;
}

interface DirectoryEnumeration {
  readonly paths: readonly string[];
  readonly traversalLimited: boolean;
  readonly handleLimited: boolean;
}

const MAX_RELOAD_STABILIZATION_ATTEMPTS = 3;
const RELOAD_PROGRESS_THRESHOLD_MS = 350;

const NODE_WATCH_BACKEND: SkillWatchBackend = Object.freeze({
  watch(path: string, onChange: () => void, onError: (error: Error) => void): SkillWatchHandle {
    const watcher = watch(path, { persistent: false }, () => onChange());
    watcher.on('error', onError);
    return { close: () => watcher.close() };
  },
});

export class SkillWatcher {
  readonly #catalog: SkillCatalog;
  readonly #backend: SkillWatchBackend;
  readonly #debounceMs: number;
  readonly #pollingMs: number;
  readonly #maxHandles: number;
  readonly #onPublished: SkillWatcherOpenOptions['onPublished'];
  #handles: SkillWatchHandle[] = [];
  #pollingTargets: readonly FingerprintTarget[] = [];
  #fingerprints = new Map<string, string>();
  #debounceTimer: ReturnType<typeof setTimeout> | undefined;
  #pollingTimer: ReturnType<typeof setInterval> | undefined;
  #reloadChain: Promise<void> = Promise.resolve();
  #pollChain: Promise<void> = Promise.resolve();
  #disposePromise: Promise<void> | undefined;
  #disposed = false;
  #activeReloads = 0;
  #status: SkillWatcherStatus = 'ready';
  #reloadCount = 0;
  #maxConcurrentReloads = 0;
  #lastTrigger: SkillWatcherTrigger | undefined;
  #lastError: string | undefined;
  #blockAllBundledSkills = false;
  readonly #blockedBundledSkillNames = new Set<string>();

  private constructor(options: SkillWatcherOpenOptions) {
    this.#catalog = options.catalog;
    this.#backend = options.backend ?? NODE_WATCH_BACKEND;
    this.#debounceMs = options.debounceMs ?? SKILL_LIMITS.watcherDebounceMs;
    this.#pollingMs = options.pollingMs ?? SKILL_LIMITS.watcherPollingMs;
    this.#maxHandles = normalizeWatcherHandleLimit(options.maxHandles);
    this.#onPublished = options.onPublished;
  }

  static async open(options: SkillWatcherOpenOptions): Promise<SkillWatcher> {
    const watcher = new SkillWatcher(options);
    await watcher.rebuildWatchPlan();
    watcher.#pollingTimer = setInterval(() => {
      watcher.#pollChain = watcher.#pollChain.then(() => watcher.poll()).catch(() => undefined);
    }, watcher.#pollingMs);
    watcher.#pollingTimer.unref?.();
    return watcher;
  }

  get state(): SkillWatcherState {
    return Object.freeze({
      status: this.#status,
      handleCount: this.#handles.length,
      pollingTargetCount: this.#pollingTargets.length,
      reloadCount: this.#reloadCount,
      maxConcurrentReloads: this.#maxConcurrentReloads,
      blockAllBundledSkills: this.#blockAllBundledSkills,
      blockedBundledSkillNames: Object.freeze([...this.#blockedBundledSkillNames].sort()),
      ...(this.#lastTrigger !== undefined ? { lastTrigger: this.#lastTrigger } : {}),
      ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
    });
  }

  reload(): Promise<void> {
    return this.enqueueReload('manual');
  }

  async whenIdle(): Promise<void> {
    await this.#pollChain;
    await this.#reloadChain;
  }

  dispose(): Promise<void> {
    if (this.#disposePromise !== undefined) return this.#disposePromise;
    this.#disposed = true;
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    if (this.#pollingTimer !== undefined) clearInterval(this.#pollingTimer);
    this.#debounceTimer = undefined;
    this.#pollingTimer = undefined;
    for (const handle of this.#handles) handle.close();
    this.#handles = [];
    this.#disposePromise = (async () => {
      await this.#reloadChain;
      await this.#pollChain;
      for (const handle of this.#handles) handle.close();
      this.#handles = [];
      this.#pollingTargets = [];
      this.#status = 'disposed';
    })();
    return this.#disposePromise;
  }

  private scheduleReload(trigger: 'event'): void {
    if (this.#disposed) return;
    if (this.#debounceTimer !== undefined) clearTimeout(this.#debounceTimer);
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      void this.enqueueReload(trigger);
    }, this.#debounceMs);
  }

  private enqueueReload(
    trigger: SkillWatcherTrigger,
    initialPreReloadFingerprint?: ReadonlyMap<string, string>,
  ): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    const operation = this.#reloadChain.then(async () => {
      if (this.#disposed) return;
      this.#activeReloads++;
      this.#maxConcurrentReloads = Math.max(this.#maxConcurrentReloads, this.#activeReloads);
      this.#status = 'reloading';
      const progressTimer = setTimeout(() => {
        if (this.#disposed || this.#status !== 'reloading') return;
        try {
          this.#onPublished?.(this.#catalog.snapshot, this.state);
        } catch {
          // Runtime state publication must not interrupt the catalog reload.
        }
      }, RELOAD_PROGRESS_THRESHOLD_MS);
      progressTimer.unref?.();
      try {
        let lastPreReloadFingerprint: ReadonlyMap<string, string> | undefined;
        let stable = false;
        for (let attempt = 0; attempt < MAX_RELOAD_STABILIZATION_ATTEMPTS; attempt++) {
          lastPreReloadFingerprint = attempt === 0 && initialPreReloadFingerprint !== undefined
            ? initialPreReloadFingerprint
            : await fingerprintTargets(this.#pollingTargets);
          await this.#catalog.reload();
          if (this.#disposed) return;
          await this.rebuildWatchPlan();
          if (this.#disposed) return;
          if (
            fingerprintsEqual(lastPreReloadFingerprint, this.#fingerprints)
          ) {
            stable = true;
            break;
          }
        }
        if (!stable && lastPreReloadFingerprint !== undefined) {
          this.#fingerprints = new Map(lastPreReloadFingerprint);
        }
        this.#blockAllBundledSkills = false;
        this.#blockedBundledSkillNames.clear();
        this.#reloadCount++;
        this.#lastTrigger = trigger;
        this.#onPublished?.(this.#catalog.snapshot, this.state);
      } catch (error) {
        if (error instanceof SkillCatalogStartupError) {
          if (error.attemptedWatchPlan !== undefined) {
            await this.rebuildWatchPlan(error.attemptedWatchPlan);
          }
          if (this.#disposed) return;
          this.markDegraded(error.message, {
            blockAllBundledSkills: true,
            ...(error.skillName === undefined ? {} : { blockedBundledSkillName: error.skillName }),
          });
        } else {
          this.markDegraded('Skill catalog reload failed.');
        }
      } finally {
        clearTimeout(progressTimer);
        this.#activeReloads--;
      }
    });
    this.#reloadChain = operation.catch(() => undefined);
    return operation;
  }

  private async poll(): Promise<void> {
    if (this.#disposed) return;
    const next = await fingerprintTargets(this.#pollingTargets);
    if (this.#disposed) return;
    if (!fingerprintsEqual(this.#fingerprints, next)) {
      this.#fingerprints = next;
      await this.enqueueReload('poll', next);
    }
  }

  private async rebuildWatchPlan(
    source = this.#catalog.getWatchPlan(),
  ): Promise<void> {
    if (this.#disposed) return;
    const plan = await buildWatchPlan(
      source.roots,
      source.candidateDirectories,
      this.#maxHandles,
    );
    if (this.#disposed) return;
    const nextHandles: SkillWatchHandle[] = [];
    let watchFailed = false;
    for (const path of plan.watchPaths) {
      try {
        const handle = this.#backend.watch(
          path,
          () => this.scheduleReload('event'),
          () => {
            this.markDegraded('Skill watch backend reported an error.');
            this.scheduleReload('event');
          },
        );
        if (this.#disposed) {
          handle.close();
          break;
        }
        nextHandles.push(handle);
      } catch {
        watchFailed = true;
        this.markDegraded('Skill watch backend could not watch a target.');
        break;
      }
    }

    if (watchFailed && this.#handles.length > 0) {
      for (const handle of nextHandles) handle.close();
    } else {
      for (const handle of this.#handles) handle.close();
      this.#handles = nextHandles;
    }
    this.#pollingTargets = plan.pollingTargets;
    this.#fingerprints = await fingerprintTargets(plan.pollingTargets);
    if (this.#disposed) {
      for (const handle of this.#handles) handle.close();
      this.#handles = [];
      this.#pollingTargets = [];
      return;
    }
    if (!watchFailed && !plan.exceedsHandleCap && !plan.traversalLimited) {
      this.#status = 'ready';
      this.#lastError = undefined;
    } else {
      this.#status = 'degraded';
      if (plan.traversalLimited) {
        this.#lastError = 'Skill watcher traversal limit exceeded; bounded polling remains active.';
      } else if (plan.exceedsHandleCap) {
        this.#lastError = 'Skill watch handle limit exceeded; polling remains active.';
      }
    }
  }

  private markDegraded(
    message: string,
    bundledFailure: {
      readonly blockAllBundledSkills: boolean;
      readonly blockedBundledSkillName?: string;
    } | undefined = undefined,
  ): void {
    if (this.#disposed) return;
    this.#status = 'degraded';
    this.#lastError = message;
    if (bundledFailure?.blockAllBundledSkills === true) this.#blockAllBundledSkills = true;
    if (bundledFailure?.blockedBundledSkillName !== undefined) {
      this.#blockedBundledSkillNames.add(bundledFailure.blockedBundledSkillName);
    }
    this.#onPublished?.(this.#catalog.snapshot, this.state);
  }
}

async function buildWatchPlan(
  roots: readonly string[],
  candidateDirectories: readonly string[],
  maxHandles: number,
): Promise<WatchPlan> {
  const rootTargets: FingerprintTarget[] = [];
  for (const root of roots) {
    rootTargets.push({ path: await nearestExistingDirectory(root), kind: 'root' });
  }
  const allCandidatePaths = deduplicatePaths(candidateDirectories.map((path) => resolve(path))).sort(comparePaths);
  const candidateTargets = allCandidatePaths.map((path) => ({ path, kind: 'candidate' as const }));
  const pollingTargets = deduplicateFingerprintTargets([...rootTargets, ...candidateTargets]);

  const handleCap = Math.max(0, Math.floor(maxHandles));
  const rootWatchPaths = deduplicatePaths(rootTargets.map((target) => target.path)).sort(comparePaths);
  const watchPaths = rootWatchPaths.slice(0, handleCap);
  let exceedsHandleCap = rootWatchPaths.length > handleCap;
  let traversalLimited = false;
  for (const candidate of allCandidatePaths) {
    const remainingHandles = handleCap - watchPaths.length;
    if (remainingHandles <= 0) {
      exceedsHandleCap = true;
      break;
    }
    const enumerated = await listCandidateDirectories(candidate, remainingHandles);
    watchPaths.push(...enumerated.paths);
    traversalLimited ||= enumerated.traversalLimited;
    exceedsHandleCap ||= enumerated.handleLimited;
  }
  return Object.freeze({
    watchPaths: Object.freeze(deduplicatePaths(watchPaths)),
    pollingTargets: Object.freeze(pollingTargets),
    exceedsHandleCap,
    traversalLimited,
  });
}

async function nearestExistingDirectory(path: string): Promise<string> {
  let current = resolve(path);
  for (;;) {
    try {
      const stats = await lstat(current);
      if (stats.isDirectory() && !stats.isSymbolicLink()) return current;
    } catch {
      // Continue to the parent.
    }
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

async function listCandidateDirectories(candidate: string, maxDirectories: number): Promise<DirectoryEnumeration> {
  const output: string[] = [];
  let entryCount = 0;
  let traversalLimited = false;
  let handleLimited = false;
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (output.length >= maxDirectories) {
      handleLimited = true;
      return;
    }
    let stats: Stats;
    try {
      stats = await lstat(directory);
    } catch {
      return;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) return;
    output.push(resolve(directory));
    const remainingEntries = SKILL_LIMITS.maxEntriesPerPackage - entryCount;
    let listed: { readonly entries: readonly Dirent<string>[]; readonly truncated: boolean };
    try {
      listed = await readBoundedDirectory(directory, remainingEntries);
    } catch {
      return;
    }
    if (listed.truncated) {
      traversalLimited = true;
      return;
    }
    entryCount += listed.entries.length;
    const entries = [...listed.entries].sort((left, right) => comparePaths(left.name, right.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (depth >= SKILL_LIMITS.maxRelativeDepth) {
        traversalLimited = true;
        continue;
      }
      if (output.length >= maxDirectories) {
        handleLimited = true;
        return;
      }
      await visit(join(directory, entry.name), depth + 1);
      if (traversalLimited) return;
    }
  };
  await visit(candidate, 0);
  return Object.freeze({
    paths: Object.freeze(output),
    traversalLimited,
    handleLimited,
  });
}

async function fingerprintTargets(targets: readonly FingerprintTarget[]): Promise<Map<string, string>> {
  const output = new Map<string, string>();
  for (const target of targets) {
    const key = `${target.kind}:${comparablePath(target.path)}`;
    try {
      output.set(key, await fingerprintTarget(target));
    } catch {
      output.set(key, `unreliable:${Date.now()}:${Math.random()}`);
    }
  }
  return output;
}

async function fingerprintTarget(target: FingerprintTarget): Promise<string> {
  const rows: string[] = [];
  const rootStats = await lstat(target.path);
  rows.push(statsRow('', rootStats));
  const maxEntries = target.kind === 'candidate'
    ? SKILL_LIMITS.maxEntriesPerPackage
    : SKILL_LIMITS.maxCandidatesPerRoot;
  const maxDepth = target.kind === 'candidate' ? SKILL_LIMITS.maxRelativeDepth : 1;
  let entryCount = 0;
  let limited = false;
  const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
    const listed = await readBoundedDirectory(directory, maxEntries - entryCount);
    if (listed.truncated) {
      limited = true;
      return;
    }
    entryCount += listed.entries.length;
    const entries = [...listed.entries].sort((left, right) => comparePaths(left.name, right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const stats = await lstat(path);
      rows.push(statsRow(relativePath.normalize('NFC'), stats));
      const entryDepth = depth + 1;
      if (target.kind === 'candidate' && stats.isDirectory() && !stats.isSymbolicLink()) {
        if (entryDepth <= maxDepth) {
          if (entryCount < maxEntries) await visit(path, relativePath, entryDepth);
        } else {
          limited = true;
        }
      }
    }
  };
  await visit(target.path, '', 0);
  if (limited) rows.push('budget-exhausted');
  return rows.join('\n');
}

function statsRow(path: string, stats: Awaited<ReturnType<typeof lstat>>): string {
  const type = stats.isDirectory() ? 'd' : stats.isFile() ? 'f' : stats.isSymbolicLink() ? 'l' : 'o';
  return [path, type, stats.size, stats.mtimeMs, stats.ctimeMs, stats.dev, stats.ino, stats.nlink].join('\0');
}

function fingerprintsEqual(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) if (right.get(key) !== value) return false;
  return true;
}

function deduplicateFingerprintTargets(targets: readonly FingerprintTarget[]): FingerprintTarget[] {
  const byKey = new Map<string, FingerprintTarget>();
  for (const target of targets) {
    const key = `${target.kind}:${comparablePath(target.path)}`;
    if (!byKey.has(key)) byKey.set(key, target);
  }
  return [...byKey.values()];
}

function deduplicatePaths(paths: readonly string[]): string[] {
  const output: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const key = comparablePath(path);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(path);
  }
  return output;
}

function comparablePath(path: string): string {
  const normalized = resolve(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left.normalize('NFC'), 'utf8'), Buffer.from(right.normalize('NFC'), 'utf8'));
}

function normalizeWatcherHandleLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return SKILL_LIMITS.maxWatcherHandles;
  return Math.min(SKILL_LIMITS.maxWatcherHandles, Math.max(0, Math.floor(value)));
}
