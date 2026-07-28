import type {
  ControlToolExecutionResult,
  ControlToolHandlers,
} from '../../agent/ControlToolRegistry.js';
import type { AgentControlDispatchContext, AgentLoopEvent } from '../../agent/types.js';
import type { ProviderTextMessage } from '../../providers/types.js';
import type { ToolErrorCode, ToolExecutionError, ToolExecutionResult } from '../../tools/types.js';
import type { SkillSessionRuntime } from './SkillSessionRuntime.js';

export interface CreateSkillControlHandlersOptions {
  readonly runtime: SkillSessionRuntime;
  readonly runIsolated?: ControlToolHandlers<AgentControlDispatchContext, AgentLoopEvent>['activateSkill'];
}

export type SkillControlHandlers<TContext, TEvent> = ControlToolHandlers<TContext, TEvent>;

const EMPTY_CONTROL_EVENTS: readonly AgentLoopEvent[] = Object.freeze([]);

export function createSkillControlHandlers(
  options: CreateSkillControlHandlersOptions,
): ControlToolHandlers<AgentControlDispatchContext, AgentLoopEvent> {
  return {
    activateSkill: async function* (call, context) {
      const runId = context.environment.runSnapshotId;
      const definition = options.runtime.getRunDefinition(runId, call.input.name);
      if (definition?.execution === 'isolated') {
        if (options.runIsolated !== undefined) return yield* options.runIsolated(call, context);
        return failure(call.name, {
          code: 'isolated_skill_unavailable',
          message: 'Isolated Skill execution is unavailable in this runtime.',
          retryable: false,
        });
      }
      const binding = options.runtime.prepareModelInvocationBinding({
        runId,
        name: call.input.name,
        messages: context.messages,
      });
      if (!binding.ok) {
        return failure(call.name, {
          code: binding.code === 'skill_not_found' ? 'skill_not_found' : 'invalid_arguments',
          message: binding.message,
          retryable: false,
        });
      }
      const result = await options.runtime.activateShared({
        runId,
        name: call.input.name,
        operationId: call.id,
        ...(context.assertCanExecute === undefined ? {} : { assertCanExecute: context.assertCanExecute }),
      });
      switch (result.status) {
        case 'activated':
        case 'already_active':
          return success(call.name, {
            status: result.status,
            name: result.active.name,
            sourceId: result.active.sourceId,
            packageHash: result.active.packageHash,
          }, [binding.message]);
        case 'not_committed':
          return failure(call.name, {
            code: 'skill_persistence_not_committed',
            message: 'Skill activation was not committed; retry with the same call identity.',
            retryable: true,
          });
        case 'uncertain':
          return failure(call.name, {
            code: 'archive_io_uncertain',
            message: 'Skill activation has an uncertain archive outcome.',
            retryable: false,
          });
        case 'rejected':
          return failure(call.name, {
            code: toToolErrorCode(result.code),
            message: result.message,
            retryable: result.code === 'stale_skill_definition',
          });
      }
    },
    readSkillResource: async function* (call, context) {
      yield* EMPTY_CONTROL_EVENTS;
      const result = await options.runtime.readSkillResource({
        runId: context.environment.runSnapshotId,
        name: call.input.name,
        path: call.input.path,
        mode: call.input.mode,
        ...(context.assertCanExecute === undefined ? {} : { assertCanExecute: context.assertCanExecute }),
      });
      return result.ok
        ? success(call.name, result.data)
        : failure(call.name, {
            code: toToolErrorCode(result.code),
            message: result.message,
            retryable: result.retryable,
          });
    },
  };
}

function toToolErrorCode(code: string): ToolErrorCode {
  switch (code) {
    case 'skill_not_found':
    case 'skill_not_shared':
    case 'stale_skill_definition':
    case 'active_skill_budget_exceeded':
    case 'skill_persistence_not_committed':
    case 'archive_io_uncertain':
    case 'skill_not_active':
    case 'skill_resource_unavailable':
    case 'invalid_resource_path':
    case 'skill_resource_not_found':
    case 'skill_resource_not_file':
    case 'stale_skill_package':
    case 'stale_skill_resource':
    case 'materialization_required':
    case 'materialization_unavailable':
    case 'materialization_failed':
      return code;
    default:
      return 'tool_internal_error';
  }
}

function success(
  toolName: string,
  data: unknown,
  continuationMessages?: readonly ProviderTextMessage[],
): ControlToolExecutionResult {
  return {
    ok: true,
    toolName,
    data,
    meta: { durationMs: 0, timedOut: false },
    ...(continuationMessages === undefined ? {} : { continuationMessages }),
  };
}

function failure(toolName: string, error: ToolExecutionError): ToolExecutionResult {
  return { ok: false, toolName, error, meta: { durationMs: 0, timedOut: false } };
}
