import type {
  SkillCatalogCandidate,
  SkillCatalogSnapshot,
  SkillDefinition,
  SkillDiagnostic,
} from '../app/skills/types.js';
import { CommandError } from './errors.js';
import { normalizeCommandName, rankCommandSuggestions } from './registry.js';
import type {
  CommandDefinition,
  CommandDescriptor,
  CommandOperation,
  CommandRegistryView,
  ParsedCommandInput,
} from './types.js';

export interface SkillCommandEntry {
  readonly name: string;
  readonly description: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly packageHash: string;
  readonly execution: 'shared' | 'isolated';
  readonly shortCommand: boolean;
}

export interface SkillCommandCandidateSummary {
  readonly name: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly diagnostics: readonly {
    readonly code: string;
    readonly severity: 'error' | 'warning';
    readonly message: string;
    readonly recoverable: boolean;
  }[];
}

export interface SkillCommandDiagnostic {
  readonly code: string;
  readonly severity: SkillDiagnostic['severity'];
  readonly message: string;
  readonly recoverable: boolean;
  readonly field?: string;
  readonly name?: string;
  readonly sourceId?: string;
}

export interface SkillCommandCatalogView {
  readonly generation: number;
  readonly available: readonly SkillCommandEntry[];
  readonly shadowed: readonly SkillCommandCandidateSummary[];
  readonly quarantined: readonly SkillCommandCandidateSummary[];
  readonly diagnostics: readonly SkillCommandDiagnostic[];
  readonly watchState: SkillCatalogSnapshot['watchState'];
}

export interface SkillInvokeOperation extends CommandOperation {
  readonly kind: 'skill.invoke';
  readonly activeRunPolicy: 'queue';
  readonly readonlyPolicy: 'allow';
  readonly name: string;
  readonly sourceId: string;
  readonly packageHash: string;
  readonly catalogGeneration: number;
  readonly rawArguments: string;
  readonly argv: readonly string[];
  readonly uiText: string;
}

export interface SkillCommandSnapshot extends CommandRegistryView<CommandDefinition> {
  readonly generation: number;
  readonly catalog: SkillCommandCatalogView;
  getSkill(name: string): SkillCommandEntry | undefined;
  capture(): SkillCommandSnapshot;
}

export class SkillCommandRegistry implements SkillCommandSnapshot {
  private current: SkillCommandSnapshot;

  constructor(private readonly core: CommandRegistryView<CommandDefinition>) {
    this.current = createCapturedSkillView({
      generation: 0,
      available: [],
      shadowed: [],
      quarantined: [],
      diagnostics: [],
      watchState: 'static',
    }, []);
  }

  get generation(): number {
    return this.current.generation;
  }

  get catalog(): SkillCommandCatalogView {
    return this.current.catalog;
  }

  publish(catalog: SkillCatalogSnapshot): SkillCommandSnapshot {
    const diagnostics: SkillCommandDiagnostic[] = catalog.diagnostics.map((diagnostic) => ({ ...diagnostic }));
    const available = [...catalog.effectiveByName.values()]
      .sort((left, right) => left.name.localeCompare(right.name, 'en-US'))
      .map((definition) => {
        const conflict = this.core.lookup(definition.name);
        if (conflict !== undefined) {
          diagnostics.push({
            code: 'short_command_conflict',
            severity: 'warning',
            recoverable: true,
            name: definition.name,
            sourceId: definition.source.sourceId,
            message: `/${definition.name} remains owned by core command /${conflict.metadata.name}; use /skill ${definition.name}.`,
          });
        }
        return entryFromDefinition(definition, conflict === undefined);
      });
    const commands = available
      .filter((entry) => entry.shortCommand)
      .map((entry) => createShortCommand(entry, catalog.generation));
    const view = createCapturedSkillView({
      generation: catalog.generation,
      available,
      shadowed: catalog.shadowed.map(candidateSummary),
      quarantined: catalog.quarantined.map(candidateSummary),
      diagnostics,
      watchState: catalog.watchState,
    }, commands);
    this.current = view;
    return view;
  }

  capture(): SkillCommandSnapshot {
    return this.current;
  }

  isSealed(): boolean {
    return true;
  }

  lookup(name: string): CommandDefinition | undefined {
    return this.current.lookup(name);
  }

  listVisible(): readonly CommandDefinition[] {
    return this.current.listVisible();
  }

  suggest(name: string, limit?: number): readonly CommandDefinition[] {
    return this.current.suggest(name, limit);
  }

  getSkill(name: string): SkillCommandEntry | undefined {
    return this.current.getSkill(name);
  }
}

