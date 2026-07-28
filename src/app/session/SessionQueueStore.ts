import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  type FileHandle,
  open,
  readdir,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { AgentCodeError } from '../../shared/errors.js';
import { createId, type IdGenerator } from '../../shared/ids.js';
import {
  ensurePrivateDirectory,
  findSafeDirectory,
  readSafeFile,
  type SafeReadResult,
} from '../../shared/safeFs.js';
import type { AgentMode } from '../runtime/types.js';

const QUEUE_FILE_MODE = 0o600;
const QUEUE_DIRECTORY_MODE = 0o700;
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const MAX_MUTATION_HISTORY_ENTRIES = 32;
const GENERATION_WIDTH = 20;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/u;
const CANONICAL_GENERATION_FILE_PATTERN = /^(\d{20})-([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/u;
const GENERATION_PREFIX_PATTERN = /^(\d+)-/u;

export type SessionQueueItemStatus = 'queued' | 'running';
export type QueueCommitStatus = 'committed' | 'not_committed' | 'uncertain';
export type SessionQueueStoreState = 'ready' | 'queue_io_uncertain';

export interface SessionQueuePromptPayload {
  readonly kind: 'prompt';
  readonly text: string;
}

export interface SessionQueueSkillPayload {
  readonly kind: 'skill';
  readonly name: string;
  readonly sourceId: string;
  readonly rawArguments: string;
  readonly argv: readonly string[];
}

export type SessionQueuePayload = SessionQueuePromptPayload | SessionQueueSkillPayload;

export interface SessionQueueItem {
  readonly queueItemId: string;
  /** Compatibility alias for command/audit consumers. */
  readonly id: string;
  readonly createdAt: string;
  /** Compatibility timestamp derived from createdAt. */
  readonly enqueuedAt: number;
  readonly agentMode: string;
  readonly status: SessionQueueItemStatus;
  readonly payload: SessionQueuePayload;
  readonly interrupted?: true;
}

export interface SessionQueueDiagnostic {
  readonly code: 'interrupted' | 'cleanup_failed' | 'queue_io_uncertain';
  readonly message: string;
  readonly queueItemId?: string;
}

export interface SessionQueueSnapshot {
  readonly sessionId: string;
  /** Compatibility alias for generation-based optimistic concurrency. */
  readonly version: number;
  readonly generation: number;
  readonly paused: boolean;
  readonly restored: boolean;
  readonly state: SessionQueueStoreState;
  readonly fault?: 'queue_io_uncertain';
  readonly diagnostics: readonly SessionQueueDiagnostic[];
  readonly items: readonly SessionQueueItem[];
}

interface PersistedQueueItemV2 {
  readonly queueItemId: string;
  readonly createdAt: string;
  readonly agentMode: string;
  readonly status: SessionQueueItemStatus;
  readonly payload: SessionQueuePayload;
  readonly interrupted?: true;
}

type QueueMutationOperation =
  | 'add'
  | 'start_next'
  | 'complete'
  | 'fail'
  | 'pause'
  | 'resume'
  | 'remove'
  | 'clear'
  | 'legacy';

interface PersistedQueueMutationHistoryEntry {
  readonly mutationId: string;
  readonly operation: QueueMutationOperation;
  readonly intentHash: string;
  readonly resultGeneration: number;
  readonly queueItemId?: string;
  readonly resultItem?: PersistedQueueItemV2;
}

interface QueueStateWithoutChecksum {
  readonly schemaVersion: 2;
  readonly generation: number;
  readonly mutationId: string;
  readonly paused: boolean;
  readonly items: readonly PersistedQueueItemV2[];
  readonly mutationHistory?: readonly PersistedQueueMutationHistoryEntry[];
}

interface PersistedQueueStateV2 extends QueueStateWithoutChecksum {
  readonly checksum: string;
}

interface RuntimeQueueState {
  readonly generation: number;
  readonly mutationId: string;
  readonly paused: boolean;
  readonly items: readonly PersistedQueueItemV2[];
  readonly mutationHistory: readonly PersistedQueueMutationHistoryEntry[];
}

interface ValidGeneration {
  readonly generation: number;
  readonly mutationId: string;
  readonly filePath: string;
  readonly state: PersistedQueueStateV2;
  readonly serialized: string;
}

type QueueBaseline =
  | { readonly kind: 'empty' }
  | { readonly kind: 'legacy'; readonly filePath: string; readonly serialized: string }
  | { readonly kind: 'v2'; readonly generation: ValidGeneration };

interface GenerationScan {
  readonly maxSeenGeneration: number;
  readonly entriesByGeneration: ReadonlyMap<number, readonly string[]>;
  readonly valid: readonly ValidGeneration[];
  readonly duplicateGenerations: readonly number[];
}

interface PendingMutation {
  readonly mutationId: string;
  readonly generation: number;
  readonly filePath: string;
  readonly serialized: string;
  readonly state: PersistedQueueStateV2;
  readonly baseline: QueueBaseline;
}

export interface QueueMutationIdentity {
  readonly mutationId?: string;
}

export interface QueueAddIdentity extends QueueMutationIdentity {
  readonly queueItemId?: string;
}

export interface QueueMutationResult {
  readonly mutationId: string;
  readonly status: QueueCommitStatus;
  readonly generation?: number;
  readonly queueItemId?: string;
  readonly item?: SessionQueueItem;
}

export interface QueueAcceptance extends QueueMutationResult {
  readonly accepted: boolean;
  readonly queueItemId: string;
}

export interface QueueCommitResult {
  readonly status: QueueCommitStatus;
}

export interface SessionQueueFileIo {
  ensureDirectory(root: string, directory: string, mode: number): Promise<string>;
  listFileNames(directory: string): Promise<readonly string[]>;
  openExclusive(filePath: string, mode: number): Promise<FileHandle>;
  write(
    handle: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesWritten: number }>;
  sync(handle: FileHandle): Promise<void>;
  close(handle: FileHandle): Promise<void>;
  syncDirectory(directory: string): Promise<void>;
  read(root: string, filePath: string, maxBytes: number): Promise<SafeReadResult | undefined>;
  syncPath(filePath: string): Promise<void>;
  removeFile(filePath: string): Promise<void>;
}

export interface SessionQueueStoreOptions {
  readonly storageRoot: string;
  readonly sessionId: string;
  /** Legacy v1 path. Kept injectable for migration fixtures. */
  readonly filePath?: string;
  readonly queueDirectory?: string;
  readonly now?: () => number;
  readonly createId?: IdGenerator;
  readonly io?: Partial<SessionQueueFileIo>;
}

export class QueueIoUncertainError extends AgentCodeError {
  readonly code = 'queue_io_uncertain';

  constructor() {
    super({
      code: 'queue_io_uncertain',
      message: 'Session Queue is frozen in queue_io_uncertain state.',
      retryable: false,
    });
    this.name = 'QueueIoUncertainError';
  }
}

export class SessionQueueStore {
  readonly filePath: string;
  readonly queueDirectory: string;

  private readonly io: SessionQueueFileIo;
  private readonly createId: IdGenerator;
  private readonly now: () => number;
  private currentState: SessionQueueStoreState;
  private logicalState: RuntimeQueueState;
  private baseline: QueueBaseline;
  private restored: boolean;
  private maxSeenGeneration: number;
  private pendingMutation: PendingMutation | undefined;
  private pending: Promise<void> = Promise.resolve();
  private readonly committedMutations = new Map<string, PersistedQueueMutationHistoryEntry>();
  private readonly attemptedMutationIntents = new Map<
    string,
    { readonly operation: QueueMutationOperation; readonly intentHash: string }
  >();
  private readonly addIntents = new Map<string, PersistedQueueItemV2>();
  private readonly diagnostics: SessionQueueDiagnostic[] = [];

  private constructor(
    private readonly options: SessionQueueStoreOptions,
    input: {
      readonly io: SessionQueueFileIo;
      readonly filePath: string;
      readonly queueDirectory: string;
      readonly state: RuntimeQueueState;
      readonly baseline: QueueBaseline;
      readonly restored: boolean;
      readonly maxSeenGeneration: number;
      readonly fault?: string;
      readonly valid: readonly ValidGeneration[];
    },
  ) {
    this.io = input.io;
    this.filePath = input.filePath;
    this.queueDirectory = input.queueDirectory;
    this.createId = options.createId ?? createId;
    this.now = options.now ?? Date.now;
    this.logicalState = mergeObservedMutationHistory(input.state, input.valid);
    this.baseline = input.baseline;
    this.restored = input.restored;
    this.maxSeenGeneration = input.maxSeenGeneration;
    this.currentState = input.fault === undefined ? 'ready' : 'queue_io_uncertain';
    this.rebuildCommittedMutations();
    if (input.fault !== undefined) {
      this.diagnostics.push({ code: 'queue_io_uncertain', message: input.fault });
    }
    if (this.logicalState.items.length > 0 && input.restored) {
      this.pauseRecoveredItems();
    }
  }

  static async open(options: SessionQueueStoreOptions): Promise<SessionQueueStore> {
    assertSessionId(options.sessionId);
    const root = resolve(options.storageRoot);
    const filePath = options.filePath ?? defaultQueuePath(root, options.sessionId);
    const queueDirectory = options.queueDirectory ?? defaultQueueDirectory(filePath);
    const io = createFileIo(options.io);
    const canonicalDirectory = await io.ensureDirectory(root, queueDirectory, QUEUE_DIRECTORY_MODE);

    let scan: GenerationScan;
    let fault: string | undefined;
    try {
      scan = await scanGenerations(io, root, canonicalDirectory);
      if (scan.duplicateGenerations.length > 0) {
        fault = `Queue contains conflicting files for generation ${scan.duplicateGenerations[0]}.`;
      }
    } catch (error) {
      scan = emptyScan();
      fault = `Queue generation scan failed: ${errorMessage(error)}`;
    }

    const latest = [...scan.valid].sort((left, right) => right.generation - left.generation)[0];
    let state: RuntimeQueueState;
    let baseline: QueueBaseline;
    let restored = false;
    if (latest !== undefined) {
      state = runtimeState(latest.state);
      baseline = { kind: 'v2', generation: latest };
      restored = true;
    } else {
      const legacy = await readLegacy(io, root, filePath, options.sessionId);
      if (legacy === undefined) {
        state = emptyState();
        baseline = { kind: 'empty' };
        restored = scan.maxSeenGeneration > 0;
      } else {
        state = legacy.state;
        baseline = { kind: 'legacy', filePath, serialized: legacy.serialized };
        restored = true;
      }
    }

    return new SessionQueueStore(options, {
      io,
      filePath,
      queueDirectory: canonicalDirectory,
      state,
      baseline,
      restored,
      maxSeenGeneration: scan.maxSeenGeneration,
      ...(fault === undefined ? {} : { fault }),
      valid: scan.valid,
    });
  }

  get state(): SessionQueueStoreState {
    return this.currentState;
  }

  assertReady(): void {
    if (this.currentState !== 'ready') throw new QueueIoUncertainError();
  }

  snapshot(): SessionQueueSnapshot {
    const frozen = this.currentState !== 'ready';
    return {
      sessionId: this.options.sessionId,
      version: this.logicalState.generation,
      generation: this.logicalState.generation,
      paused: frozen || this.logicalState.paused,
      restored: this.restored,
      state: this.currentState,
      ...(frozen ? { fault: 'queue_io_uncertain' as const } : {}),
      diagnostics: this.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      items: this.logicalState.items.map((item) => this.publicItem(item)),
    };
  }

  add(text: string, agentMode: AgentMode, identity: QueueAddIdentity = {}): Promise<QueueAcceptance> {
    const normalized = text.trim();
    if (normalized.length === 0) return Promise.reject(new Error('Queue item text must not be empty.'));
    return this.addPayload({ kind: 'prompt', text: normalized }, agentMode, identity);
  }

  addSkill(
    payload: SessionQueueSkillPayload,
    agentMode: AgentMode,
    identity: QueueAddIdentity = {},
  ): Promise<QueueAcceptance> {
    assertPayload(payload);
    return this.addPayload(payload, agentMode, identity);
  }

  startNext(identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'start_next', {}, () => {
      if (this.logicalState.paused || this.logicalState.items.some((item) => item.status === 'running')) {
        return unchanged();
      }
      const index = this.logicalState.items.findIndex((item) => item.status === 'queued');
      if (index < 0) return unchanged();
      const items = this.logicalState.items.map((item, itemIndex) =>
        itemIndex === index ? { ...item, status: 'running' as const } : item,
      );
      return changed({ ...this.logicalState, items }, items[index]);
    });
  }

  complete(queueItemId: string, identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    assertId(queueItemId, 'queueItemId');
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'complete', { queueItemId }, () => {
      const item = this.logicalState.items.find((candidate) => candidate.queueItemId === queueItemId);
      if (item === undefined) return unchanged();
      return changed({
        ...this.logicalState,
        items: this.logicalState.items.filter((candidate) => candidate.queueItemId !== queueItemId),
      }, item);
    });
  }

  fail(queueItemId: string, identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    assertId(queueItemId, 'queueItemId');
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'fail', { queueItemId }, () => {
      const index = this.logicalState.items.findIndex((candidate) => candidate.queueItemId === queueItemId);
      const item = this.logicalState.items[index];
      if (item === undefined) return unchanged();
      const items = this.logicalState.items.map((candidate, itemIndex) =>
        itemIndex === index
          ? { ...candidate, status: 'queued' as const, interrupted: true as const }
          : candidate,
      );
      return changed({ ...this.logicalState, items, paused: true }, items[index]);
    });
  }

  pause(identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'pause', {}, () =>
      this.logicalState.paused
        ? unchanged()
        : changed({ ...this.logicalState, paused: true }),
    );
  }

  resume(identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'resume', {}, () =>
      !this.logicalState.paused
        ? unchanged()
        : changed({ ...this.logicalState, paused: false }),
    );
  }

  remove(index: number, identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    if (!Number.isSafeInteger(index) || index < 1) throw new RangeError('Queue index must be a positive integer.');
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'remove', { index }, () => {
      const item = this.logicalState.items[index - 1];
      if (item === undefined) return unchanged();
      if (item.status === 'running') throw new Error('Cannot remove a running Queue item.');
      return changed({
        ...this.logicalState,
        items: this.logicalState.items.filter((_, itemIndex) => itemIndex !== index - 1),
      }, item);
    });
  }

  clear(identity: QueueMutationIdentity = {}): Promise<QueueMutationResult> {
    const mutationId = this.resolveMutationId(identity.mutationId);
    return this.mutate(mutationId, 'clear', {}, () => {
      if (this.logicalState.items.some((item) => item.status === 'running')) {
        throw new Error('Cannot clear Queue while an item is running.');
      }
      if (this.logicalState.items.length === 0 && !this.logicalState.paused) return unchanged();
      return changed({ ...this.logicalState, items: [], paused: false });
    });
  }

  reconcile(): Promise<QueueCommitResult> {
    return this.serialize(async () => {
      if (this.pendingMutation !== undefined) {
        return { status: await this.reconcilePending(this.pendingMutation) };
      }
      try {
        const scan = await scanGenerations(this.io, resolve(this.options.storageRoot), this.queueDirectory);
        this.maxSeenGeneration = Math.max(this.maxSeenGeneration, scan.maxSeenGeneration);
        if (scan.duplicateGenerations.length > 0) {
          this.markUncertain(`Queue contains conflicting files for generation ${scan.duplicateGenerations[0]}.`);
          return { status: 'uncertain' };
        }
        const latest = [...scan.valid].sort((left, right) => right.generation - left.generation)[0];
        if (latest !== undefined) {
          await this.io.syncPath(latest.filePath);
          this.publishGeneration(latest, true, scan.valid);
        } else {
          const legacy = await readLegacy(this.io, resolve(this.options.storageRoot), this.filePath, this.options.sessionId);
          if (legacy === undefined) {
            this.logicalState = emptyState();
            this.baseline = { kind: 'empty' };
            this.rebuildCommittedMutations();
          } else {
            await this.io.syncPath(this.filePath);
            this.logicalState = legacy.state;
            this.baseline = { kind: 'legacy', filePath: this.filePath, serialized: legacy.serialized };
            this.rebuildCommittedMutations();
          }
        }
        this.clearFault();
        return { status: 'committed' };
      } catch (error) {
        this.markUncertain(`Queue reconciliation failed: ${errorMessage(error)}`);
        return { status: 'uncertain' };
      }
    });
  }

  private async addPayload(
    payload: SessionQueuePayload,
    agentMode: AgentMode,
    identity: QueueAddIdentity,
  ): Promise<QueueAcceptance> {
    assertPayload(payload);
    const mutationId = this.resolveMutationId(identity.mutationId);
    const queueItemId = identity.queueItemId ?? this.createId('queue_item');
    assertId(queueItemId, 'queueItemId');
    const existingIntent = this.addIntents.get(mutationId);
    if (
      existingIntent !== undefined &&
      (
        existingIntent.queueItemId !== queueItemId ||
        existingIntent.agentMode !== agentMode ||
        !payloadsEqual(existingIntent.payload, payload)
      )
    ) {
      throw new Error(`Queue mutation identity conflict: ${mutationId}`);
    }
    const intent = existingIntent ?? {
      queueItemId,
      createdAt: new Date(this.now()).toISOString(),
      agentMode,
      status: 'queued' as const,
      payload: clonePayload(payload),
    };
    this.addIntents.set(mutationId, intent);
    return this.mutate(mutationId, 'add', {
      queueItemId,
      agentMode,
      payload: clonePayload(payload),
    }, () => {
      const existing = this.logicalState.items.find((item) => item.queueItemId === queueItemId);
      if (existing !== undefined) {
        if (existing.agentMode !== agentMode || !payloadsEqual(existing.payload, payload)) {
          throw new Error(`Queue item identity conflict: ${queueItemId}`);
        }
        return unchanged(existing);
      }
      const item = clonePersistedItem(intent);
      return changed({ ...this.logicalState, items: [...this.logicalState.items, item] }, item);
    }).then((result) => ({
      ...result,
      accepted: result.status === 'committed',
      queueItemId,
    }));
  }

  private resolveMutationId(value: string | undefined): string {
    const mutationId = value ?? this.createId('queue_mutation');
    assertId(mutationId, 'mutationId');
    return mutationId;
  }

  private mutate(
    mutationId: string,
    operation: Exclude<QueueMutationOperation, 'legacy'>,
    intent: unknown,
    transition: () => QueueTransition,
  ): Promise<QueueMutationResult> {
    return this.serialize(async () => {
      if (this.currentState !== 'ready') return { mutationId, status: 'uncertain' };
      const intentHash = mutationIntentHash(operation, intent);
      const attempted = this.attemptedMutationIntents.get(mutationId);
      if (
        attempted !== undefined &&
        (attempted.operation !== operation || attempted.intentHash !== intentHash)
      ) {
        throw new Error(`Queue mutation identity conflict: ${mutationId}`);
      }
      const committed = this.committedMutations.get(mutationId);
      if (committed !== undefined) {
        if (
          committed.operation === 'legacy' ||
          committed.operation !== operation ||
          committed.intentHash !== intentHash
        ) {
          throw new Error(`Queue mutation identity conflict: ${mutationId}`);
        }
        return mutationResultFromHistory(committed, this.logicalState.items, (item) => this.publicItem(item));
      }
      this.attemptedMutationIntents.set(mutationId, { operation, intentHash });

      const next = transition();
      const generation = this.nextGeneration();
      const resultItem = next.item === undefined ? undefined : clonePersistedItem(next.item);
      const historyEntry: PersistedQueueMutationHistoryEntry = {
        mutationId,
        operation,
        intentHash,
        resultGeneration: generation,
        ...(resultItem === undefined ? {} : { queueItemId: resultItem.queueItemId }),
      };
      const transitioned = next.changed ? next.state : this.logicalState;
      const state = createPersistedState({
        generation,
        mutationId,
        paused: transitioned.paused,
        items: transitioned.items,
        mutationHistory: compactMutationHistory(
          [...this.logicalState.mutationHistory, historyEntry],
          transitioned.items,
        ),
      });
      const serialized = serializePersistedState(state);
      assertQueueSize(serialized, generationFilePath(this.queueDirectory, generation, mutationId));
      const filePath = generationFilePath(this.queueDirectory, generation, mutationId);
      const pending: PendingMutation = {
        mutationId,
        generation,
        filePath,
        serialized,
        state,
        baseline: this.baseline,
      };
      this.pendingMutation = pending;
      this.maxSeenGeneration = generation;
      const status = await this.commitMutation(pending);
      const result: QueueMutationResult = {
        mutationId,
        status,
        generation,
        ...(resultItem === undefined
          ? {}
          : { item: this.publicItem(resultItem), queueItemId: resultItem.queueItemId }),
      };
      return result;
    });
  }

  private async commitMutation(pending: PendingMutation): Promise<QueueCommitStatus> {
    let handle: FileHandle | undefined;
    try {
      handle = await this.io.openExclusive(pending.filePath, QUEUE_FILE_MODE);
      await writeAll(this.io, handle, Buffer.from(pending.serialized, 'utf8'));
      await this.io.sync(handle);
      await this.io.close(handle);
      handle = undefined;
      await this.io.syncDirectory(this.queueDirectory);
      const scan = await scanGenerations(
        this.io,
        resolve(this.options.storageRoot),
        this.queueDirectory,
      );
      this.maxSeenGeneration = Math.max(this.maxSeenGeneration, scan.maxSeenGeneration);
      if (scan.duplicateGenerations.length > 0) {
        throw new Error(`Queue contains conflicting files for generation ${scan.duplicateGenerations[0]}.`);
      }
      const targetEntries = scan.entriesByGeneration.get(pending.generation) ?? [];
      const target = scan.valid.find((generation) => generation.generation === pending.generation);
      const highestValid = [...scan.valid].sort((left, right) => right.generation - left.generation)[0];
      if (
        target === undefined ||
        targetEntries.length !== 1 ||
        highestValid?.generation !== target.generation ||
        !generationMatchesPending(target, pending)
      ) {
        throw new Error('Queue generation set did not match the pending mutation.');
      }
      await this.io.syncPath(target.filePath);
      this.publishGeneration(target, false, scan.valid);
      this.pendingMutation = undefined;
      this.clearFault();
      await this.cleanupAfterCommit();
      return 'committed';
    } catch (error) {
      if (handle !== undefined) await this.io.close(handle).catch(() => undefined);
      this.markUncertain(`Queue mutation ${pending.mutationId} requires reconciliation: ${errorMessage(error)}`);
      return this.reconcilePending(pending);
    }
  }

  private async reconcilePending(pending: PendingMutation): Promise<QueueCommitStatus> {
    try {
      const root = resolve(this.options.storageRoot);
      const scan = await scanGenerations(this.io, root, this.queueDirectory);
      this.maxSeenGeneration = Math.max(this.maxSeenGeneration, scan.maxSeenGeneration);
      if (scan.duplicateGenerations.length > 0) return this.keepUncertain();

      const targetEntries = scan.entriesByGeneration.get(pending.generation) ?? [];
      const target = scan.valid.find((generation) => generation.generation === pending.generation);
      const highestValid = [...scan.valid].sort((left, right) => right.generation - left.generation)[0];
      if (target !== undefined) {
        if (
          targetEntries.length !== 1 ||
          highestValid?.generation !== target.generation ||
          !generationMatchesPending(target, pending)
        ) {
          return this.keepUncertain();
        }
        await this.io.syncPath(target.filePath);
        this.publishGeneration(target, false);
        this.pendingMutation = undefined;
        this.clearFault();
        await this.cleanupAfterCommit();
        return 'committed';
      }

      if (!(await this.baselineStillValid(pending.baseline, scan))) return this.keepUncertain();
      this.pendingMutation = undefined;
      this.clearFault();
      return 'not_committed';
    } catch {
      return this.keepUncertain();
    }
  }

  private async baselineStillValid(baseline: QueueBaseline, scan: GenerationScan): Promise<boolean> {
    const laterValid = scan.valid.some((generation) => generation.generation > baselineGeneration(baseline));
    if (laterValid) return false;
    if (baseline.kind === 'empty') return true;
    if (baseline.kind === 'legacy') {
      const read = await this.io.read(resolve(this.options.storageRoot), baseline.filePath, MAX_QUEUE_BYTES + 1);
      if (read === undefined || read.truncated || read.buffer.toString('utf8') !== baseline.serialized) return false;
      await this.io.syncPath(baseline.filePath);
      return true;
    }
    const current = scan.valid.find((generation) => generation.generation === baseline.generation.generation);
    if (current === undefined || current.serialized !== baseline.generation.serialized) return false;
    await this.io.syncPath(current.filePath);
    return true;
  }

  private publishGeneration(
    generation: ValidGeneration,
    fromRecovery: boolean,
    observedGenerations: readonly ValidGeneration[] = [generation],
  ): void {
    this.logicalState = mergeObservedMutationHistory(
      runtimeState(generation.state),
      observedGenerations,
    );
    if (fromRecovery && this.logicalState.items.length > 0) {
      this.pauseRecoveredItems();
    }
    this.baseline = { kind: 'v2', generation };
    this.restored ||= fromRecovery;
    this.maxSeenGeneration = Math.max(this.maxSeenGeneration, generation.generation);
    this.rebuildCommittedMutations();
    this.attemptedMutationIntents.delete(generation.mutationId);
  }

  private rebuildCommittedMutations(): void {
    this.committedMutations.clear();
    for (const entry of this.logicalState.mutationHistory) {
      this.committedMutations.set(entry.mutationId, cloneMutationHistoryEntry(entry));
    }
  }

  private async cleanupAfterCommit(): Promise<void> {
    try {
      if (this.baseline.kind === 'v2') {
        await this.io.removeFile(this.filePath).catch((error) => {
          if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
        });
      }
      const scan = await scanGenerations(this.io, resolve(this.options.storageRoot), this.queueDirectory);
      if (scan.duplicateGenerations.length > 0) return;
      const keep = new Set(
        [...scan.valid]
          .sort((left, right) => right.generation - left.generation)
          .slice(0, 2)
          .map((generation) => generation.filePath),
      );
      for (const generation of scan.valid) {
        if (!keep.has(generation.filePath)) await this.io.removeFile(generation.filePath);
      }
    } catch (error) {
      this.diagnostics.push({
        code: 'cleanup_failed',
        message: `Queue generation cleanup failed: ${errorMessage(error)}`,
      });
    }
  }

  private publicItem(item: PersistedQueueItemV2): SessionQueueItem {
    return {
      queueItemId: item.queueItemId,
      id: item.queueItemId,
      createdAt: item.createdAt,
      enqueuedAt: Date.parse(item.createdAt),
      agentMode: item.agentMode,
      status: item.status,
      payload: clonePayload(item.payload),
      ...(item.interrupted === true ? { interrupted: true as const } : {}),
    };
  }

  private pauseRecoveredItems(): void {
    for (const item of this.logicalState.items) {
      if (item.status !== 'running' && item.interrupted !== true) continue;
      if (!this.diagnostics.some(
        (diagnostic) => diagnostic.code === 'interrupted' && diagnostic.queueItemId === item.queueItemId,
      )) {
        this.diagnostics.push({
          code: 'interrupted',
          message: `Queue item ${item.queueItemId} was interrupted and must be resumed explicitly.`,
          queueItemId: item.queueItemId,
        });
      }
    }
    this.logicalState = {
      ...this.logicalState,
      paused: true,
      items: this.logicalState.items.map((item) =>
        item.status === 'running'
          ? { ...item, status: 'queued' as const, interrupted: true as const }
          : item,
      ),
    };
  }

  private nextGeneration(): number {
    const next = this.maxSeenGeneration + 1;
    if (!Number.isSafeInteger(next) || next <= 0) throw new RangeError('Queue generation space is exhausted.');
    return next;
  }

  private keepUncertain(): QueueCommitStatus {
    this.currentState = 'queue_io_uncertain';
    return 'uncertain';
  }

  private markUncertain(message: string): void {
    this.currentState = 'queue_io_uncertain';
    this.diagnostics.push({ code: 'queue_io_uncertain', message });
  }

  private clearFault(): void {
    this.currentState = 'ready';
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

interface QueueTransitionChanged {
  readonly changed: true;
  readonly state: RuntimeQueueState;
  readonly item?: PersistedQueueItemV2;
}

interface QueueTransitionUnchanged {
  readonly changed: false;
  readonly item?: PersistedQueueItemV2;
}

type QueueTransition = QueueTransitionChanged | QueueTransitionUnchanged;

function changed(state: RuntimeQueueState, item?: PersistedQueueItemV2): QueueTransitionChanged {
  return { changed: true, state, ...(item === undefined ? {} : { item }) };
}

function unchanged(item?: PersistedQueueItemV2): QueueTransitionUnchanged {
  return { changed: false, ...(item === undefined ? {} : { item }) };
}

function createFileIo(overrides: Partial<SessionQueueFileIo> | undefined): SessionQueueFileIo {
  return {
    ensureDirectory: overrides?.ensureDirectory ?? ensurePrivateDirectory,
    listFileNames: overrides?.listFileNames ?? (async (directory) =>
      (await readdir(directory, { withFileTypes: true })).map((entry) => entry.name)),
    openExclusive: overrides?.openExclusive ?? ((filePath, mode) =>
      open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), mode)),
    write: overrides?.write ?? ((handle, buffer, offset, length, position) =>
      handle.write(buffer, offset, length, position)),
    sync: overrides?.sync ?? ((handle) => handle.sync()),
    close: overrides?.close ?? ((handle) => handle.close()),
    syncDirectory: overrides?.syncDirectory ?? syncDirectory,
    read: overrides?.read ?? readSafeFile,
    syncPath: overrides?.syncPath ?? syncPath,
    removeFile: overrides?.removeFile ?? ((filePath) => rm(filePath, { force: true })),
  };
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncPath(filePath: string): Promise<void> {
  const handle = await open(filePath, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAll(io: SessionQueueFileIo, handle: FileHandle, body: Buffer): Promise<void> {
  let offset = 0;
  while (offset < body.length) {
    const result = await io.write(handle, body, offset, body.length - offset, offset);
    if (result.bytesWritten <= 0) throw new Error('Queue generation write made no progress.');
    offset += result.bytesWritten;
  }
}

async function scanGenerations(
  io: SessionQueueFileIo,
  root: string,
  directory: string,
): Promise<GenerationScan> {
  const safeDirectory = await findSafeDirectory(root, directory);
  if (safeDirectory === undefined) return emptyScan();
  const names = await io.listFileNames(safeDirectory);
  let maxSeenGeneration = 0;
  const entriesByGeneration = new Map<number, string[]>();
  const candidates: Array<{ generation: number; mutationId: string; filePath: string }> = [];

  for (const name of names) {
    const prefix = GENERATION_PREFIX_PATTERN.exec(name);
    if (prefix !== null) {
      const value = Number(prefix[1]);
      if (Number.isSafeInteger(value) && value >= 0) maxSeenGeneration = Math.max(maxSeenGeneration, value);
    }
    const match = CANONICAL_GENERATION_FILE_PATTERN.exec(name);
    if (match === null) continue;
    const generation = Number(match[1]);
    if (!Number.isSafeInteger(generation) || generation <= 0) continue;
    const mutationId = match[2]!;
    const filePath = join(safeDirectory, name);
    const group = entriesByGeneration.get(generation) ?? [];
    group.push(filePath);
    entriesByGeneration.set(generation, group);
    candidates.push({ generation, mutationId, filePath });
  }

  const valid: ValidGeneration[] = [];
  for (const candidate of candidates) {
    const generation = await readGeneration(io, root, candidate.filePath);
    if (
      generation !== undefined &&
      generation.generation === candidate.generation &&
      generation.mutationId === candidate.mutationId
    ) {
      valid.push(generation);
    }
  }
  const duplicateGenerations = [...entriesByGeneration.entries()]
    .filter(([, entries]) => entries.length > 1)
    .map(([generation]) => generation)
    .sort((left, right) => left - right);
  return {
    maxSeenGeneration,
    entriesByGeneration,
    valid,
    duplicateGenerations,
  };
}

async function readGeneration(
  io: SessionQueueFileIo,
  root: string,
  filePath: string,
): Promise<ValidGeneration | undefined> {
  const read = await io.read(root, filePath, MAX_QUEUE_BYTES + 1);
  if (read === undefined || read.truncated) return undefined;
  const serialized = read.buffer.toString('utf8');
  const state = parsePersistedState(serialized);
  if (state === undefined) return undefined;
  return {
    generation: state.generation,
    mutationId: state.mutationId,
    filePath,
    state,
    serialized,
  };
}

function emptyScan(): GenerationScan {
  return {
    maxSeenGeneration: 0,
    entriesByGeneration: new Map(),
    valid: [],
    duplicateGenerations: [],
  };
}

function createPersistedState(input: Omit<QueueStateWithoutChecksum, 'schemaVersion'>): PersistedQueueStateV2 {
  const withoutChecksum: QueueStateWithoutChecksum = {
    schemaVersion: 2,
    generation: input.generation,
    mutationId: input.mutationId,
    paused: input.paused,
    items: input.items.map(clonePersistedItem),
    mutationHistory: (input.mutationHistory ?? []).map(cloneMutationHistoryEntry),
  };
  return { ...withoutChecksum, checksum: checksumState(withoutChecksum) };
}

function serializePersistedState(state: PersistedQueueStateV2): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

function parsePersistedState(serialized: string): PersistedQueueStateV2 | undefined {
  if (!serialized.endsWith('\n')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const hasMutationHistory = Object.hasOwn(value, 'mutationHistory');
  const expectedKeys = hasMutationHistory
    ? ['schemaVersion', 'generation', 'mutationId', 'paused', 'items', 'mutationHistory', 'checksum']
    : ['schemaVersion', 'generation', 'mutationId', 'paused', 'items', 'checksum'];
  if (!hasExactKeys(value, expectedKeys)) {
    return undefined;
  }
  if (
    value['schemaVersion'] !== 2 ||
    !Number.isSafeInteger(value['generation']) ||
    (value['generation'] as number) <= 0 ||
    typeof value['mutationId'] !== 'string' ||
    !ID_PATTERN.test(value['mutationId']) ||
    typeof value['paused'] !== 'boolean' ||
    !Array.isArray(value['items']) ||
    typeof value['checksum'] !== 'string' ||
    !CHECKSUM_PATTERN.test(value['checksum'])
  ) {
    return undefined;
  }
  const ids = new Set<string>();
  const items: PersistedQueueItemV2[] = [];
  for (const rawItem of value['items']) {
    const item = parsePersistedItem(rawItem);
    if (item === undefined || ids.has(item.queueItemId)) return undefined;
    ids.add(item.queueItemId);
    items.push(item);
  }
  const mutationHistory = hasMutationHistory
    ? parseMutationHistory(
        value['mutationHistory'],
        value['generation'] as number,
        value['mutationId'],
      )
    : undefined;
  if (hasMutationHistory && mutationHistory === undefined) return undefined;
  const withoutChecksum: QueueStateWithoutChecksum = {
    schemaVersion: 2,
    generation: value['generation'] as number,
    mutationId: value['mutationId'],
    paused: value['paused'],
    items,
    ...(mutationHistory === undefined ? {} : { mutationHistory }),
  };
  if (checksumState(withoutChecksum) !== value['checksum']) return undefined;
  return { ...withoutChecksum, checksum: value['checksum'] };
}

function parseMutationHistory(
  value: unknown,
  stateGeneration: number,
  stateMutationId: string,
): readonly PersistedQueueMutationHistoryEntry[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const mutationIds = new Set<string>();
  const entries: PersistedQueueMutationHistoryEntry[] = [];
  let previousGeneration = 0;
  for (const rawEntry of value) {
    if (
      !isRecord(rawEntry) ||
      !hasOnlyKeys(rawEntry, [
        'mutationId',
        'operation',
        'intentHash',
        'resultGeneration',
        'queueItemId',
        'resultItem',
      ]) ||
      !Object.hasOwn(rawEntry, 'mutationId') ||
      !Object.hasOwn(rawEntry, 'operation') ||
      !Object.hasOwn(rawEntry, 'intentHash') ||
      !Object.hasOwn(rawEntry, 'resultGeneration') ||
      typeof rawEntry['mutationId'] !== 'string' ||
      !ID_PATTERN.test(rawEntry['mutationId']) ||
      !isQueueMutationOperation(rawEntry['operation']) ||
      typeof rawEntry['intentHash'] !== 'string' ||
      !CHECKSUM_PATTERN.test(rawEntry['intentHash']) ||
      !Number.isSafeInteger(rawEntry['resultGeneration']) ||
      (rawEntry['resultGeneration'] as number) <= previousGeneration ||
      (rawEntry['resultGeneration'] as number) > stateGeneration ||
      mutationIds.has(rawEntry['mutationId'])
    ) {
      return undefined;
    }
    const hasQueueItemId = Object.hasOwn(rawEntry, 'queueItemId');
    const hasResultItem = Object.hasOwn(rawEntry, 'resultItem');
    if (
      hasQueueItemId &&
      (typeof rawEntry['queueItemId'] !== 'string' || !ID_PATTERN.test(rawEntry['queueItemId']))
    ) {
      return undefined;
    }
    if (hasResultItem && !hasQueueItemId) return undefined;
    const resultItem = hasResultItem ? parsePersistedItem(rawEntry['resultItem']) : undefined;
    if (
      hasResultItem &&
      (
        resultItem === undefined ||
        typeof rawEntry['queueItemId'] !== 'string' ||
        rawEntry['queueItemId'] !== resultItem.queueItemId
      )
    ) {
      return undefined;
    }
    const entry: PersistedQueueMutationHistoryEntry = {
      mutationId: rawEntry['mutationId'],
      operation: rawEntry['operation'],
      intentHash: rawEntry['intentHash'],
      resultGeneration: rawEntry['resultGeneration'] as number,
      ...(hasQueueItemId ? { queueItemId: rawEntry['queueItemId'] as string } : {}),
      ...(resultItem === undefined ? {} : { resultItem }),
    };
    mutationIds.add(entry.mutationId);
    previousGeneration = entry.resultGeneration;
    entries.push(entry);
  }
  const latest = entries.at(-1);
  if (latest?.resultGeneration !== stateGeneration || latest.mutationId !== stateMutationId) {
    return undefined;
  }
  return entries;
}

function parsePersistedItem(value: unknown): PersistedQueueItemV2 | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const keys = ['queueItemId', 'createdAt', 'agentMode', 'status', 'payload'];
  if (Object.hasOwn(value, 'interrupted')) keys.push('interrupted');
  if (!hasExactKeys(value, keys) || (Object.hasOwn(value, 'interrupted') && value['interrupted'] !== true)) {
    return undefined;
  }
  if (
    typeof value['queueItemId'] !== 'string' ||
    !ID_PATTERN.test(value['queueItemId']) ||
    typeof value['createdAt'] !== 'string' ||
    !isIsoDate(value['createdAt']) ||
    typeof value['agentMode'] !== 'string' ||
    value['agentMode'].length === 0 ||
    value['agentMode'].length > 64 ||
    (value['status'] !== 'queued' && value['status'] !== 'running')
  ) {
    return undefined;
  }
  const payload = parsePayload(value['payload']);
  if (payload === undefined) return undefined;
  return {
    queueItemId: value['queueItemId'],
    createdAt: value['createdAt'],
    agentMode: value['agentMode'],
    status: value['status'],
    payload,
    ...(value['interrupted'] === true ? { interrupted: true } : {}),
  };
}

function parsePayload(value: unknown): SessionQueuePayload | undefined {
  if (!isRecord(value) || typeof value['kind'] !== 'string') return undefined;
  if (value['kind'] === 'prompt') {
    if (!hasExactKeys(value, ['kind', 'text']) || typeof value['text'] !== 'string' || value['text'].trim().length === 0) {
      return undefined;
    }
    return { kind: 'prompt', text: value['text'] };
  }
  if (value['kind'] !== 'skill' || !hasExactKeys(value, ['kind', 'name', 'sourceId', 'rawArguments', 'argv'])) {
    return undefined;
  }
  if (
    typeof value['name'] !== 'string' ||
    value['name'].length === 0 ||
    typeof value['sourceId'] !== 'string' ||
    value['sourceId'].length === 0 ||
    typeof value['rawArguments'] !== 'string' ||
    !Array.isArray(value['argv']) ||
    !value['argv'].every((argument) => typeof argument === 'string')
  ) {
    return undefined;
  }
  return {
    kind: 'skill',
    name: value['name'],
    sourceId: value['sourceId'],
    rawArguments: value['rawArguments'],
    argv: [...value['argv']] as string[],
  };
}

function checksumState(state: QueueStateWithoutChecksum): string {
  return createHash('sha256').update(JSON.stringify(state), 'utf8').digest('hex');
}

async function readLegacy(
  io: SessionQueueFileIo,
  root: string,
  filePath: string,
  sessionId: string,
): Promise<{ readonly state: RuntimeQueueState; readonly serialized: string } | undefined> {
  const result = await io.read(root, filePath, MAX_QUEUE_BYTES + 1);
  if (result === undefined) return undefined;
  if (result.truncated) throw new Error(`Queue file exceeds ${MAX_QUEUE_BYTES} bytes: ${filePath}`);
  const serialized = result.buffer.toString('utf8');
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error('Queue file contains invalid JSON.');
  }
  if (!isRecord(value) || value['schemaVersion'] !== 1 || value['sessionId'] !== sessionId || !Array.isArray(value['items'])) {
    throw new Error('Queue file has an invalid schema or session identity.');
  }
  const paused = typeof value['paused'] === 'boolean' ? value['paused'] : false;
  const items = value['items'].map((item, index) => parseLegacyItem(item, sessionId, index));
  return {
    serialized,
    state: {
      generation: 0,
      mutationId: 'legacy',
      paused,
      items,
      mutationHistory: [],
    },
  };
}

function parseLegacyItem(value: unknown, sessionId: string, index: number): PersistedQueueItemV2 {
  if (!isRecord(value) || typeof value['text'] !== 'string' || value['text'].trim().length === 0) {
    throw new Error('Queue file contains an invalid item.');
  }
  const seed = JSON.stringify([sessionId, index, value['id'], value['text'], value['enqueuedAt']]);
  const queueItemId = typeof value['id'] === 'string' && ID_PATTERN.test(value['id'])
    ? value['id']
    : `legacy_${createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
  const enqueuedAt = typeof value['enqueuedAt'] === 'number' && Number.isFinite(value['enqueuedAt'])
    ? value['enqueuedAt']
    : index;
  const agentMode = typeof value['agentMode'] === 'string' && value['agentMode'].length > 0
    ? value['agentMode']
    : 'default';
  const status = value['status'] === 'running' ? 'running' : 'queued';
  return {
    queueItemId,
    createdAt: new Date(enqueuedAt).toISOString(),
    agentMode,
    status,
    payload: { kind: 'prompt', text: value['text'] },
  };
}

function runtimeState(state: PersistedQueueStateV2): RuntimeQueueState {
  return {
    generation: state.generation,
    mutationId: state.mutationId,
    paused: state.paused,
    items: state.items.map(clonePersistedItem),
    mutationHistory: (state.mutationHistory ?? []).map(cloneMutationHistoryEntry),
  };
}

function emptyState(): RuntimeQueueState {
  return { generation: 0, mutationId: 'initial', paused: false, items: [], mutationHistory: [] };
}

function clonePersistedItem(item: PersistedQueueItemV2): PersistedQueueItemV2 {
  return {
    queueItemId: item.queueItemId,
    createdAt: item.createdAt,
    agentMode: item.agentMode,
    status: item.status,
    payload: clonePayload(item.payload),
    ...(item.interrupted === true ? { interrupted: true } : {}),
  };
}

function cloneMutationHistoryEntry(
  entry: PersistedQueueMutationHistoryEntry,
): PersistedQueueMutationHistoryEntry {
  return {
    mutationId: entry.mutationId,
    operation: entry.operation,
    intentHash: entry.intentHash,
    resultGeneration: entry.resultGeneration,
    ...(entry.queueItemId === undefined ? {} : { queueItemId: entry.queueItemId }),
    ...(entry.resultItem === undefined ? {} : { resultItem: clonePersistedItem(entry.resultItem) }),
  };
}

function mergeObservedMutationHistory(
  state: RuntimeQueueState,
  observedGenerations: readonly ValidGeneration[],
): RuntimeQueueState {
  const entries = state.mutationHistory.map(cloneMutationHistoryEntry);
  const known = new Set(entries.map((entry) => entry.mutationId));
  for (const generation of [...observedGenerations].sort((left, right) => left.generation - right.generation)) {
    if (known.has(generation.mutationId)) continue;
    entries.push({
      mutationId: generation.mutationId,
      operation: 'legacy',
      intentHash: createHash('sha256')
        .update(`legacy\0${generation.mutationId}\0${generation.generation}`, 'utf8')
        .digest('hex'),
      resultGeneration: generation.generation,
    });
    known.add(generation.mutationId);
  }
  entries.sort((left, right) => {
    const generationOrder = left.resultGeneration - right.resultGeneration;
    if (generationOrder !== 0) return generationOrder;
    return left.mutationId < right.mutationId ? -1 : left.mutationId > right.mutationId ? 1 : 0;
  });
  return {
    ...state,
    mutationHistory: compactMutationHistory(entries, state.items),
  };
}

function mutationResultFromHistory(
  entry: PersistedQueueMutationHistoryEntry,
  items: readonly PersistedQueueItemV2[],
  toPublicItem: (item: PersistedQueueItemV2) => SessionQueueItem,
): QueueMutationResult {
  const currentItem = entry.queueItemId === undefined
    ? undefined
    : items.find((item) => item.queueItemId === entry.queueItemId);
  return {
    mutationId: entry.mutationId,
    status: 'committed',
    generation: entry.resultGeneration,
    ...(entry.queueItemId === undefined ? {} : { queueItemId: entry.queueItemId }),
    ...(currentItem === undefined ? {} : { item: toPublicItem(currentItem) }),
  };
}

function compactMutationHistory(
  entries: readonly PersistedQueueMutationHistoryEntry[],
  items: readonly PersistedQueueItemV2[],
): readonly PersistedQueueMutationHistoryEntry[] {
  const activeIds = new Set(items.map((item) => item.queueItemId));
  const selected = new Map<string, PersistedQueueMutationHistoryEntry>();
  const addNewestFirst = (
    candidates: readonly PersistedQueueMutationHistoryEntry[],
    limit: number,
  ): void => {
    for (let index = candidates.length - 1; index >= 0 && selected.size < limit; index--) {
      const entry = candidates[index]!;
      if (!selected.has(entry.mutationId)) selected.set(entry.mutationId, entry);
    }
  };
  addNewestFirst(entries.filter(
    (entry) => entry.operation === 'add' && entry.queueItemId !== undefined && activeIds.has(entry.queueItemId),
  ), Number.POSITIVE_INFINITY);
  const current = entries.at(-1);
  if (current !== undefined) selected.set(current.mutationId, current);
  addNewestFirst(entries, Math.max(MAX_MUTATION_HISTORY_ENTRIES, selected.size));
  return [...selected.values()]
    .sort((left, right) => left.resultGeneration - right.resultGeneration)
    .map((entry) => ({
      mutationId: entry.mutationId,
      operation: entry.operation,
      intentHash: entry.intentHash,
      resultGeneration: entry.resultGeneration,
      ...(entry.queueItemId === undefined ? {} : { queueItemId: entry.queueItemId }),
    }));
}

function mutationIntentHash(
  operation: Exclude<QueueMutationOperation, 'legacy'>,
  intent: unknown,
): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalIntentValue({ operation, intent })), 'utf8')
    .digest('hex');
}

function canonicalIntentValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalIntentValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalIntentValue(value[key])]),
  );
}

function isQueueMutationOperation(value: unknown): value is QueueMutationOperation {
  return (
    value === 'add' ||
    value === 'start_next' ||
    value === 'complete' ||
    value === 'fail' ||
    value === 'pause' ||
    value === 'resume' ||
    value === 'remove' ||
    value === 'clear' ||
    value === 'legacy'
  );
}

function clonePayload(payload: SessionQueuePayload): SessionQueuePayload {
  return payload.kind === 'prompt'
    ? { kind: 'prompt', text: payload.text }
    : {
        kind: 'skill',
        name: payload.name,
        sourceId: payload.sourceId,
        rawArguments: payload.rawArguments,
        argv: [...payload.argv],
      };
}

function payloadsEqual(left: SessionQueuePayload, right: SessionQueuePayload): boolean {
  return JSON.stringify(canonicalIntentValue(left)) === JSON.stringify(canonicalIntentValue(right));
}

function generationMatchesPending(generation: ValidGeneration, pending: PendingMutation): boolean {
  return (
    generation.generation === pending.generation &&
    generation.mutationId === pending.mutationId &&
    generation.serialized === pending.serialized
  );
}

function baselineGeneration(baseline: QueueBaseline): number {
  return baseline.kind === 'v2' ? baseline.generation.generation : 0;
}

function defaultQueuePath(storageRoot: string, sessionId: string): string {
  return join(resolve(storageRoot), '.agentcode', 'sessions', `${sessionId}.queue.json`);
}

function defaultQueueDirectory(filePath: string): string {
  return join(dirname(filePath), `${basename(filePath, '.json')}-v2`);
}

function generationFilePath(directory: string, generation: number, mutationId: string): string {
  return join(directory, `${String(generation).padStart(GENERATION_WIDTH, '0')}-${mutationId}.json`);
}

function assertQueueSize(serialized: string, filePath: string): void {
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_QUEUE_BYTES) {
    throw new Error(`Queue file exceeds ${MAX_QUEUE_BYTES} bytes: ${filePath}`);
  }
}

function assertPayload(payload: SessionQueuePayload): void {
  if (parsePayload(payload) === undefined) throw new Error('Queue payload is invalid.');
}

function assertSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`Invalid session ID: ${sessionId}`);
}

function assertId(id: string, field: string): void {
  if (!ID_PATTERN.test(id)) throw new Error(`${field} is invalid.`);
}

function isIsoDate(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return keys.length === sortedExpected.length && keys.every((key, index) => key === sortedExpected[index]);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
