import { CommandRegistry, normalizeCommandName, rankCommandSuggestions } from '../registry.js';
import type { SkillCommandSnapshot } from '../skillRegistry.js';
import type { CommandDefinition, CommandRegistryView } from '../types.js';
import { handleBuiltin } from './handlers.js';
import { BUILTIN_COMMAND_METADATA } from './metadata.js';
import { parseBuiltinOperation } from './operations.js';

export { BUILTIN_COMMAND_METADATA } from './metadata.js';
export type { BuiltinOperation } from './operations.js';

export interface BuiltinCommandOptions {
  readonly getCommandRegistry?: () => CommandRegistryView<CommandDefinition>;
  readonly getSkillCommands?: () => SkillCommandSnapshot | undefined;
}

export function createBuiltinCommands(options: BuiltinCommandOptions = {}): readonly CommandDefinition[] {
  let commands: readonly CommandDefinition[] = [];
  commands = BUILTIN_COMMAND_METADATA.map((metadata): CommandDefinition => ({
    metadata,
    parseOperation: (input) => parseBuiltinOperation(metadata.name, input, options.getSkillCommands?.()?.capture()),
    handle: (context, operation) => handleBuiltin(
      context,
      operation as import('./operations.js').BuiltinOperation,
      options.getCommandRegistry?.() ?? arrayCommandView(commands),
      options.getSkillCommands?.()?.capture(),
    ),
  }));
  return commands;
}

export function createBuiltinCommandRegistry(options: BuiltinCommandOptions = {}): CommandRegistry<CommandDefinition> {
  const registry = new CommandRegistry<CommandDefinition>();
  registry.registerBatch(createBuiltinCommands(options));
  registry.seal();
  return registry;
}

function arrayCommandView(commands: readonly CommandDefinition[]): CommandRegistryView<CommandDefinition> {
  const lookup = new Map<string, CommandDefinition>();
  for (const command of commands) {
    for (const name of [command.metadata.name, ...command.metadata.aliases]) {
      lookup.set(normalizeCommandName(name), command);
    }
  }
  return {
    isSealed: () => true,
    lookup: (name) => lookup.get(normalizeCommandName(name)),
    listVisible: () => commands.filter((command) => !command.metadata.hidden),
    suggest: (name, limit) => rankCommandSuggestions(commands, name, limit),
  };
}
