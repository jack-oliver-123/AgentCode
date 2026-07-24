import type { CommandContext } from '../context.js';
import type {
  SkillPanelActiveEntry,
  SkillPanelAvailableEntry,
  SkillPanelCandidateEntry,
  SkillPanelDiagnostic,
  SkillPanelSnapshot,
} from '../../app/runtime/types.js';
import { CommandError } from '../errors.js';
import type {
  SkillCommandCandidateSummary,
  SkillCommandDiagnostic,
  SkillCommandEntry,
  SkillCommandSnapshot,
} from '../skillRegistry.js';
import type { CommandAction, CommandDefinition, CommandRegistryView, CommandResult } from '../types.js';
import type { BuiltinOperation } from './operations.js';

export function handleBuiltin(
  context: CommandContext,
  operation: BuiltinOperation,
  commandRegistry: CommandRegistryView<CommandDefinition>,
  skillCommands?: SkillCommandSnapshot,
): CommandResult {
  const commands = commandRegistry.capture?.() ?? commandRegistry;
  const key = (suffix: string): string => `${context.executionId}:${suffix}`;
  switch (operation.kind) {
    case 'help.open':
      return handled({
        type: 'open_panel', idempotencyKey: key('help'),
        panel: { id: key('help-panel'), kind: 'help', title: 'Commands', data: commands.listVisible().map((command) => command.metadata) },
      });
    case 'help.detail': {
      const command = commands.lookup(operation.command);
      return command === undefined || command.metadata.hidden
        ? rejected('unknown_command', `未知命令 /${operation.command}。使用 /help 查看可用命令。`)
        : handled({
            type: 'open_panel', idempotencyKey: key('help-detail'),
            panel: { id: key('help-detail-panel'), kind: 'help', title: `/${command.metadata.name}`, data: command.metadata },
          });
    }
    case 'compact':
      return handled({ type: 'compact', idempotencyKey: key('compact'), ...(operation.instructions !== undefined ? { instructions: operation.instructions } : {}) });
    case 'clear':
      return handled({ type: 'create_session', idempotencyKey: key('clear'), ...(operation.name !== undefined ? { name: operation.name } : {}) });
    case 'mode.plan':
      return handled(
        { type: 'set_agent_mode', idempotencyKey: key('mode'), mode: 'plan' },
        ...(operation.prompt !== undefined
          ? [{ type: 'submit_prompt' as const, idempotencyKey: key('prompt'), text: operation.prompt, agentMode: 'plan' as const }]
          : []),
      );
    case 'mode.default':
      return handled(
        { type: 'set_agent_mode', idempotencyKey: key('mode'), mode: 'default' },
        ...(operation.prompt !== undefined
          ? [{ type: 'submit_prompt' as const, idempotencyKey: key('prompt'), text: operation.prompt, agentMode: 'default' as const }]
          : []),
      );
    case 'session.picker':
      return handled({
        type: 'open_interaction',
        idempotencyKey: key('sessions'),
        request: {
          kind: 'session-picker',
          idempotencyKey: key('session-picker'),
          sessionId: context.session.id,
          operation: 'session.picker',
          activeRunPolicy: 'reject',
          allowedInReadonly: false,
          choices: context.sessions,
        },
      });
    case 'session.current':
      return handled({ type: 'append_command_output', idempotencyKey: key('session-current'), command: 'session', content: JSON.stringify({ ...context.session, queueCount: context.queue.items.length }, null, 2) });
    case 'session.resume':
      return handled({ type: 'activate_session', idempotencyKey: key('session-resume'), sessionId: operation.target });
    case 'session.rename':
      return handled({ type: 'rename_session', idempotencyKey: key('session-rename'), sessionId: context.session.id, name: operation.name });
    case 'memory.picker':
      return handled({
        type: 'open_panel', idempotencyKey: key('memory'),
        panel: { id: key('memory-panel'), kind: 'memory', title: 'Memory', data: context.memory },
      });
    case 'memory.status':
      return handled({ type: 'append_command_output', idempotencyKey: key('memory-status'), command: 'memory', content: JSON.stringify(context.memory.status, null, 2) });
    case 'memory.show':
      return handled({ type: 'show_memory', idempotencyKey: key('memory-show'), scope: operation.scope, entry: operation.entry });
    case 'memory.delete':
      return handled({ type: 'request_memory_delete', idempotencyKey: key('memory-delete'), scope: operation.scope, entry: operation.entry });
    case 'permission.panel':
      return handled({
        type: 'open_panel', idempotencyKey: key('permission'),
        panel: { id: key('permission-panel'), kind: 'permission', title: 'Permissions', data: { snapshot: context.permissions, rules: context.permissionRules } },
      });
    case 'permission.status':
      return handled({ type: 'append_command_output', idempotencyKey: key('permission-status'), command: 'permission', content: JSON.stringify(context.permissions, null, 2) });
    case 'permission.mode':
      return handled({ type: 'set_permission_mode', idempotencyKey: key('permission-mode'), mode: operation.mode });
    case 'permission.rules':
      return handled({
        type: 'open_panel', idempotencyKey: key('permission-rules'),
        panel: { id: key('permission-rules-panel'), kind: 'permission', title: 'Permission rules', data: operation.scope === undefined ? context.permissionRules : context.permissionRules.filter((rule) => rule.scope === operation.scope) },
      });
    case 'permission.remove': {
      const rule = context.permissionRules.find(
        (candidate) => candidate.scope === operation.scope && candidate.id === operation.ruleId,
      );
      return rule === undefined
        ? rejected('target_changed', `权限规则不存在或已变化：${operation.ruleId}`)
        : handled({
            type: 'request_permission_rule_remove',
            idempotencyKey: key('permission-remove'),
            scope: operation.scope,
            ruleId: operation.ruleId,
            expectedGeneration: context.permissions.generation,
            expectedFingerprint: rule.fingerprint,
          });
    }
    case 'status.open':
      return handled({ type: 'open_panel', idempotencyKey: key('status'), panel: { id: key('status-panel'), kind: 'status', title: 'Status', data: context.status } });
    case 'review.worktree':
      return handled({ type: 'start_review', idempotencyKey: key('review'), target: { kind: 'worktree', ...(operation.focus !== undefined ? { focus: operation.focus } : {}) } });
    case 'review.branch':
      return handled({ type: 'start_review', idempotencyKey: key('review'), target: { kind: 'branch', branch: operation.branch, ...(operation.focus !== undefined ? { focus: operation.focus } : {}) } });
    case 'review.pr':
      return handled({ type: 'start_review', idempotencyKey: key('review'), target: { kind: 'pr', target: operation.target, ...(operation.focus !== undefined ? { focus: operation.focus } : {}) } });
    case 'skill.invoke':
      return handled({
        type: 'invoke_skill',
        idempotencyKey: key(`skill-${operation.name}`),
        sessionId: context.session.id,
        name: operation.name,
        sourceId: operation.sourceId,
        packageHash: operation.packageHash,
        catalogGeneration: operation.catalogGeneration,
        rawArguments: operation.rawArguments,
        argv: operation.argv,
        uiText: operation.uiText,
      });
    case 'skills.list': {
      const snapshot = currentSkillSnapshot(skillCommands, operation.catalogGeneration);
      if (snapshot instanceof CommandError) return { kind: 'rejected', error: snapshot };
      return handled({
        type: 'open_panel',
        idempotencyKey: key('skills-list'),
        panel: {
          id: key('skills-panel'),
          kind: 'skill',
          title: 'Skills',
          data: createSkillPanelSnapshot(snapshot, context.skillSession),
        },
      });
    }
    case 'skills.status': {
      const snapshot = currentSkillSnapshot(skillCommands, operation.catalogGeneration);
      if (snapshot instanceof CommandError) return { kind: 'rejected', error: snapshot };
      return handled({
        type: 'append_command_output',
        idempotencyKey: key('skills-status'),
        command: 'skills',
        content: serializeSkillStatus(snapshot, context.skillSession),
      });
    }
    case 'skills.show': {
      const snapshot = currentSkillSnapshot(skillCommands, operation.catalogGeneration);
      if (snapshot instanceof CommandError) return { kind: 'rejected', error: snapshot };
      const skill = snapshot.getSkill(operation.name);
      return skill === undefined
        ? rejected('target_changed', `Skill changed before display: ${operation.name}`)
        : handled({
            type: 'append_command_output',
            idempotencyKey: key('skills-show'),
            command: 'skills',
            content: serializeSkillProjection(projectAvailableSkill(skill)),
          });
    }
    case 'skills.deactivate': {
      const snapshot = currentSkillSnapshot(skillCommands, operation.catalogGeneration);
      if (snapshot instanceof CommandError) return { kind: 'rejected', error: snapshot };
      return handled({
        type: 'deactivate_skill',
        idempotencyKey: key('skills-deactivate'),
        sessionId: context.session.id,
        catalogGeneration: snapshot.generation,
        ...(operation.name === undefined ? {} : { name: operation.name }),
        ...(operation.all === undefined ? {} : { all: operation.all }),
      });
    }
    case 'skills.reload':
      return handled({ type: 'reload_skills', idempotencyKey: key('skills-reload') });
    case 'stop':
      return context.app.run.phase === 'idle'
        ? rejected('no_active_run', '当前没有可停止的运行。')
        : handled({ type: 'stop_run', idempotencyKey: key('stop') });
    case 'steer':
      return context.app.run.phase === 'idle'
        ? rejected('no_active_run', '当前没有可接收 Steer 的运行。')
        : handled({ type: 'steer', idempotencyKey: key('steer'), text: operation.text });
    case 'queue.add':
      return handled({ type: 'queue_add', idempotencyKey: key('queue-add'), text: operation.text });
    case 'queue.list':
      return handled({ type: 'append_command_output', idempotencyKey: key('queue-list'), command: 'queue', content: JSON.stringify(context.queue, null, 2) });
    case 'queue.run':
      return handled({ type: 'queue_run', idempotencyKey: key('queue-run') });
    case 'queue.remove':
      return handled({ type: 'request_queue_remove', idempotencyKey: key('queue-remove'), index: operation.index, expectedVersion: context.queue.version });
    case 'queue.clear':
      return handled({ type: 'request_queue_clear', idempotencyKey: key('queue-clear'), expectedVersion: context.queue.version });
  }
}

