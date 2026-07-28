import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SKILL_LIMITS,
  SkillCatalog,
  type SkillWatchBackend,
  type SkillWatchHandle,
  SkillWatcher,
} from '../../../src/app/skills/index.js';
import { createStaticRegistry } from '../../../src/tools/registry.js';
import type { ToolDefinition } from '../../../src/tools/types.js';

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-watcher-'));
  const projectRoot = join(root, 'project');
  const homeDir = join(root, 'home');
  const bundledRoot = join(root, 'bundled');
  await Promise.all([mkdir(projectRoot), mkdir(homeDir), mkdir(bundledRoot)]);
  const catalog = await SkillCatalog.open({
    projectRoot,
    homeDir,
    bundledRoot,
    toolRegistry: createStaticRegistry([readTool()]),
  });
  return { root, projectRoot, homeDir, bundledRoot, catalog };
}

async function writeSkill(directory: string, description: string, valid = true, name = 'sample'): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'SKILL.md'),
    valid
      ? `---
name: ${name}
description: ${description}
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
---
# Sample
`
      : '---\nname: [\n---\nbroken',
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SkillWatcher', { timeout: 30_000 }, () => {
  it('debounces event bursts for 150ms and publishes one complete reload', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await writeSkill(skillDirectory, 'Use sample when the first watcher test is requested.');

    backend.emitAll();
    backend.emitAll();
    backend.emitAll();
    await vi.advanceTimersByTimeAsync(149);
    expect(fixture.catalog.snapshot.generation).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.generation).toBe(2);
    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    expect(watcher.state.reloadCount).toBe(1);
    await watcher.dispose();
  });

  it('finds a newly created root and package by root/nearest-parent polling when all events are lost', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    await writeSkill(
      join(fixture.projectRoot, '.agentcode', 'skills', 'sample'),
      'Use sample when polling must discover a new package.',
    );

    await vi.advanceTimersByTimeAsync(2_000);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    expect(watcher.state.lastTrigger).toBe('poll');
    await watcher.dispose();
  });

  it('publishes polling changes without waiting for the event debounce window', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
      debounceMs: 10_000,
    });
    await writeSkill(
      join(fixture.projectRoot, '.agentcode', 'skills', 'sample'),
      'Use sample when polling publication latency is tested.',
    );

    await vi.advanceTimersByTimeAsync(SKILL_LIMITS.watcherPollingMs);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    expect(watcher.state).toMatchObject({ lastTrigger: 'poll', reloadCount: 1 });
    await watcher.dispose();
  });

  it('reloads again when a package finishes changing between polling scan and fingerprint rebuild', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
    });
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await mkdir(skillDirectory, { recursive: true });
    const reload = fixture.catalog.reload.bind(fixture.catalog);
    let reloadCalls = 0;
    vi.spyOn(fixture.catalog, 'reload').mockImplementation(async () => {
      const snapshot = await reload();
      reloadCalls++;
      if (reloadCalls === 1) {
        await writeSkill(skillDirectory, 'Use sample after a polling reload race.');
      }
      return snapshot;
    });

    try {
      await vi.advanceTimersByTimeAsync(SKILL_LIMITS.watcherPollingMs);
      await watcher.whenIdle();

      expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
      expect(reloadCalls).toBe(2);
      expect(watcher.state).toMatchObject({ lastTrigger: 'poll', reloadCount: 1 });
    } finally {
      await watcher.dispose();
    }
  });

  it('reloads again when a package finishes changing between an event scan and fingerprint rebuild', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await mkdir(skillDirectory, { recursive: true });
    const reload = fixture.catalog.reload.bind(fixture.catalog);
    let reloadCalls = 0;
    vi.spyOn(fixture.catalog, 'reload').mockImplementation(async () => {
      const snapshot = await reload();
      reloadCalls++;
      if (reloadCalls === 1) {
        await writeSkill(skillDirectory, 'Use sample after an event reload race.');
      }
      return snapshot;
    });

    try {
      backend.emitAll();
      await vi.advanceTimersByTimeAsync(SKILL_LIMITS.watcherDebounceMs);
      await watcher.whenIdle();

      expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
      expect(reloadCalls).toBe(2);
      expect(watcher.state).toMatchObject({ lastTrigger: 'event', reloadCount: 1 });
    } finally {
      await watcher.dispose();
    }
  });

  it('quarantines a newly created invalid package through the default poller with all watch events lost', async () => {
    const fixture = await createFixture();
    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
    });
    const startedAt = Date.now();
    await writeSkill(join(fixture.projectRoot, '.agentcode', 'skills', 'recover'), 'ignored', false, 'recover');

    await vi.waitFor(
      () => {
        expect(fixture.catalog.snapshot.quarantined).toEqual([
          expect.objectContaining({
            name: 'recover',
            diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'invalid_yaml' })]),
          }),
        ]);
      },
      { timeout: 5_000, interval: 25 },
    );
    await watcher.whenIdle();

    expect(Date.now() - startedAt).toBeLessThanOrEqual(5_000);
    expect(watcher.state.lastTrigger).toBe('poll');
    await watcher.dispose();
  }, 10_000);

  it('repairs a quarantined candidate by candidate polling with no rename and no watch event', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await writeSkill(skillDirectory, 'ignored', false);
    await fixture.catalog.reload();
    expect(fixture.catalog.snapshot.quarantined).toHaveLength(1);
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });

    await writeSkill(skillDirectory, 'Use sample when a quarantined package is repaired.');
    await vi.advanceTimersByTimeAsync(2_000);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.quarantined).toEqual([]);
    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    await watcher.dispose();
  });

  it('enforces the polling SLA only for a bounded fast rescan fixture', async () => {
    const fixture = await createFixture();
    const recoverDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'recover');
    await writeSkill(recoverDirectory, 'ignored', false, 'recover');
    await fixture.catalog.reload();
    expect(fixture.catalog.snapshot.quarantined).toEqual([
      expect.objectContaining({ name: 'recover' }),
    ]);
    let publishedAt: number | undefined;
    const reloadTimings: Array<{ startedAt: number; completedAt: number }> = [];
    const observedStatuses: string[] = [];
    const reload = fixture.catalog.reload.bind(fixture.catalog);
    vi.spyOn(fixture.catalog, 'reload').mockImplementation(async () => {
      const startedAt = Date.now();
      const snapshot = await reload();
      reloadTimings.push({ startedAt, completedAt: Date.now() });
      return snapshot;
    });
    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
      onPublished: (snapshot, state) => {
        observedStatuses.push(state.status);
        if (snapshot.effectiveByName.has('recover')) publishedAt = Date.now();
      },
    });

    try {
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, SKILL_LIMITS.watcherPollingMs + 25);
      });
      await watcher.whenIdle();
      const writtenAt = Date.now();
      await writeSkill(recoverDirectory, 'Use recover after a bounded polling-only repair.', true, 'recover');
      await waitUntil(
        () => publishedAt !== undefined || observedStatuses.includes('reloading'),
        6_000,
      );

      if (publishedAt !== undefined) {
        expect(reloadTimings).toHaveLength(1);
        const reloadDurationMs = reloadTimings[0]!.completedAt - reloadTimings[0]!.startedAt;
        if (reloadDurationMs <= 350) {
          expect(publishedAt - writtenAt).toBeLessThanOrEqual(2_500);
        } else {
          expect(observedStatuses).toContain('reloading');
        }
      } else {
        expect(observedStatuses).toContain('reloading');
      }
    } finally {
      await watcher.dispose();
    }
  }, 15_000);

  it('publishes reloading while a slow rescan retains the last complete snapshot', async () => {
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const onPublished = vi.fn();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend, onPublished });
    const stableSnapshot = fixture.catalog.snapshot;
    const reloadGate = deferred<void>();
    const reload = fixture.catalog.reload.bind(fixture.catalog);
    vi.spyOn(fixture.catalog, 'reload').mockImplementationOnce(async () => {
      reloadGate.resolve();
      await reloadGate.release;
      return reload();
    });
    const pendingReload = watcher.reload();

    try {
      await reloadGate.entered;
      expect(watcher.state.status).toBe('reloading');
      expect(onPublished).not.toHaveBeenCalled();
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 375);
      });
      expect(onPublished).toHaveBeenLastCalledWith(
        stableSnapshot,
        expect.objectContaining({ status: 'reloading', reloadCount: 0 }),
      );
      reloadGate.unblock();
      await pendingReload;
      expect(watcher.state.status).toBe('ready');
    } finally {
      reloadGate.unblock();
      await pendingReload.catch(() => undefined);
      await watcher.dispose();
    }
  });

  it('serializes manual/event/poll reloads and rebuilds the watch set atomically', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    const skillDirectory = join(fixture.projectRoot, '.agents', 'skills', 'sample');
    await writeSkill(skillDirectory, 'Use sample when manual reload is requested.');

    const manual = watcher.reload();
    backend.emitAll();
    await vi.advanceTimersByTimeAsync(150);
    await manual;
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    expect(watcher.state.maxConcurrentReloads).toBe(1);
    expect(backend.closedCount).toBeGreaterThan(0);
    expect(backend.openCount).toBe(watcher.state.handleCount + backend.closedCount);
    await watcher.dispose();
  });

  it('enters degraded mode above the handle cap while retaining complete polling coverage', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await writeSkill(skillDirectory, 'Use sample when watcher capacity is tested.');
    await mkdir(join(skillDirectory, 'one'));
    await mkdir(join(skillDirectory, 'two'));
    await fixture.catalog.reload();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend, maxHandles: 2 });

    expect(watcher.state.status).toBe('degraded');
    expect(watcher.state.handleCount).toBe(2);
    await writeFile(join(skillDirectory, 'one', 'resource.txt'), 'changed');
    await vi.advanceTimersByTimeAsync(2_000);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();
    expect(watcher.state.reloadCount).toBeGreaterThan(0);
    await watcher.dispose();
  });

  it('keeps every discovered candidate in polling after the watch-handle candidate budget is exceeded', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'agentcode-skill-watcher-candidates-'));
    const candidates = await Promise.all(
      Array.from({ length: SKILL_LIMITS.maxCandidatesPerRoot + 1 }, async (_, index) => {
        const candidate = join(root, `candidate-${String(index).padStart(3, '0')}`);
        await mkdir(candidate);
        return candidate;
      }),
    );
    const catalog = {
      getWatchPlan: () => ({ roots: [root], candidateDirectories: candidates }),
      reload: async () => undefined,
      snapshot: {} as SkillCatalog['snapshot'],
    } as unknown as SkillCatalog;
    const watcher = await SkillWatcher.open({
      catalog,
      backend: new RecordingWatchBackend(),
      maxHandles: 0,
    });

    expect(watcher.state.pollingTargetCount).toBe(candidates.length + 1);
    await watcher.dispose();
  });

  it('normalizes a non-finite handle option to the normative cap', async () => {
    const fixture = await createFixture();
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'sample');
    await writeSkill(skillDirectory, 'Use sample when watcher option bounds are tested.');
    await fixture.catalog.reload();

    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
      maxHandles: Number.NaN,
    });

    expect(watcher.state.status).toBe('ready');
    expect(watcher.state.handleCount).toBeGreaterThan(0);
    expect(watcher.state.handleCount).toBeLessThanOrEqual(SKILL_LIMITS.maxWatcherHandles);
    await watcher.dispose();
  });

  it('bounds deep and wide candidate traversal before opening watch handles', async () => {
    const fixture = await createFixture();
    const deepDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'deep');
    await writeSkill(deepDirectory, 'Use deep when watcher traversal depth is tested.', true, 'deep');
    let nested = deepDirectory;
    for (let depth = 0; depth < SKILL_LIMITS.maxRelativeDepth + 3; depth++) {
      nested = join(nested, `level-${String(depth).padStart(2, '0')}`);
      await mkdir(nested);
    }

    const wideDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'wide');
    await writeSkill(wideDirectory, 'Use wide when watcher traversal entries are tested.', true, 'wide');
    await Promise.all(
      Array.from({ length: SKILL_LIMITS.maxEntriesPerPackage + 2 }, (_, index) =>
        mkdir(join(wideDirectory, `entry-${String(index).padStart(3, '0')}`)),
      ),
    );
    await fixture.catalog.reload();

    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });

    expect(watcher.state.status).toBe('degraded');
    expect(watcher.state.lastError).toContain('traversal limit');
    expect(backend.paths).not.toContain(join(deepDirectory, 'level-00', 'level-01', 'level-02', 'level-03', 'level-04', 'level-05', 'level-06', 'level-07', 'level-08'));
    expect(backend.paths).not.toContain(join(wideDirectory, 'entry-257'));
    await watcher.dispose();
  }, 15_000);

  it('polls resources inside the maximum legal directory depth without degrading', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const skillDirectory = join(fixture.projectRoot, '.agentcode', 'skills', 'max-depth');
    await writeSkill(skillDirectory, 'Use max-depth when the legal traversal boundary is tested.', true, 'max-depth');
    let nested = skillDirectory;
    for (let depth = 0; depth < SKILL_LIMITS.maxRelativeDepth; depth++) {
      nested = join(nested, `level-${String(depth).padStart(2, '0')}`);
      await mkdir(nested);
    }
    const resource = join(nested, 'resource.txt');
    await writeFile(resource, 'before');
    await fixture.catalog.reload();

    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
    });
    expect(watcher.state.status).toBe('ready');

    await writeFile(resource, 'after-with-a-different-size');
    await vi.advanceTimersByTimeAsync(SKILL_LIMITS.watcherPollingMs);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(SKILL_LIMITS.watcherDebounceMs);
    await watcher.whenIdle();

    expect(watcher.state.lastTrigger).toBe('poll');
    expect(watcher.state.reloadCount).toBeGreaterThan(0);
    await watcher.dispose();
  });

  it('keeps the last catalog snapshot when a watch backend fails and supports manual recovery', async () => {
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    backend.failNext = true;
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    expect(watcher.state.status).toBe('degraded');
    expect(fixture.catalog.snapshot.generation).toBe(1);

    await writeSkill(
      join(fixture.projectRoot, '.agentcode', 'skills', 'sample'),
      'Use sample when manual watcher recovery is requested.',
    );
    await watcher.reload();
    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    await watcher.dispose();
  });

  it('keeps the last complete snapshot and degrades when a bundled package becomes invalid', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const bundledDirectory = join(fixture.bundledRoot, 'sample');
    await writeSkill(bundledDirectory, 'Use sample when bundled behavior is requested.');
    await fixture.catalog.reload();
    const stableSnapshot = fixture.catalog.snapshot;
    const backend = new RecordingWatchBackend();
    const onPublished = vi.fn();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend, onPublished });

    await writeSkill(bundledDirectory, 'ignored', false);
    backend.emitAll();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot).toBe(stableSnapshot);
    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    expect(watcher.state.status).toBe('degraded');
    expect(watcher.state).toMatchObject({
      blockAllBundledSkills: true,
      blockedBundledSkillNames: ['sample'],
    });
    expect(onPublished).toHaveBeenLastCalledWith(
      stableSnapshot,
      expect.objectContaining({
        status: 'degraded',
        blockAllBundledSkills: true,
        blockedBundledSkillNames: ['sample'],
      }),
    );

    await writeSkill(bundledDirectory, 'Use sample after the bundled package is repaired.');
    await watcher.reload();
    expect(watcher.state).toMatchObject({
      status: 'ready',
      blockAllBundledSkills: false,
      blockedBundledSkillNames: [],
    });
    await watcher.dispose();
  });

  it('polls an attempted new bundled candidate after fatal reload and discovers its in-place repair', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const watcher = await SkillWatcher.open({
      catalog: fixture.catalog,
      backend: new RecordingWatchBackend(),
    });
    const bundledDirectory = join(fixture.bundledRoot, 'late-bundled');

    await writeSkill(bundledDirectory, 'ignored', false, 'late-bundled');
    await vi.advanceTimersByTimeAsync(2_000);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();
    expect(watcher.state.status).toBe('degraded');
    expect(fixture.catalog.snapshot.effectiveByName.has('late-bundled')).toBe(false);

    await writeSkill(bundledDirectory, 'Use late-bundled after an in-place polling-only repair.', true, 'late-bundled');
    await vi.advanceTimersByTimeAsync(2_000);
    await watcher.whenIdle();
    await vi.advanceTimersByTimeAsync(150);
    await watcher.whenIdle();

    expect(fixture.catalog.snapshot.effectiveByName.has('late-bundled')).toBe(true);
    expect(watcher.state.status).toBe('ready');
    await watcher.dispose();
  });

  it('fails closed across every bundled package when fail-fast validation reports one damaged package', async () => {
    const fixture = await createFixture();
    const alphaDirectory = join(fixture.bundledRoot, 'alpha');
    const betaDirectory = join(fixture.bundledRoot, 'beta');
    await writeSkill(alphaDirectory, 'Use alpha before bundled validation fails.', true, 'alpha');
    await writeSkill(betaDirectory, 'Use beta before bundled validation fails.', true, 'beta');
    await fixture.catalog.reload();
    const stableSnapshot = fixture.catalog.snapshot;
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend: new RecordingWatchBackend() });

    await writeSkill(alphaDirectory, 'ignored', false, 'alpha');
    await writeSkill(betaDirectory, 'ignored', false, 'beta');
    await watcher.reload();

    expect(fixture.catalog.snapshot).toBe(stableSnapshot);
    expect(watcher.state).toMatchObject({
      status: 'degraded',
      blockAllBundledSkills: true,
      blockedBundledSkillNames: ['alpha'],
    });
    await watcher.dispose();
  });

  it('closes every handle and timer and ignores later events after dispose', async () => {
    vi.useFakeTimers();
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend });
    const generation = fixture.catalog.snapshot.generation;

    await watcher.dispose();
    backend.emitAll();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(watcher.state.status).toBe('disposed');
    expect(watcher.state.handleCount).toBe(0);
    expect(backend.openCount).toBe(backend.closedCount);
    expect(fixture.catalog.snapshot.generation).toBe(generation);
  });

  it('waits for one shared dispose while suppressing an in-flight reload publication', async () => {
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const onPublished = vi.fn();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend, onPublished });
    const reloadGate = deferred<void>();
    const originalReload = fixture.catalog.reload.bind(fixture.catalog);
    vi.spyOn(fixture.catalog, 'reload').mockImplementationOnce(async () => {
      reloadGate.resolve();
      await reloadGate.release;
      return originalReload();
    });
    const reload = watcher.reload();
    await reloadGate.entered;

    const firstDispose = watcher.dispose();
    const secondDispose = watcher.dispose();
    reloadGate.unblock();
    await Promise.all([reload, firstDispose, secondDispose]);

    expect(secondDispose).toBe(firstDispose);
    expect(onPublished.mock.calls.every(([, state]) => state.status === 'reloading')).toBe(true);
    expect(watcher.state).toMatchObject({ status: 'disposed', reloadCount: 0, handleCount: 0 });
    expect(backend.openCount).toBe(backend.closedCount);
  });

  it('suppresses publication when dispose begins during watch-plan reconstruction', async () => {
    const fixture = await createFixture();
    const backend = new RecordingWatchBackend();
    const onPublished = vi.fn();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog, backend, onPublished });
    let dispose: Promise<void> | undefined;
    backend.onWatch = () => {
      backend.onWatch = undefined;
      dispose = watcher.dispose();
    };

    await watcher.reload();
    await dispose;

    expect(onPublished.mock.calls.every(([, state]) => state.status === 'reloading')).toBe(true);
    expect(watcher.state).toMatchObject({ status: 'disposed', handleCount: 0, pollingTargetCount: 0 });
    expect(backend.openCount).toBe(backend.closedCount);
  });

  it('observes a real Node fs backend change and disposes without a pending handle', async () => {
    const fixture = await createFixture();
    const watcher = await SkillWatcher.open({ catalog: fixture.catalog });
    await writeSkill(
      join(fixture.projectRoot, '.agentcode', 'skills', 'sample'),
      'Use sample when the real Node watcher sees a package.',
    );

    await waitUntil(() => fixture.catalog.snapshot.effectiveByName.has('sample'), 3_500);
    expect(fixture.catalog.snapshot.effectiveByName.has('sample')).toBe(true);
    await watcher.dispose();
    expect(watcher.state).toMatchObject({ status: 'disposed', handleCount: 0 });
  }, 6_000);
});

