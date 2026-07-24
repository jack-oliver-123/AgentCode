import type {
  ProviderToolDeclaration,
  ToolDefinition,
  ToolRegistry,
  ToolRisk,
} from './types.js';

export const ACTIVATE_SKILL_TOOL_NAME = 'activate_skill' as const;
export const READ_SKILL_RESOURCE_TOOL_NAME = 'read_skill_resource' as const;
export const RESERVED_CONTROL_TOOL_NAMES = Object.freeze([
  ACTIVATE_SKILL_TOOL_NAME,
  READ_SKILL_RESOURCE_TOOL_NAME,
] as const);

export type ReservedControlToolName = (typeof RESERVED_CONTROL_TOOL_NAMES)[number];

const RESERVED_CONTROL_TOOL_NAME_SET: ReadonlySet<string> = new Set(RESERVED_CONTROL_TOOL_NAMES);

export interface ScopedToolRegistryOptions {
  readonly mode: 'default' | 'plan';
  /** Undefined means no active Skill; an empty array means an active Skill selected no ordinary tools. */
  readonly visibleTools?: readonly string[];
}

export function isReservedControlToolName(name: string): name is ReservedControlToolName {
  return RESERVED_CONTROL_TOOL_NAME_SET.has(name);
}

export function assertOrdinaryToolDefinitions(
  definitions: readonly ToolDefinition[],
  source = 'ordinary tool registry',
): void {
  const seen = new Set<string>();
  for (const definition of definitions) {
    if (isReservedControlToolName(definition.name)) {
      throw new Error(
        `${source} contains reserved control tool name "${definition.name}".`,
      );
    }
    if (seen.has(definition.name)) {
      throw new Error(`${source} contains duplicate tool name "${definition.name}".`);
    }
    seen.add(definition.name);
  }
}

export function createScopedToolRegistry(
  baseRegistry: ToolRegistry,
  options: ScopedToolRegistryOptions,
): ToolRegistry {
  const baseDefinitions = [...baseRegistry.list()];
  assertOrdinaryToolDefinitions(baseDefinitions);

  const definitionsByName = new Map(baseDefinitions.map((definition) => [definition.name, definition]));
  const providerNames = validateProviderDeclarations(
    baseRegistry.getProviderDeclarations(),
    definitionsByName,
  );
  const selectedNames =
    options.visibleTools === undefined ? undefined : new Set(options.visibleTools);

  const definitions = baseDefinitions.filter((definition) => {
    if (options.mode === 'plan' && definition.risk !== 'read') {
      return false;
    }
    return selectedNames === undefined || selectedNames.has(definition.name);
  });
  const declaredNames =
    selectedNames === undefined
      ? new Set(definitions.filter((definition) => providerNames.has(definition.name)).map(({ name }) => name))
      : new Set(definitions.map(({ name }) => name));

  return new ScopedToolRegistry(definitions, declaredNames);
}

class ScopedToolRegistry implements ToolRegistry {
  readonly #definitions: readonly ToolDefinition[];
  readonly #definitionsByName: ReadonlyMap<string, ToolDefinition>;
  readonly #declaredNames: ReadonlySet<string>;

  constructor(definitions: readonly ToolDefinition[], declaredNames: ReadonlySet<string>) {
    this.#definitions = Object.freeze([...definitions]);
    this.#definitionsByName = new Map(definitions.map((definition) => [definition.name, definition]));
    this.#declaredNames = new Set(declaredNames);
  }

  list(): readonly ToolDefinition[] {
    return this.#definitions;
  }

  get(name: string): ToolDefinition | undefined {
    return this.#definitionsByName.get(name);
  }

  getProviderDeclarations(): ProviderToolDeclaration[] {
    return this.#definitions
      .filter((definition) => this.#declaredNames.has(definition.name))
      .map(createProviderDeclaration);
  }

  filterByRisk(allowedRisks: ToolRisk[]): ToolRegistry {
    const allowed = new Set(allowedRisks);
    const definitions = this.#definitions.filter((definition) => allowed.has(definition.risk));
    const retainedNames = new Set(definitions.map(({ name }) => name));
    const declaredNames = new Set(
      [...this.#declaredNames].filter((name) => retainedNames.has(name)),
    );
    return new ScopedToolRegistry(definitions, declaredNames);
  }
}

function validateProviderDeclarations(
  declarations: readonly ProviderToolDeclaration[],
  definitionsByName: ReadonlyMap<string, ToolDefinition>,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const declaration of declarations) {
    if (names.has(declaration.name)) {
      throw new Error(`ordinary tool registry contains duplicate provider declaration "${declaration.name}".`);
    }
    if (!definitionsByName.has(declaration.name)) {
      throw new Error(
        `ordinary tool registry declares unknown tool "${declaration.name}".`,
      );
    }
    names.add(declaration.name);
  }
  return names;
}

function createProviderDeclaration(tool: ToolDefinition): ProviderToolDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}