function currentSkillSnapshot(
  skills: SkillCommandSnapshot | undefined,
  expectedGeneration: number,
): SkillCommandSnapshot | CommandError {
  const snapshot = skills?.capture();
  return snapshot === undefined || snapshot.generation !== expectedGeneration
    ? new CommandError('target_changed', 'Skill catalog changed before command handling; retry the command.')
    : snapshot;
}

const MAX_SKILL_STATUS_ITEMS = 100;
const MAX_SKILL_STATUS_OUTPUT_BYTES = 64 * 1024;
const MAX_SKILL_STATUS_TEXT_BYTES = 512;
const MAX_SKILL_DESCRIPTION_BYTES = 4 * 1024;

function serializeSkillStatus(
  snapshot: SkillCommandSnapshot,
  session: CommandContext['skillSession'],
): string {
  return serializeSkillProjection(projectSkillStatus(snapshot, session), [
    ['available'],
    ['active'],
    ['shadowed'],
    ['quarantined'],
    ['commandConflicts'],
    ['diagnostics'],
    ['watch', 'errors'],
  ]);
}

function createSkillPanelSnapshot(
  snapshot: SkillCommandSnapshot,
  session: CommandContext['skillSession'],
): SkillPanelSnapshot {
  return JSON.parse(serializeSkillStatus(snapshot, session)) as SkillPanelSnapshot;
}