export class CompositeCommandRegistryView<TCommand extends CommandDescriptor = CommandDefinition>
  implements CommandRegistryView<TCommand>
{
  constructor(
    private readonly core: CommandRegistryView<TCommand>,
    private readonly dynamic: CommandRegistryView<TCommand>,
  ) {}

  capture(): CommandRegistryView<TCommand> {
    const core = captureRegistry(this.core);
    const dynamic = captureRegistry(this.dynamic);
    return new CompositeCommandRegistryView(core, dynamic);
  }

  isSealed(): boolean {
    return this.core.isSealed() && this.dynamic.isSealed();
  }

  lookup(name: string): TCommand | undefined {
    return this.core.lookup(name) ?? this.dynamic.lookup(name);
  }

  listVisible(): readonly TCommand[] {
    return [...this.core.listVisible(), ...this.dynamic.listVisible()];
  }

  suggest(name: string, limit = 3): readonly TCommand[] {
    return rankCommandSuggestions(this.listVisible(), name, limit);
  }
}

export function createSkillInvocationOperation(
  entry: SkillCommandEntry,
  catalogGeneration: number,
  rawArguments: string,
  argv: readonly string[],
  uiText: string,
): SkillInvokeOperation {
  return {
    kind: 'skill.invoke',
    activeRunPolicy: 'queue',
    readonlyPolicy: 'allow',
    name: entry.name,
    sourceId: entry.sourceId,
    packageHash: entry.packageHash,
    catalogGeneration,
    rawArguments,
    argv: Object.freeze([...argv]),
    uiText,
  };
}

export function captureRegistry<TCommand extends CommandDescriptor>(
  registry: CommandRegistryView<TCommand>,
): CommandRegistryView<TCommand> {
  const candidate = registry as CommandRegistryView<TCommand> & { capture?: () => CommandRegistryView<TCommand> };
  return candidate.capture?.() ?? registry;
}

function createShortCommand(entry: SkillCommandEntry, catalogGeneration: number): CommandDefinition<SkillInvokeOperation> {
  return {
    metadata: {
      name: entry.name,
      aliases: [],
      summary: entry.description,
      category: 'workflow',
      argumentMode: 'raw',
      usage: [`/${entry.name} [arguments]`],
      examples: [],
      argumentHint: '[arguments]',
      execution: 'hybrid',
      effects: ['session', 'model'],
      activeRunPolicy: 'queue',
      hidden: false,
      userInvocable: true,
      source: { type: 'skill', id: entry.sourceId },
    },
    parseOperation: (input) => createSkillInvocationOperation(
      entry,
      catalogGeneration,
      input.rawArguments,
      input.argv,
      input.raw,
    ),
    handle: (context, operation) => ({
      kind: 'handled',
      actions: [{
        type: 'invoke_skill',
        idempotencyKey: `${context.executionId}:skill:${operation.name}`,
        sessionId: context.session.id,
        name: operation.name,
        sourceId: operation.sourceId,
        packageHash: operation.packageHash,
        catalogGeneration: operation.catalogGeneration,
        rawArguments: operation.rawArguments,
        argv: operation.argv,
        uiText: operation.uiText,
      }],
    }),
  };
}

function createCapturedSkillView(
  catalog: SkillCommandCatalogView,
  commands: readonly CommandDefinition[],
): SkillCommandSnapshot {
  const frozenCatalog = freezeCatalog(catalog);
  const commandIndex = new Map(commands.map((command) => [normalizeCommandName(command.metadata.name), command]));
  const entries = new Map(frozenCatalog.available.map((entry) => [entry.name, entry]));
  const visible = Object.freeze([...commands]);
  const snapshot: SkillCommandSnapshot = {
    generation: frozenCatalog.generation,
    catalog: frozenCatalog,
    capture: () => snapshot,
    isSealed: () => true,
    lookup: (name) => commandIndex.get(normalizeCommandName(name)),
    listVisible: () => visible,
    suggest: (name, limit = 3) => rankCommandSuggestions(visible, name, limit),
    getSkill: (name) => entries.get(normalizeCommandName(name)),
  };
  return Object.freeze(snapshot);
}

function entryFromDefinition(definition: SkillDefinition, shortCommand: boolean): SkillCommandEntry {
  return Object.freeze({
    name: definition.name,
    description: definition.description,
    sourceId: definition.source.sourceId,
    sourceLabel: definition.source.label,
    packageHash: definition.packageHash,
    execution: definition.execution,
    shortCommand,
  });
}

function candidateSummary(candidate: SkillCatalogCandidate): SkillCommandCandidateSummary {
  return Object.freeze({
    name: candidate.name,
    sourceId: candidate.source.sourceId,
    sourceLabel: candidate.source.label,
    diagnostics: Object.freeze(candidate.diagnostics.map((diagnostic) => Object.freeze({
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      recoverable: diagnostic.recoverable,
    }))),
  });
}

function freezeCatalog(catalog: SkillCommandCatalogView): SkillCommandCatalogView {
  return Object.freeze({
    generation: catalog.generation,
    available: Object.freeze(catalog.available.map((entry) => Object.freeze({ ...entry }))),
    shadowed: Object.freeze([...catalog.shadowed]),
    quarantined: Object.freeze([...catalog.quarantined]),
    diagnostics: Object.freeze(catalog.diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
    watchState: catalog.watchState,
  });
}

export function unknownSkill(name: string): CommandError {
  return new CommandError('unknown_command', `Unknown Skill: ${name}. Use /skills list to inspect available Skills.`);
}
