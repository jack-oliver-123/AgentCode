import { Buffer } from 'node:buffer';

import type {
  AgentControlDispatchContext,
  AgentLoopEnvironment,
  AgentLoopEvent,
} from '../../agent/types.js';
import type { ControlToolPort } from '../../agent/ControlToolRegistry.js';
import {
  ACTIVATE_SKILL_TOOL_NAME,
  READ_SKILL_RESOURCE_TOOL_NAME,
} from '../../tools/scopedRegistry.js';
import {
  assertOrdinaryToolDefinitions,
  createScopedToolRegistry,
} from '../../tools/scopedRegistry.js';
import type {
  ProviderToolDeclaration,
  ToolDefinition,
  ToolJsonSchema,
  ToolRegistry,
  ToolRisk,
} from '../../tools/types.js';
import { buildSystemPrompt } from '../../system-prompt/builder.js';
import type {
  SystemPromptBuildInput,
  SystemPromptModule,
} from '../../system-prompt/types.js';
import { SkillPromptRenderer } from './SkillPromptRenderer.js';
import type {
  SkillCatalogPromptItem,
  SkillCatalogSnapshot,
  SkillDefinition,
  SkillExecutionMode,
  SkillResourceEntry,
} from './types.js';

export interface RunActiveSkillSnapshot {
  readonly name: string;
  readonly sourceId: string;
  readonly packageHash: string;
}

export interface RunSkillSnapshot {
  readonly snapshotId: string;
  readonly runId: string;
  readonly catalogGeneration: number;
  readonly packagesByName: ReadonlyMap<string, SkillDefinition>;
  readonly catalogPromptItems: readonly SkillCatalogPromptItem[];
  readonly activeAtStart: readonly RunActiveSkillSnapshot[];
  readonly mode: 'default' | 'plan';
  readonly ordinaryToolNames: readonly string[];
}

export interface CaptureRunSkillSnapshotInput {
  readonly runId: string;
  readonly catalog: SkillCatalogSnapshot;
  readonly activeShared: readonly RunActiveSkillSnapshot[];
  readonly mode: 'default' | 'plan';
  readonly ordinaryToolRegistry: ToolRegistry;
}

export type RunSkillSystemPromptInput = Omit<
  SystemPromptBuildInput,
  'mode' | 'turnIndex' | 'skills'
>;

export interface ResolveRunSkillEnvironmentInput {
  readonly snapshot: RunSkillSnapshot;
  readonly iteration: number;
  readonly activeShared?: readonly RunActiveSkillSnapshot[];
  readonly controlToolPort?: ControlToolPort<AgentControlDispatchContext, AgentLoopEvent>;
  readonly model: string;
  readonly modelContextTokens: number;
  readonly systemPromptInput: RunSkillSystemPromptInput;
  readonly systemPromptRegistry?: SystemPromptModule[];
  readonly promptRenderer?: SkillPromptRenderer;
  readonly onSystemEstimate?: (estimatedTokens: number) => void;
}

const REGISTRY_BY_SNAPSHOT = new WeakMap<RunSkillSnapshot, ToolRegistry>();

export function captureRunSkillSnapshot(
  input: CaptureRunSkillSnapshotInput,
): RunSkillSnapshot {
  if (input.runId.length === 0) {
    throw new Error('runId must not be empty.');
  }

  const definitions = [...input.catalog.effectiveByName.values()]
    .map(cloneSkillDefinition)
    .sort((left, right) => compareUtf8(left.name, right.name));
  assertUniqueNames(definitions, 'catalog');
  const packagesByName = new ImmutableMap(
    definitions.map((definition) => [definition.name, definition] as const),
  );
  const activeAtStart = freezeAndValidateActive(input.activeShared, packagesByName);
  const registry = snapshotRegistry(input.ordinaryToolRegistry);
  const ordinaryToolNames = Object.freeze(registry.list().map(({ name }) => name));
  const catalogPromptItems = Object.freeze(
    definitions.map((definition) =>
      Object.freeze({
        name: definition.name,
        description: definition.description,
        sourceLabel: definition.source.label,
        packageHash: definition.packageHash,
      }),
    ),
  );

  const snapshot: RunSkillSnapshot = Object.freeze({
    snapshotId: input.runId,
    runId: input.runId,
    catalogGeneration: input.catalog.generation,
    packagesByName,
    catalogPromptItems,
    activeAtStart,
    mode: input.mode,
    ordinaryToolNames,
  });
  REGISTRY_BY_SNAPSHOT.set(snapshot, registry);
  return snapshot;
}