function projectSkillStatus(
  snapshot: SkillCommandSnapshot,
  session: CommandContext['skillSession'],
): SkillPanelSnapshot {
  const catalog = snapshot.catalog;
  const availableByTarget = new Map(
    catalog.available.map((entry) => [`${entry.name}\0${entry.sourceId}`, entry] as const),
  );
  const active = (session?.activeShared ?? []).slice(0, MAX_SKILL_STATUS_ITEMS).map((entry) => {
    const current = availableByTarget.get(`${entry.name}\0${entry.sourceId}`);
    return {
      name: boundedSkillText(entry.name),
      source: boundedSkillText(current?.sourceLabel ?? 'unavailable'),
      execution: 'shared' as const,
      packageHash: abbreviateHash(entry.packageHash),
      current: current?.packageHash === entry.packageHash,
    };
  });
  const conflictDiagnostics = catalog.diagnostics
    .filter((diagnostic) => diagnostic.code === 'short_command_conflict');
  const conflicts = conflictDiagnostics
    .slice(0, MAX_SKILL_STATUS_ITEMS)
    .map(projectDiagnostic);
  const watchDiagnostics = catalog.diagnostics
    .filter((diagnostic) => diagnostic.code.includes('watch') || diagnostic.code.includes('reload'));
  const watchErrors = watchDiagnostics
    .slice(0, MAX_SKILL_STATUS_ITEMS)
    .map(projectDiagnostic);

  return {
    generation: snapshot.generation,
    watch: {
      state: catalog.watchState,
      errors: watchErrors,
    },
    counts: {
      available: catalog.available.length,
      active: session?.activeShared.length ?? 0,
      shadowed: catalog.shadowed.length,
      quarantined: catalog.quarantined.length,
      commandConflicts: conflictDiagnostics.length,
    },
    available: catalog.available.slice(0, MAX_SKILL_STATUS_ITEMS).map(projectAvailableSkill),
    active,
    shadowed: catalog.shadowed.slice(0, MAX_SKILL_STATUS_ITEMS).map(projectCandidate),
    quarantined: catalog.quarantined.slice(0, MAX_SKILL_STATUS_ITEMS).map(projectCandidate),
    commandConflicts: conflicts,
    diagnostics: catalog.diagnostics.slice(0, MAX_SKILL_STATUS_ITEMS).map(projectDiagnostic),
    ...(session?.activeChild === undefined
      ? {}
      : {
          activeChild: {
            name: boundedSkillText(session.activeChild.name),
            runId: boundedSkillText(session.activeChild.skillRunId),
            packageHash: abbreviateHash(session.activeChild.packageHash),
          },
        }),
    ...(session?.fault === undefined ? {} : { fault: session.fault }),
    truncated: {
      available: catalog.available.length > MAX_SKILL_STATUS_ITEMS,
      active: (session?.activeShared.length ?? 0) > MAX_SKILL_STATUS_ITEMS,
      shadowed: catalog.shadowed.length > MAX_SKILL_STATUS_ITEMS,
      quarantined: catalog.quarantined.length > MAX_SKILL_STATUS_ITEMS,
      commandConflicts: conflictDiagnostics.length > MAX_SKILL_STATUS_ITEMS,
      watchErrors: watchDiagnostics.length > MAX_SKILL_STATUS_ITEMS,
      diagnostics: catalog.diagnostics.length > MAX_SKILL_STATUS_ITEMS,
    },
  };
}

