import type {
  ChatMessage as ProviderChatMessage,
  ProviderAssistantToolCallMessage,
  ProviderTextMessage,
  ProviderTextProvenance,
  ProviderToolResultMessage,
} from '../providers/types.js';
import type { ProviderToolCall } from '../tools/types.js';
import type { ChatMessage as SessionChatMessage } from './types.js';

export function cloneProviderMessage(message: ProviderChatMessage): ProviderChatMessage {
  if ('toolCalls' in message) {
    return { ...message, toolCalls: message.toolCalls.map((call) => ({ ...call })) };
  }
  return { ...message };
}

export interface ArchivedUi {
  id: string;
  createdAt: number;
  author: 'user' | 'agent';
}

export type ArchivedTextMessage = ProviderTextMessage & {
  _ts: number;
  _ui?: ArchivedUi;
};

export type ArchivedToolCallMessage = ProviderAssistantToolCallMessage & {
  _ts: number;
};

export type ArchivedToolResultMessage = ProviderToolResultMessage & {
  _ts: number;
};

export type ArchivedSessionMessage = ArchivedTextMessage | ArchivedToolCallMessage | ArchivedToolResultMessage;

export type LegacySessionArchiveActivity =
  | { type: 'steer'; id: string; runId: string; text: string; createdAt: number }
  | { type: 'run.stopped'; runId: string; createdAt: number }
  | { type: 'review.result'; reviewId: string; content: unknown; createdAt: number };

interface SkillActivityBase {
  recordId: string;
  name: string;
  sourceId: string;
  packageHash: string;
  createdAt: number;
}

export type SkillSessionArchiveActivity =
  | (SkillActivityBase & { type: 'skill.activated' })
  | (SkillActivityBase & { type: 'skill.updated'; previousPackageHash: string })
  | (SkillActivityBase & { type: 'skill.deactivated'; reason: string })
  | (SkillActivityBase & { type: 'skill.invalidated'; reason: string })
  | (SkillActivityBase & {
      type: 'skill.run.started';
      skillRunId: string;
      childArchiveRef: string;
    })
  | (SkillActivityBase & {
      type: 'skill.run.interrupted';
      skillRunId: string;
      childArchiveRef: string;
      reason: string;
    })
  | (SkillActivityBase & {
      type: 'skill.run.completed';
      skillRunId: string;
      childArchiveRef: string;
      summary: string;
      fallback: boolean;
    })
  | (SkillActivityBase & {
      type: 'skill.run.failed';
      skillRunId: string;
      childArchiveRef: string;
      reason: string;
    })
  | (SkillActivityBase & {
      type: 'skill.run.stopped';
      skillRunId: string;
      childArchiveRef: string;
      reason: string;
    });

export type SkillTerminalArchiveActivity = Extract<
  SkillSessionArchiveActivity,
  { type: 'skill.run.completed' | 'skill.run.failed' | 'skill.run.stopped' }
>;

export type SessionArchiveActivity = LegacySessionArchiveActivity | SkillSessionArchiveActivity;

export interface SkillInvocationArchiveMessage extends ProviderTextMessage {
  role: 'user';
  provenance: 'skill-invocation';
  uiText: string;
}

export interface SkillResultArchiveMessage extends ProviderTextMessage {
  role: 'assistant';
  provenance: 'skill-result';
  uiText: string;
}

export interface SkillTurnEnvelopeInput {
  schemaVersion: 1;
  transactionId: string;
  invocation: SkillInvocationArchiveMessage;
  summary: SkillResultArchiveMessage;
  result: SkillTerminalArchiveActivity;
}

export interface ArchivedSkillTurnEnvelope {
  _record: 'skill-turn';
  schemaVersion: 1;
  transactionId: string;
  invocation: ArchivedTextMessage & SkillInvocationArchiveMessage;
  summary: ArchivedTextMessage & SkillResultArchiveMessage;
  result: SkillTerminalArchiveActivity;
  _ts: number;
}