export function resolveRunSkillEnvironment(
  input: ResolveRunSkillEnvironmentInput,
): AgentLoopEnvironment {
  if (!Number.isSafeInteger(input.iteration) || input.iteration < 1) {
    throw new RangeError('iteration must be a positive safe integer.');
  }
  const baseRegistry = REGISTRY_BY_SNAPSHOT.get(input.snapshot);
  if (baseRegistry === undefined) {
    throw new Error('RunSkillSnapshot was not captured by this process.');
  }

  const activeShared = freezeAndValidateActive(
    input.activeShared ?? input.snapshot.activeAtStart,
    input.snapshot.packagesByName,
  );
  const activeDefinitions = activeShared.map((active) =>
    input.snapshot.packagesByName.get(active.name)!,
  );
  const selectedTools =
    activeDefinitions.length === 0
      ? undefined
      : activeDefinitions.flatMap((definition) => definition.visibleTools);
  const ordinaryToolRegistry = createScopedToolRegistry(baseRegistry, {
    mode: input.snapshot.mode,
    ...(selectedTools === undefined ? {} : { visibleTools: selectedTools }),
  });

  const renderer =
    input.promptRenderer ??
    new SkillPromptRenderer({
      ...(input.systemPromptInput.tokenEstimator === undefined
        ? {}
        : { estimateTokens: input.systemPromptInput.tokenEstimator }),
    });
  const catalog = renderer.renderCatalog(input.snapshot.catalogPromptItems);
  const active = renderer.renderActiveSkills(activeDefinitions, input.modelContextTokens);
  if (!active.ok) {
    throw new Error(`Unable to build active Skill system context: ${active.error.code}.`);
  }
  const prompt = buildSystemPrompt(
    {
      ...input.systemPromptInput,
      mode: input.snapshot.mode,
      turnIndex: input.iteration - 1,
      skills: {
        ...(catalog.content.length === 0 ? {} : { catalog: catalog.content }),
        ...(active.content.length === 0 ? {} : { active: active.content }),
      },
    },
    input.systemPromptRegistry,
  );
  input.onSystemEstimate?.(prompt.estimatedSystemTokens);

  const controlDeclarations = (input.controlToolPort?.getProviderDeclarations() ?? []).filter(
    (declaration) => {
      if (declaration.name === ACTIVATE_SKILL_TOOL_NAME) {
        return input.snapshot.packagesByName.size > 0;
      }
      if (declaration.name === READ_SKILL_RESOURCE_TOOL_NAME) {
        return activeDefinitions.length > 0;
      }
      return false;
    },
  );
  const providerDeclarations = Object.freeze([
    ...ordinaryToolRegistry.getProviderDeclarations(),
    ...controlDeclarations,
  ]);
  const skillExecutionModes = new ImmutableMap<string, SkillExecutionMode>(
    [...input.snapshot.packagesByName.values()].map((definition) => [
      definition.name,
      definition.execution,
    ]),
  );

  return Object.freeze({
    runSnapshotId: input.snapshot.snapshotId,
    iteration: input.iteration,
    model: input.model,
    system: prompt.system,
    ordinaryToolRegistry,
    ...(input.controlToolPort === undefined ? {} : { controlToolPort: input.controlToolPort }),
    providerDeclarations,
    skillExecutionModes,
  });
}

function freezeAndValidateActive(
  activeShared: readonly RunActiveSkillSnapshot[],
  packagesByName: ReadonlyMap<string, SkillDefinition>,
): readonly RunActiveSkillSnapshot[] {
  assertUniqueNames(activeShared, 'active Skill set');
  return Object.freeze(
    activeShared.map((active) => {
      const definition = packagesByName.get(active.name);
      if (
        definition === undefined ||
        definition.execution !== 'shared' ||
        definition.source.sourceId !== active.sourceId ||
        definition.packageHash !== active.packageHash
      ) {
        throw new Error(`Active Skill snapshot mismatch for "${active.name}".`);
      }
      return Object.freeze({ ...active });
    }),
  );
}