function projectAvailableSkill(entry: SkillCommandEntry): SkillPanelAvailableEntry {
  return {
    name: boundedSkillText(entry.name),
    description: boundedSkillText(entry.description, MAX_SKILL_DESCRIPTION_BYTES),
    source: boundedSkillText(entry.sourceLabel),
    execution: entry.execution,
    packageHash: abbreviateHash(entry.packageHash),
    shortCommand: entry.shortCommand,
  };
}

function projectCandidate(entry: SkillCommandCandidateSummary): SkillPanelCandidateEntry {
  return {
    name: boundedSkillText(entry.name),
    source: boundedSkillText(entry.sourceLabel),
    diagnostics: entry.diagnostics.slice(0, 20).map(projectDiagnostic),
  };
}

function projectDiagnostic(
  diagnostic: SkillCommandDiagnostic | SkillCommandCandidateSummary['diagnostics'][number],
): SkillPanelDiagnostic {
  return {
    code: boundedSkillText(diagnostic.code),
    severity: diagnostic.severity,
    recoverable: diagnostic.recoverable,
    ...('field' in diagnostic && diagnostic.field !== undefined
      ? { field: boundedSkillText(diagnostic.field) }
      : {}),
    ...('name' in diagnostic && diagnostic.name !== undefined
      ? { name: boundedSkillText(diagnostic.name) }
      : {}),
  };
}