export function parseArchivedSessionMessage(value: unknown): ArchivedSessionMessage | undefined {
  if (!isRecord(value) || !isTimestamp(value['_ts']) || typeof value['content'] !== 'string') {
    return undefined;
  }
  if (Object.hasOwn(value, '_record') || Object.hasOwn(value, '_activity')) {
    return undefined;
  }

  if (value['role'] === 'tool') {
    if (
      typeof value['toolCallId'] !== 'string' ||
      value['toolCallId'].length === 0 ||
      typeof value['toolName'] !== 'string' ||
      value['toolName'].length === 0 ||
      typeof value['isError'] !== 'boolean'
    ) {
      return undefined;
    }
    return {
      role: 'tool',
      toolCallId: value['toolCallId'],
      toolName: value['toolName'],
      content: value['content'],
      isError: value['isError'],
      _ts: value['_ts'],
    };
  }

  if (value['role'] !== 'user' && value['role'] !== 'assistant') {
    return undefined;
  }

  if (value['role'] === 'assistant' && value['toolCalls'] !== undefined) {
    const toolCalls = parseToolCalls(value['toolCalls']);
    if (toolCalls === undefined) {
      return undefined;
    }
    return {
      role: 'assistant',
      content: value['content'],
      toolCalls,
      _ts: value['_ts'],
    };
  }

  const ui = value['_ui'] === undefined ? undefined : parseArchivedUi(value['_ui'], value['role']);
  if (value['_ui'] !== undefined && ui === undefined) return undefined;
  const provenance = parseTextProvenance(value['provenance'], value['role']);
  if (value['provenance'] !== undefined && provenance === undefined) return undefined;
  const uiText = value['uiText'];
  if (uiText !== undefined && typeof uiText !== 'string') return undefined;
  if ((provenance === 'skill-invocation' || provenance === 'skill-result') && typeof uiText !== 'string') {
    return undefined;
  }
  return {
    role: value['role'],
    content: value['content'],
    _ts: value['_ts'],
    ...(ui !== undefined ? { _ui: ui } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(typeof uiText === 'string' ? { uiText } : {}),
  };
}

export function toProviderMessage(message: ArchivedSessionMessage): ProviderChatMessage {
  if (message.role === 'tool') {
    return {
      role: 'tool',
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      content: message.content,
      isError: message.isError,
    };
  }
  if ('toolCalls' in message) {
    return {
      role: 'assistant',
      content: message.content,
      toolCalls: message.toolCalls.map((call) => ({ ...call })),
    };
  }
  return {
    role: message.role,
    content: message.content,
    ...(message.provenance !== undefined ? { provenance: message.provenance } : {}),
    ...(message.uiText !== undefined ? { uiText: message.uiText } : {}),
  };
}

export function toSessionMessage(message: ArchivedSessionMessage): SessionChatMessage | undefined {
  if (message.role === 'tool' || 'toolCalls' in message) {
    return undefined;
  }
  if (message._ui === undefined || message.provenance === 'steer') {
    return undefined;
  }
  return {
    id: message._ui.id,
    role: message.role,
    parts: [{ type: 'text', text: message.uiText ?? message.content }],
    createdAt: message._ui.createdAt,
  };
}

export function createArchivedSkillTurnEnvelope(input: SkillTurnEnvelopeInput): ArchivedSkillTurnEnvelope {
  const snapshot = structuredClone(input);
  const timestamp = snapshot.result.createdAt;
  const candidate: ArchivedSkillTurnEnvelope = {
    _record: 'skill-turn',
    schemaVersion: 1,
    transactionId: snapshot.transactionId,
    invocation: {
      ...snapshot.invocation,
      _ts: timestamp,
      _ui: {
        id: `skill-user-${snapshot.transactionId}`,
        createdAt: timestamp,
        author: 'user',
      },
    },
    summary: {
      ...snapshot.summary,
      _ts: timestamp,
      _ui: {
        id: `skill-assistant-${snapshot.transactionId}`,
        createdAt: timestamp,
        author: 'agent',
      },
    },
    result: snapshot.result,
    _ts: timestamp,
  };
  const parsed = parseArchivedSkillTurnEnvelope(candidate);
  if (parsed === undefined) {
    throw new TypeError('Invalid skill-turn envelope.');
  }
  return parsed;
}

export function parseArchivedSkillTurnEnvelope(value: unknown): ArchivedSkillTurnEnvelope | undefined {
  if (
    !isRecord(value) ||
    value['_record'] !== 'skill-turn' ||
    value['schemaVersion'] !== 1 ||
    !isStableId(value['transactionId']) ||
    !isTimestamp(value['_ts'])
  ) {
    return undefined;
  }

  const invocation = parseArchivedSessionMessage(value['invocation']);
  const summary = parseArchivedSessionMessage(value['summary']);
  const result = parseSkillActivityPayload(value['result']);
  if (
    invocation === undefined ||
    invocation.role !== 'user' ||
    'toolCalls' in invocation ||
    invocation.provenance !== 'skill-invocation' ||
    invocation.uiText === undefined ||
    invocation._ui === undefined ||
    summary === undefined ||
    summary.role !== 'assistant' ||
    'toolCalls' in summary ||
    summary.provenance !== 'skill-result' ||
    summary.uiText === undefined ||
    summary._ui === undefined ||
    result === undefined ||
    (result.type !== 'skill.run.completed' &&
      result.type !== 'skill.run.failed' &&
      result.type !== 'skill.run.stopped')
  ) {
    return undefined;
  }
  if (
    invocation._ts !== value['_ts'] ||
    invocation._ui.createdAt !== invocation._ts ||
    summary._ts !== value['_ts'] ||
    summary._ui.createdAt !== summary._ts ||
    result.createdAt !== value['_ts']
  ) {
    return undefined;
  }

  return {
    _record: 'skill-turn',
    schemaVersion: 1,
    transactionId: value['transactionId'],
    invocation: invocation as ArchivedSkillTurnEnvelope['invocation'],
    summary: summary as ArchivedSkillTurnEnvelope['summary'],
    result,
    _ts: value['_ts'],
  };
}

export function archiveSessionActivity(activity: SessionArchiveActivity): Record<string, unknown> {
  const snapshot = structuredClone(activity);
  const candidate: Record<string, unknown> = {
    _activity: snapshot.type,
    ...(snapshot.type.startsWith('skill.') ? { schemaVersion: 1 } : {}),
    ...snapshot,
    _ts: snapshot.createdAt,
  };
  const parsed = parseSessionArchiveActivity(candidate);
  if (parsed === undefined) {
    throw new TypeError(`Invalid session archive activity: ${snapshot.type}`);
  }
  return {
    _activity: parsed.type,
    ...(parsed.type.startsWith('skill.') ? { schemaVersion: 1 } : {}),
    ...parsed,
    _ts: parsed.createdAt,
  };
}

export function parseSessionArchiveActivity(value: unknown): SessionArchiveActivity | undefined {
  if (!isRecord(value) || value['_activity'] !== value['type'] || !isTimestamp(value['createdAt'])) {
    return undefined;
  }
  if (value['type'] === 'steer') {
    if (
      !isStableId(value['id']) ||
      !isStableId(value['runId']) ||
      typeof value['text'] !== 'string' ||
      value['text'].length === 0
    ) {
      return undefined;
    }
    return {
      type: 'steer',
      id: value['id'],
      runId: value['runId'],
      text: value['text'],
      createdAt: value['createdAt'],
    };
  }
  if (value['type'] === 'run.stopped') {
    if (!isStableId(value['runId'])) return undefined;
    return { type: 'run.stopped', runId: value['runId'], createdAt: value['createdAt'] };
  }
  if (value['type'] === 'review.result') {
    if (!isStableId(value['reviewId']) || !('content' in value)) return undefined;
    return {
      type: 'review.result',
      reviewId: value['reviewId'],
      content: structuredClone(value['content']),
      createdAt: value['createdAt'],
    };
  }
  if (value['schemaVersion'] !== 1) return undefined;
  return parseSkillActivityPayload(value);
}

function parseToolCalls(value: unknown): ProviderToolCall[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const ids = new Set<string>();
  const calls: ProviderToolCall[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item['id'] !== 'string' ||
      item['id'].length === 0 ||
      ids.has(item['id']) ||
      typeof item['name'] !== 'string' ||
      item['name'].length === 0 ||
      typeof item['argumentsText'] !== 'string'
    ) {
      return undefined;
    }
    ids.add(item['id']);
    calls.push({ id: item['id'], name: item['name'], argumentsText: item['argumentsText'] });
  }
  return calls;
}

