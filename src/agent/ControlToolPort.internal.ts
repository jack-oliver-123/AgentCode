import { AgentCodeError } from '../shared/errors.js';
import {
  isReservedControlToolName,
  type ReservedControlToolName,
} from '../tools/scopedRegistry.js';
import type {
  ProviderToolCall,
  ProviderToolDeclaration,
  ToolExecutionError,
  ToolExecutionResult,
} from '../tools/types.js';
import {
  ACTIVATE_SKILL_TOOL_NAME,
  type ActivateSkillControlInput,
  type ControlToolExecutionResult,
  type ControlToolHandlers,
  type ControlToolPort,
  READ_SKILL_RESOURCE_TOOL_NAME,
  type ReadSkillResourceControlInput,
  RESERVED_CONTROL_TOOL_NAMES,
} from './ControlToolRegistry.js';

export interface InternalCreateControlToolPortOptions {
  readonly enabledTools?: readonly ReservedControlToolName[];
}

const SKILL_NAME_PATTERN = /^(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;

const CONTROL_TOOL_DECLARATIONS = deepFreeze([
  {
    name: ACTIVATE_SKILL_TOOL_NAME,
    description: 'Activate an available Skill by name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The exact Skill name to activate.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: READ_SKILL_RESOURCE_TOOL_NAME,
    description: 'Read or materialize one resource from an active Skill package.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The exact active Skill name.' },
        path: { type: 'string', description: 'A package-relative resource path.' },
        mode: {
          type: 'string',
          enum: ['content', 'materialize'],
          description: 'Either content or materialize; defaults to content.',
        },
      },
      required: ['name', 'path'],
      additionalProperties: false,
    },
  },
] satisfies ProviderToolDeclaration[]);

export function createControlToolPort<TContext, TEvent>(
  handlers: ControlToolHandlers<TContext, TEvent>,
  options: InternalCreateControlToolPortOptions = {},
): ControlToolPort<TContext, TEvent> {
  const enabledTools = new Set(options.enabledTools ?? RESERVED_CONTROL_TOOL_NAMES);
  const declarations = Object.freeze(
    CONTROL_TOOL_DECLARATIONS.filter((declaration) => enabledTools.has(declaration.name)),
  );

  return Object.freeze({
    getProviderDeclarations: () => declarations,
    isControlTool: isReservedControlToolName,
    dispatch: (call: ProviderToolCall, context: TContext) =>
      dispatchControlTool(call, context, handlers, enabledTools),
  });
}

async function* dispatchControlTool<TContext, TEvent>(
  call: ProviderToolCall,
  context: TContext,
  handlers: ControlToolHandlers<TContext, TEvent>,
  enabledTools: ReadonlySet<ReservedControlToolName>,
): AsyncGenerator<TEvent, ControlToolExecutionResult> {
  if (!isReservedControlToolName(call.name) || !enabledTools.has(call.name)) {
    return createErrorResult(call.name, {
      code: 'unknown_tool',
      message: `Unknown control tool: ${call.name}.`,
      retryable: false,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(call.argumentsText) as unknown;
  } catch {
    return createInvalidArgumentsResult(call.name, 'Control tool arguments must be valid JSON.');
  }

  const validated = validateControlInput(call.name, parsed);
  if (!validated.ok) {
    return createErrorResult(call.name, {
      code: validated.code,
      message: validated.message,
      retryable: true,
    });
  }

  try {
    const generator =
      validated.name === ACTIVATE_SKILL_TOOL_NAME
        ? handlers.activateSkill(
            { id: call.id, name: validated.name, input: validated.input },
            context,
          )
        : handlers.readSkillResource(
            { id: call.id, name: validated.name, input: validated.input },
            context,
          );

    while (true) {
      const next = await generator.next();
      if (next.done) {
        return { ...next.value, toolName: call.name };
      }
      yield next.value;
    }
  } catch (error) {
    if (error instanceof AgentCodeError && error.publicError.code === 'archive_io_uncertain') {
      throw error;
    }
    return createErrorResult(call.name, {
      code: 'tool_internal_error',
      message: error instanceof Error ? error.message : 'Control tool handler failed.',
      retryable: false,
    });
  }
}

type ValidatedControlInput =
  | {
      readonly ok: true;
      readonly name: typeof ACTIVATE_SKILL_TOOL_NAME;
      readonly input: ActivateSkillControlInput;
    }
  | {
      readonly ok: true;
      readonly name: typeof READ_SKILL_RESOURCE_TOOL_NAME;
      readonly input: ReadSkillResourceControlInput;
    }
  | {
      readonly ok: false;
      readonly code: 'invalid_arguments' | 'invalid_resource_mode';
      readonly message: string;
    };

function validateControlInput(
  name: ReservedControlToolName,
  input: unknown,
): ValidatedControlInput {
  if (!isRecord(input)) {
    return { ok: false, code: 'invalid_arguments', message: 'Control tool arguments must be an object.' };
  }
  if (!isValidSkillName(input.name)) {
    return { ok: false, code: 'invalid_arguments', message: 'name must be a valid Skill name.' };
  }

  if (name === ACTIVATE_SKILL_TOOL_NAME) {
    if (!hasOnlyKeys(input, ['name'])) {
      return { ok: false, code: 'invalid_arguments', message: 'activate_skill accepts only name.' };
    }
    return { ok: true, name, input: { name: input.name } };
  }

  if (!hasOnlyKeys(input, ['name', 'path', 'mode'])) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: 'read_skill_resource accepts only name, path, and mode.',
    };
  }
  if (typeof input.path !== 'string' || input.path.length === 0) {
    return { ok: false, code: 'invalid_arguments', message: 'path must be a non-empty string.' };
  }
  if (input.mode !== undefined && input.mode !== 'content' && input.mode !== 'materialize') {
    return { ok: false, code: 'invalid_resource_mode', message: 'mode must be content or materialize.' };
  }

  return {
    ok: true,
    name,
    input: {
      name: input.name,
      path: input.path,
      mode: input.mode ?? 'content',
    },
  };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function isValidSkillName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 64 &&
    SKILL_NAME_PATTERN.test(value)
  );
}

function hasOnlyKeys(input: Record<string, unknown>, allowedKeys: readonly string[]): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(input).every((key) => allowed.has(key));
}

function createInvalidArgumentsResult(toolName: string, message: string): ToolExecutionResult {
  return createErrorResult(toolName, {
    code: 'invalid_arguments',
    message,
    retryable: true,
  });
}

function createErrorResult(toolName: string, error: ToolExecutionError): ToolExecutionResult {
  return {
    ok: false,
    toolName,
    error,
    meta: { durationMs: 0, timedOut: false },
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) {
    deepFreeze(nested);
  }
  return Object.freeze(value);
}