function abbreviateHash(hash: string): string {
  return hash.slice(0, 12);
}

function boundedSkillText(value: string, maxBytes = MAX_SKILL_STATUS_TEXT_BYTES): string {
  const sanitized = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ');
  if (Buffer.byteLength(sanitized, 'utf8') <= maxBytes) return sanitized;
  const suffix = '...';
  const contentBudget = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let bytes = 0;
  let result = '';
  for (const character of sanitized) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > contentBudget) break;
    result += character;
    bytes += characterBytes;
  }
  return `${result}${suffix}`;
}

function serializeSkillProjection(
  projection: object,
  arrayPaths: readonly (readonly string[])[] = [],
): string {
  let output = JSON.stringify(projection, null, 2);
  if (Buffer.byteLength(output, 'utf8') <= MAX_SKILL_STATUS_OUTPUT_BYTES) return output;

  const mutable = JSON.parse(output) as Record<string, unknown>;
  const truncated = isRecord(mutable.truncated) ? mutable.truncated : {};
  truncated.output = true;
  mutable.truncated = truncated;
  const arrays = arrayPaths
    .map((path) => arrayAtPath(mutable, path))
    .filter((value): value is unknown[] => value !== undefined);

  while (true) {
    output = JSON.stringify(mutable, null, 2);
    if (Buffer.byteLength(output, 'utf8') <= MAX_SKILL_STATUS_OUTPUT_BYTES) return output;
    const populated = arrays.filter((array) => array.length > 0);
    if (populated.length === 0) break;
    const largest = populated.reduce((current, candidate) => (
      Buffer.byteLength(JSON.stringify(candidate), 'utf8')
        > Buffer.byteLength(JSON.stringify(current), 'utf8')
        ? candidate
        : current
    ));
    largest.pop();
  }

  const fallback: Record<string, unknown> = {
    ...(typeof mutable.generation === 'number' ? { generation: mutable.generation } : {}),
    ...(isRecord(mutable.counts) ? { counts: mutable.counts } : {}),
    ...(isRecord(mutable.watch) && typeof mutable.watch.state === 'string'
      ? { watch: { state: mutable.watch.state, errors: [] } }
      : {}),
    ...(isRecord(mutable.activeChild) ? { activeChild: mutable.activeChild } : {}),
    ...(typeof mutable.fault === 'string' ? { fault: mutable.fault } : {}),
    available: [],
    active: [],
    shadowed: [],
    quarantined: [],
    commandConflicts: [],
    diagnostics: [],
    truncated: { output: true },
  };
  output = JSON.stringify(fallback, null, 2);
  return Buffer.byteLength(output, 'utf8') <= MAX_SKILL_STATUS_OUTPUT_BYTES
    ? output
    : '{"truncated":{"output":true}}';
}

function arrayAtPath(root: Record<string, unknown>, path: readonly string[]): unknown[] | undefined {
  let current: unknown = root;
  for (const segment of path) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return Array.isArray(current) ? current : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function handled(...actions: CommandAction[]): CommandResult {
  return { kind: 'handled', actions };
}

function rejected(code: ConstructorParameters<typeof CommandError>[0], message: string): CommandResult {
  return { kind: 'rejected', error: new CommandError(code, message) };
}
