import {
  ACTIVATE_SKILL_TOOL_NAME,
  READ_SKILL_RESOURCE_TOOL_NAME,
  RESERVED_CONTROL_TOOL_NAMES,
  type ReservedControlToolName,
} from '../tools/scopedRegistry.js';
import type { ProviderTextMessage } from '../providers/types.js';
import type {
  ProviderToolCall,
  ProviderToolDeclaration,
  ToolExecutionResult,
} from '../tools/types.js';

export {
  ACTIVATE_SKILL_TOOL_NAME,
  READ_SKILL_RESOURCE_TOOL_NAME,
  RESERVED_CONTROL_TOOL_NAMES,
};

export interface ActivateSkillControlInput {
  readonly name: string;
}

export interface ReadSkillResourceControlInput {
  readonly name: string;
  readonly path: string;
  readonly mode: 'content' | 'materialize';
}

export interface ControlToolInputByName {
  readonly [ACTIVATE_SKILL_TOOL_NAME]: ActivateSkillControlInput;
  readonly [READ_SKILL_RESOURCE_TOOL_NAME]: ReadSkillResourceControlInput;
}

export interface ValidatedControlToolCall<TName extends ReservedControlToolName> {
  readonly id: string;
  readonly name: TName;
  readonly input: ControlToolInputByName[TName];
}

export type ControlToolExecutionResult = ToolExecutionResult & {
  /** Internal messages appended after paired tool results and hidden from tool result payloads/events. */
  readonly continuationMessages?: readonly ProviderTextMessage[];
};

export type AgentControlToolHandler<
  TName extends ReservedControlToolName,
  TContext,
  TEvent,
> = (
  call: ValidatedControlToolCall<TName>,
  context: TContext,
) => AsyncGenerator<TEvent, ControlToolExecutionResult>;

export interface ControlToolHandlers<TContext, TEvent> {
  readonly activateSkill: AgentControlToolHandler<
    typeof ACTIVATE_SKILL_TOOL_NAME,
    TContext,
    TEvent
  >;
  readonly readSkillResource: AgentControlToolHandler<
    typeof READ_SKILL_RESOURCE_TOOL_NAME,
    TContext,
    TEvent
  >;
}

export interface ControlToolPort<TContext, TEvent> {
  getProviderDeclarations(): readonly ProviderToolDeclaration[];
  isControlTool(name: string): name is ReservedControlToolName;
  dispatch(
    call: ProviderToolCall,
    context: TContext,
  ): AsyncGenerator<TEvent, ControlToolExecutionResult>;
}