class RecordingWatchBackend implements SkillWatchBackend {
  readonly callbacks = new Set<() => void>();
  readonly paths: string[] = [];
  openCount = 0;
  closedCount = 0;
  failNext = false;
  onWatch: (() => void) | undefined;

  watch(path: string, onChange: () => void, onError: (error: Error) => void): SkillWatchHandle {
    if (this.failNext) {
      this.failNext = false;
      onError(new Error('injected watch failure'));
      throw new Error('injected watch failure');
    }
    this.openCount++;
    this.paths.push(path);
    this.onWatch?.();
    this.callbacks.add(onChange);
    let closed = false;
    return {
      close: () => {
        if (closed) return;
        closed = true;
        this.closedCount++;
        this.callbacks.delete(onChange);
      },
    };
  }

  emitAll(): void {
    for (const callback of [...this.callbacks]) callback();
  }
}

function readTool(): ToolDefinition {
  return {
    name: 'read_file',
    description: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    risk: 'read',
    validate: (value) => ({ ok: true, value }),
    execute: async () => ({
      ok: true,
      toolName: 'read_file',
      data: null,
      meta: { durationMs: 0, timedOut: false },
    }),
  };
}

function deferred<T>(): {
  entered: Promise<void>;
  release: Promise<T>;
  resolve: () => void;
  unblock: (value?: T) => void;
} {
  let resolveEntered!: () => void;
  let resolveRelease!: (value: T) => void;
  return {
    entered: new Promise<void>((resolve) => {
      resolveEntered = resolve;
    }),
    release: new Promise<T>((resolve) => {
      resolveRelease = resolve;
    }),
    resolve: () => resolveEntered(),
    unblock: (value?: T) => resolveRelease(value as T),
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}
