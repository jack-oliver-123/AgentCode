import type { PublicError } from '../../shared/errors.js';

export type AgentMode = 'default' | 'plan';
export type PermissionMode = 'strict' | 'normal' | 'auto' | 'yolo';
export type EffectivePermissionMode = 'readonly' | PermissionMode;
export type RunPhase = 'idle' | 'streaming' | 'tool_running' | 'awaiting_permission' | 'retry_backoff';

export interface NoticeDescriptor {
  id: string;
  level: 'info' | 'warn' | 'error';
  text: string;
  ttlMs?: number;
}

export interface PanelDescriptor {
  id: string;
  kind: 'help' | 'status' | 'session' | 'memory' | 'permission' | 'review' | 'skill' | 'custom';
  title: string;
  data: unknown;
}

export type SkillWatchState = 'static' | 'ready' | 'degraded' | 'reloading';

export interface SkillStatusCounts {
  available: number;
  active: number;
  shadowed: number;
  quarantined: number;
  commandConflicts: number;
  watchErrors: number;
}

export interface SkillRuntimeSnapshot {
  catalogGeneration: number;
  counts: SkillStatusCounts;
  activeNames: readonly string[];
  watchState: SkillWatchState;
  activeChild?: {
    name: string;
    runId: string;
  };
  fault?: 'archive_io_uncertain';
}

export interface SkillPanelDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  recoverable: boolean;
  field?: string;
  name?: string;
}

export interface SkillPanelAvailableEntry {
  name: string;
  description: string;
  source: string;
  execution: 'shared' | 'isolated';
  packageHash: string;
  shortCommand: boolean;
}

export interface SkillPanelActiveEntry {
  name: string;
  source: string;
  execution: 'shared' | 'isolated';
  packageHash: string;
  current: boolean;
}

export interface SkillPanelCandidateEntry {
  name: string;
  source: string;
  diagnostics: readonly SkillPanelDiagnostic[];
}

export interface SkillPanelSnapshot {
  generation: number;
  watch: {
    state: SkillWatchState;
    errors: readonly SkillPanelDiagnostic[];
  };
  counts: Omit<SkillStatusCounts, 'watchErrors'>;
  available: readonly SkillPanelAvailableEntry[];
  active: readonly SkillPanelActiveEntry[];
  shadowed: readonly SkillPanelCandidateEntry[];
  quarantined: readonly SkillPanelCandidateEntry[];
  commandConflicts: readonly SkillPanelDiagnostic[];
  diagnostics: readonly SkillPanelDiagnostic[];
  activeChild?: {
    name: string;
    runId: string;
    packageHash: string;
  };
  fault?: 'archive_io_uncertain';
  truncated: Readonly<Record<string, boolean>>;
}

export interface InteractionDescriptor {
  id: string;
  kind: string;
  data: unknown;
}

export interface CommandOutput {
  id: string;
  command: string;
  content: string;
  createdAt: number;
}

export interface CommandErrorSnapshot {
  code: string;
  message: string;
  at: number;
}

export interface SessionSnapshot {
  id: string;
  name?: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  resumed: boolean;
  agentMode: AgentMode;
  selectedPermissionMode: PermissionMode;
  archivePath: string;
}

export interface RunSnapshot {
  id?: string;
  phase: RunPhase;
  reviewActive: boolean;
}

export interface QueueSnapshot {
  count: number;
  paused: boolean;
  draining: boolean;
  version: number;
}

export interface PermissionSnapshot {
  selectedMode: PermissionMode;
  effectiveMode: EffectivePermissionMode;
  generation: number;
  counts: { session: number; project: number; global: number };
}

export interface AuditEvent {
  id: string;
  operation: string;
  createdAt: number;
  data: Readonly<Record<string, unknown>>;
}

export interface AppSnapshot {
  revision: number;
  mode: AgentMode;
  displayMode: AgentMode | 'review';
  run: RunSnapshot;
  queue: QueueSnapshot;
  permissions: PermissionSnapshot;
  skills: SkillRuntimeSnapshot;
  session?: SessionSnapshot;
  notice?: NoticeDescriptor;
  panel?: PanelDescriptor;
  interaction?: InteractionDescriptor;
  commandOutputs: readonly CommandOutput[];
  commandError?: CommandErrorSnapshot;
  agentError?: PublicError;
  audit: readonly AuditEvent[];
  chat: import('../../session/types.js').ChatSessionState;
}

export type AppEvent =
  | { type: 'notice.shown'; notice: NoticeDescriptor }
  | { type: 'notice.cleared'; id?: string }
  | { type: 'panel.opened'; panel: PanelDescriptor }
  | { type: 'panel.closed'; id?: string }
  | { type: 'interaction.opened'; interaction: InteractionDescriptor }
  | { type: 'interaction.closed'; id: string }
  | { type: 'command.output.appended'; output: CommandOutput }
  | { type: 'command.error'; error: CommandErrorSnapshot }
  | { type: 'command.error.cleared' }
  | { type: 'agent.error'; error: PublicError }
  | { type: 'agent.error.cleared' }
  | { type: 'mode.changed'; mode: AgentMode }
  | { type: 'review.started'; runId: string }
  | { type: 'review.finished' }
  | { type: 'run.changed'; run: RunSnapshot }
  | { type: 'queue.changed'; queue: QueueSnapshot }
  | { type: 'permission.changed'; permissions: PermissionSnapshot }
  | { type: 'skills.changed'; sessionId: string; skills: SkillRuntimeSnapshot }
  | { type: 'session.activated'; session: SessionSnapshot; queue?: QueueSnapshot; skills?: SkillRuntimeSnapshot }
  | { type: 'session.updated'; session: SessionSnapshot; queue?: QueueSnapshot; skills?: SkillRuntimeSnapshot }
  | { type: 'session.renamed'; sessionId: string; name: string; updatedAt: number }
  | { type: 'audit.appended'; event: AuditEvent }
  | { type: 'chat.changed'; state: import('../../session/types.js').ChatSessionState };

export interface AppRuntimeOptions {
  mode: AgentMode;
  session?: SessionSnapshot;
  queue?: QueueSnapshot;
  permissions?: PermissionSnapshot;
  skills?: SkillRuntimeSnapshot;
  chat?: import('../../session/types.js').ChatSessionState;
}

export type AppRuntimeListener = (snapshot: AppSnapshot, event: AppEvent) => void;