function cloneSkillDefinition(definition: SkillDefinition): SkillDefinition {
  const resources = Object.freeze(
    definition.resources.map((resource) =>
      Object.freeze({ ...resource }) as SkillResourceEntry,
    ),
  );
  return Object.freeze({
    ...definition,
    metadata: Object.freeze({ ...definition.metadata }),
    allowedTools: Object.freeze([...definition.allowedTools]),
    visibleTools: Object.freeze([...definition.visibleTools]),
    placeholders: Object.freeze(
      definition.placeholders.map((placeholder) => Object.freeze({ ...placeholder })),
    ),
    source: Object.freeze({ ...definition.source }),
    resources,
  });
}

function snapshotRegistry(registry: ToolRegistry): ToolRegistry {
  const originalDefinitions = [...registry.list()];
  assertOrdinaryToolDefinitions(originalDefinitions);
  const definitions = originalDefinitions.map(cloneToolDefinition);
  const definitionNames = new Set(definitions.map(({ name }) => name));
  const declaredNames = new Set<string>();
  for (const declaration of registry.getProviderDeclarations()) {
    if (!definitionNames.has(declaration.name)) {
      throw new Error(`Tool registry declares unknown tool "${declaration.name}".`);
    }
    if (declaredNames.has(declaration.name)) {
      throw new Error(`Tool registry contains duplicate declaration "${declaration.name}".`);
    }
    declaredNames.add(declaration.name);
  }
  return new FrozenToolRegistry(definitions, declaredNames);
}

class FrozenToolRegistry implements ToolRegistry {
  readonly #definitions: readonly ToolDefinition[];
  readonly #byName: ReadonlyMap<string, ToolDefinition>;
  readonly #declaredNames: ReadonlySet<string>;

  constructor(definitions: readonly ToolDefinition[], declaredNames: ReadonlySet<string>) {
    this.#definitions = Object.freeze([...definitions]);
    this.#byName = new Map(definitions.map((definition) => [definition.name, definition]));
    this.#declaredNames = new Set(declaredNames);
  }

  list(): readonly ToolDefinition[] {
    return this.#definitions;
  }

  get(name: string): ToolDefinition | undefined {
    return this.#byName.get(name);
  }

  getProviderDeclarations(): ProviderToolDeclaration[] {
    return this.#definitions
      .filter(({ name }) => this.#declaredNames.has(name))
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  filterByRisk(allowedRisks: ToolRisk[]): ToolRegistry {
    const allowed = new Set(allowedRisks);
    const definitions = this.#definitions.filter(({ risk }) => allowed.has(risk));
    const names = new Set(definitions.map(({ name }) => name));
    return new FrozenToolRegistry(
      definitions,
      new Set([...this.#declaredNames].filter((name) => names.has(name))),
    );
  }
}

function cloneToolDefinition(definition: ToolDefinition): ToolDefinition {
  return Object.freeze({
    ...definition,
    inputSchema: cloneToolSchema(definition.inputSchema),
  });
}

function cloneToolSchema(schema: ToolJsonSchema): ToolJsonSchema {
  return Object.freeze({
    ...schema,
    properties: Object.freeze(
      Object.fromEntries(
        Object.entries(schema.properties).map(([name, property]) => [
          name,
          Object.freeze({
            ...property,
            ...(property.type === 'string' && property.enum !== undefined
              ? { enum: Object.freeze([...property.enum]) as unknown as string[] }
              : {}),
          }),
        ]),
      ),
    ),
    ...(schema.required === undefined
      ? {}
      : { required: Object.freeze([...schema.required]) as unknown as string[] }),
  });
}

function assertUniqueNames(
  values: readonly { readonly name: string }[],
  source: string,
): void {
  const names = new Set<string>();
  for (const value of values) {
    if (names.has(value.name)) {
      throw new Error(`${source} contains duplicate name "${value.name}".`);
    }
    names.add(value.name);
  }
}

function compareUtf8(left: string, right: string): number {
  return Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8'));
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
    for (const [key, value] of this.#map) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.#map[Symbol.iterator]();
  }

  get [Symbol.toStringTag](): string {
    return 'ImmutableMap';
  }
}