function parseArchivedUi(value: unknown, role: 'user' | 'assistant'): ArchivedUi | undefined {
  const author = role === 'user' ? 'user' : 'agent';
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    value['id'].length === 0 ||
    !isTimestamp(value['createdAt']) ||
    value['author'] !== author
  ) {
    return undefined;
  }
  return { id: value['id'], createdAt: value['createdAt'], author };
}

function parseTextProvenance(value: unknown, role: 'user' | 'assistant'): ProviderTextProvenance | undefined {
  if (value === undefined) return undefined;
  if (value === 'steer' || value === 'skill-invocation') {
    return role === 'user' ? value : undefined;
  }
  if (value === 'skill-result') {
    return role === 'assistant' ? value : undefined;
  }
  return undefined;
}

function parseSkillActivityPayload(value: unknown): SkillSessionArchiveActivity | undefined {
  if (
    !isRecord(value) ||
    !isStableId(value['recordId']) ||
    !isStableId(value['name']) ||
    !isStableId(value['sourceId']) ||
    !isSha256(value['packageHash']) ||
    !isTimestamp(value['createdAt'])
  ) {
    return undefined;
  }
  const base = {
    recordId: value['recordId'],
    name: value['name'],
    sourceId: value['sourceId'],
    packageHash: value['packageHash'],
    createdAt: value['createdAt'],
  };
  switch (value['type']) {
    case 'skill.activated':
      return { type: 'skill.activated', ...base };
    case 'skill.updated':
      return isSha256(value['previousPackageHash'])
        ? { type: 'skill.updated', ...base, previousPackageHash: value['previousPackageHash'] }
        : undefined;
    case 'skill.deactivated':
      return isNonEmptyString(value['reason'])
        ? { type: 'skill.deactivated', ...base, reason: value['reason'] }
        : undefined;
    case 'skill.invalidated':
      return isNonEmptyString(value['reason'])
        ? { type: 'skill.invalidated', ...base, reason: value['reason'] }
        : undefined;
    case 'skill.run.started': {
      const run = parseSkillRunFields(value);
      return run === undefined ? undefined : { type: 'skill.run.started', ...base, ...run };
    }
    case 'skill.run.interrupted': {
      const run = parseSkillRunFields(value);
      return run === undefined || !isNonEmptyString(value['reason'])
        ? undefined
        : { type: 'skill.run.interrupted', ...base, ...run, reason: value['reason'] };
    }
    case 'skill.run.completed': {
      const run = parseSkillRunFields(value);
      if (run === undefined || typeof value['summary'] !== 'string' || typeof value['fallback'] !== 'boolean') {
        return undefined;
      }
      return {
        type: 'skill.run.completed',
        ...base,
        ...run,
        summary: value['summary'],
        fallback: value['fallback'],
      };
    }
    case 'skill.run.failed': {
      const run = parseSkillRunFields(value);
      return run === undefined || !isNonEmptyString(value['reason'])
        ? undefined
        : { type: 'skill.run.failed', ...base, ...run, reason: value['reason'] };
    }
    case 'skill.run.stopped': {
      const run = parseSkillRunFields(value);
      return run === undefined || !isNonEmptyString(value['reason'])
        ? undefined
        : { type: 'skill.run.stopped', ...base, ...run, reason: value['reason'] };
    }
    default:
      return undefined;
  }
}

function parseSkillRunFields(value: Record<string, unknown>): { skillRunId: string; childArchiveRef: string } | undefined {
  if (!isStableId(value['skillRunId']) || !isSafeChildArchiveRef(value['childArchiveRef'])) {
    return undefined;
  }
  return { skillRunId: value['skillRunId'], childArchiveRef: value['childArchiveRef'] };
}

function isSafeChildArchiveRef(value: unknown): value is string {
  if (!isNonEmptyString(value) || value.length > 1024 || value.includes('\\') || value.startsWith('/')) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(value) || hasControlCharacter(value)) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function isStableId(value: unknown): value is string {
  return isNonEmptyString(value) && value.length <= 256 && !hasControlCharacter(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
