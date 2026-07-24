import { Box, Text, useInput } from 'ink';
import React, { type ReactElement, useEffect, useMemo, useState } from 'react';

import type {
  SkillPanelActiveEntry,
  SkillPanelAvailableEntry,
  SkillPanelCandidateEntry,
  SkillPanelDiagnostic,
  SkillPanelSnapshot,
} from '../../app/runtime/types.js';
import { removeLastGrapheme } from './InputPane.js';

const DEFAULT_MAX_ROWS = 18;
const MAX_AVAILABLE_ROWS = 8;
const MAX_STATE_ROWS = 3;
const MAX_DIAGNOSTIC_ROWS = 3;
const MAX_ROW_TEXT = 180;

export interface SkillPanelProps {
  data: unknown;
  active?: boolean;
  maxRows?: number;
  onCommand(command: string): Promise<unknown>;
}

interface SectionLayout {
  id: string;
  label: string;
  count: number;
  itemCount: number;
  capacity: number;
  priority: number;
}

export function SkillPanel({
  data,
  active = false,
  maxRows = DEFAULT_MAX_ROWS,
  onCommand,
}: SkillPanelProps): ReactElement {
  const snapshot = isSkillPanelSnapshot(data) ? data : undefined;
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [routing, setRouting] = useState(false);
  const activeEntries = useMemo(() => filterActive(snapshot?.active ?? [], query), [query, snapshot]);
  const activeByName = useMemo(() => new Map((snapshot?.active ?? []).map((entry) => [entry.name, entry])), [snapshot]);
  const available = useMemo(() => filterAvailable(snapshot?.available ?? [], query), [query, snapshot]);
  const shadowed = filterCandidates(snapshot?.shadowed ?? [], query);
  const quarantined = filterCandidates(snapshot?.quarantined ?? [], query);
  const commandConflicts = filterDiagnostics(snapshot?.commandConflicts ?? [], query);
  const watchErrors = filterDiagnostics(snapshot?.watch.errors ?? [], query);
  const diagnostics = filterDiagnostics(snapshot?.diagnostics ?? [], query);
  const rowBudget = Number.isFinite(maxRows) ? Math.max(0, Math.floor(maxRows)) : DEFAULT_MAX_ROWS;
  const fullTopRowCount =
    snapshot === undefined ? 2 : 3 + Number(snapshot.activeChild !== undefined) + Number(snapshot.fault !== undefined);
  const topRowCount = Math.min(rowBudget, fullTopRowCount);
  const sections =
    snapshot === undefined
      ? []
      : createSections(snapshot, query, {
          activeEntries,
          available,
          shadowed,
          quarantined,
          commandConflicts,
          watchErrors,
          diagnostics,
        });
  const allocations = allocateSectionItems(sections, Math.max(0, rowBudget - topRowCount));
  const availableRows = allocations.get('available') ?? 0;
  const visibleAvailable = getVisibleAvailableWindow(available, selected, availableRows);
  const availableStart = visibleAvailable.length === 0 ? 0 : Math.max(0, available.indexOf(visibleAvailable[0]!));

  useEffect(() => {
    setSelected((current) => Math.min(current, Math.max(0, available.length - 1)));
  }, [available.length]);

  const execute = (command: string): void => {
    if (routing) return;
    setRouting(true);
    void onCommand(command).finally(() => setRouting(false));
  };

  useInput(
    (input, key) => {
      if (routing || input.startsWith('/')) return;
      if (key.upArrow) {
        setSelected((current) => (available.length === 0 ? 0 : (current - 1 + available.length) % available.length));
        return;
      }
      if (key.downArrow) {
        setSelected((current) => (available.length === 0 ? 0 : (current + 1) % available.length));
        return;
      }
      if (key.return || (key.ctrl && input.toLocaleLowerCase() === 'd')) {
        const entry = availableRows > 0 ? available[selected] : undefined;
        if (entry !== undefined) {
          const operation = key.return
            ? `/skills show ${entry.name}`
            : activeByName.has(entry.name)
              ? `/skills deactivate ${entry.name}`
              : undefined;
          if (operation !== undefined) execute(operation);
        }
        return;
      }
      if (key.backspace || key.delete) {
        setQuery(removeLastGrapheme);
        setSelected(0);
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        setQuery((current) => `${current}${input}`);
        setSelected(0);
      }
    },
    { isActive: active },
  );

  if (snapshot === undefined) {
    if (rowBudget === 0) return <Box flexShrink={0} />;
    const rows = [
      <Text key="title" color="blue">
        Skills
      </Text>,
      <Text key="unavailable" color="yellow">
        Skill status is unavailable.
      </Text>,
    ];
    return (
      <Box flexDirection="column" flexShrink={0} marginY={rowBudget > 1 ? 1 : 0} paddingLeft={2}>
        {rows.slice(0, rowBudget)}
      </Box>
    );
  }

  if (rowBudget === 0) return <Box flexShrink={0} />;
  const topRows = [
    <Text key="title" color="blue" wrap="truncate-end">
      Skills | generation {snapshot.generation} | watch {snapshot.watch.state}
    </Text>,
    <Text key="search" wrap="truncate-end">
      Search: {clip(query, 80)}
    </Text>,
    <Text key="counts" color="gray" wrap="truncate-end">
      Counts: available {snapshot.counts.available} | active {snapshot.counts.active} | shadowed{' '}
      {snapshot.counts.shadowed}
      {' | '}quarantined {snapshot.counts.quarantined} | conflicts {snapshot.counts.commandConflicts}
      {' | '}watch errors {snapshot.watch.errors.length}
    </Text>,
    ...(snapshot.activeChild === undefined
      ? []
      : [
          <Text key="child" color="cyan" wrap="truncate-end">
            Child: {clip(snapshot.activeChild.name, 64)} | run {clip(snapshot.activeChild.runId, 80)}
          </Text>,
        ]),
    ...(snapshot.fault === undefined
      ? []
      : [
          <Text key="fault" color="yellow">
            Session Skill state: unavailable
          </Text>,
        ]),
  ];

  return (
    <Box flexDirection="column" flexShrink={0} marginY={rowBudget > 1 ? 1 : 0} paddingLeft={2}>
      {topRows.slice(0, rowBudget)}

      {sections.map((section) => {
        const allocated = allocations.get(section.id);
        if (allocated === undefined) return null;
        return (
          <React.Fragment key={section.id}>
            <Text color="blue" wrap="truncate-end">
              {section.label} ({section.count})
              {section.id === 'available' && section.count > allocated
                ? ` | ${section.count - allocated} more available Skills`
                : ''}
            </Text>
            {renderSectionItems(section.id, allocated, {
              activeEntries,
              activeByName,
              visibleAvailable,
              availableStart,
              selected,
              shadowed,
              quarantined,
              commandConflicts,
              watchErrors,
              diagnostics,
            })}
          </React.Fragment>
        );
      })}
    </Box>
  );
}

export function getVisibleAvailableWindow(
  entries: readonly SkillPanelAvailableEntry[],
  selected: number,
  limit: number,
): readonly SkillPanelAvailableEntry[] {
  if (entries.length === 0 || limit <= 0) return [];
  const size = Math.min(entries.length, Math.max(1, Math.floor(limit)));
  const selectedIndex = Math.min(entries.length - 1, Math.max(0, selected));
  const start = Math.min(Math.max(0, selectedIndex - size + 1), Math.max(0, entries.length - size));
  return entries.slice(start, start + size);
}

function createSections(
  snapshot: SkillPanelSnapshot,
  query: string,
  entries: {
    activeEntries: readonly SkillPanelActiveEntry[];
    available: readonly SkillPanelAvailableEntry[];
    shadowed: readonly SkillPanelCandidateEntry[];
    quarantined: readonly SkillPanelCandidateEntry[];
    commandConflicts: readonly SkillPanelDiagnostic[];
    watchErrors: readonly SkillPanelDiagnostic[];
    diagnostics: readonly SkillPanelDiagnostic[];
  },
): readonly SectionLayout[] {
  const sections: SectionLayout[] = [
    section(
      'active',
      'ACTIVE',
      visibleCount(snapshot.counts.active, entries.activeEntries, query),
      entries.activeEntries.length,
      MAX_STATE_ROWS,
      0,
    ),
    section(
      'available',
      'AVAILABLE',
      visibleCount(snapshot.counts.available, entries.available, query),
      Math.max(1, entries.available.length),
      MAX_AVAILABLE_ROWS,
      1,
    ),
    section(
      'shadowed',
      'SHADOWED',
      visibleCount(snapshot.counts.shadowed, entries.shadowed, query),
      entries.shadowed.length,
      MAX_STATE_ROWS,
      4,
    ),
    section(
      'quarantined',
      'QUARANTINED',
      visibleCount(snapshot.counts.quarantined, entries.quarantined, query),
      entries.quarantined.length,
      MAX_STATE_ROWS,
      2,
    ),
    section(
      'conflicts',
      'COMMAND CONFLICTS',
      visibleCount(snapshot.counts.commandConflicts, entries.commandConflicts, query),
      entries.commandConflicts.length,
      MAX_DIAGNOSTIC_ROWS,
      5,
    ),
    section(
      'watch',
      'WATCH ERRORS',
      visibleCount(snapshot.watch.errors.length, entries.watchErrors, query),
      entries.watchErrors.length,
      MAX_DIAGNOSTIC_ROWS,
      3,
    ),
    section(
      'diagnostics',
      'DIAGNOSTICS',
      visibleCount(snapshot.diagnostics.length, entries.diagnostics, query),
      entries.diagnostics.length,
      MAX_DIAGNOSTIC_ROWS,
      6,
    ),
  ];
  return sections.filter((entry) => entry.id === 'available' || entry.count > 0 || entry.itemCount > 0);
}

function section(
  id: string,
  label: string,
  count: number,
  itemCount: number,
  maxItems: number,
  priority: number,
): SectionLayout {
  return { id, label, count, itemCount, capacity: Math.min(itemCount, maxItems), priority };
}

function allocateSectionItems(sections: readonly SectionLayout[], budget: number): ReadonlyMap<string, number> {
  const visibleSections = sections.slice(0, Math.max(0, budget));
  const allocations = new Map(visibleSections.map((entry) => [entry.id, 0]));
  let remaining = Math.max(0, budget - visibleSections.length);
  const priorities = [...visibleSections].sort((left, right) => left.priority - right.priority);

  while (remaining > 0) {
    let progressed = false;
    for (const entry of priorities) {
      const allocated = allocations.get(entry.id) ?? 0;
      if (allocated >= entry.capacity) continue;
      allocations.set(entry.id, allocated + 1);
      remaining--;
      progressed = true;
      if (remaining === 0) break;
    }
    if (!progressed) break;
  }
  return allocations;
}

function renderSectionItems(
  sectionId: string,
  limit: number,
  entries: {
    activeEntries: readonly SkillPanelActiveEntry[];
    activeByName: ReadonlyMap<string, SkillPanelActiveEntry>;
    visibleAvailable: readonly SkillPanelAvailableEntry[];
    availableStart: number;
    selected: number;
    shadowed: readonly SkillPanelCandidateEntry[];
    quarantined: readonly SkillPanelCandidateEntry[];
    commandConflicts: readonly SkillPanelDiagnostic[];
    watchErrors: readonly SkillPanelDiagnostic[];
    diagnostics: readonly SkillPanelDiagnostic[];
  },
): readonly ReactElement[] {
  if (limit <= 0) return [];
  switch (sectionId) {
    case 'active':
      return entries.activeEntries.slice(0, limit).map((entry) => (
        <Text key={`active:${entry.name}:${entry.packageHash}`} color="gray" wrap="truncate-end">
          {'  '}
          {clip(entry.name, 64)} | {clip(entry.source, 80)} | {entry.execution} | {clip(entry.packageHash, 12)}
          {entry.current ? ' [current]' : ' [pinned]'}
        </Text>
      ));
    case 'available':
      if (entries.visibleAvailable.length === 0) {
        return [
          <Text key="available:none" color="gray">
            {' '}
            No matching available Skills.
          </Text>,
        ];
      }
      return entries.visibleAvailable.map((entry, index) => {
        const actualIndex = entries.availableStart + index;
        const activeEntry = entries.activeByName.get(entry.name);
        const marker =
          activeEntry === undefined
            ? ''
            : activeEntry.current && activeEntry.packageHash === entry.packageHash
              ? ' [active]'
              : ' [update available]';
        return (
          <Text
            key={`${entry.name}:${entry.source}:${entry.packageHash}`}
            color={actualIndex === entries.selected ? 'cyan' : 'white'}
            wrap="truncate-end"
          >
            {actualIndex === entries.selected ? '> ' : '  '}
            {clip(entry.name, 64)} | {clip(entry.source, 80)}
            {' | '}
            {entry.execution} | {clip(entry.packageHash, 12)}
            {marker}
            {entry.shortCommand ? ` | /${clip(entry.name, 64)}` : ''}
            {' | '}
            {clip(entry.description, 100)}
          </Text>
        );
      });
    case 'shadowed':
      return renderCandidates('shadowed', entries.shadowed, limit);
    case 'quarantined':
      return renderCandidates('quarantined', entries.quarantined, limit);
    case 'conflicts':
      return renderDiagnostics('conflicts', entries.commandConflicts, limit);
    case 'watch':
      return renderDiagnostics('watch', entries.watchErrors, limit);
    case 'diagnostics':
      return renderDiagnostics('diagnostics', entries.diagnostics, limit);
    default:
      return [];
  }
}

function renderCandidates(
  sectionId: string,
  entries: readonly SkillPanelCandidateEntry[],
  limit: number,
): readonly ReactElement[] {
  return entries.slice(0, limit).map((entry) => {
    const diagnostic = entry.diagnostics[0];
    return (
      <Text key={`${sectionId}:${entry.name}:${entry.source}`} wrap="truncate-end">
        {'  '}
        {clip(entry.name, 64)} | {clip(entry.source, 80)}
        {diagnostic === undefined ? '' : ` | ${formatDiagnostic(diagnostic)}`}
      </Text>
    );
  });
}

function renderDiagnostics(
  sectionId: string,
  entries: readonly SkillPanelDiagnostic[],
  limit: number,
): readonly ReactElement[] {
  return entries.slice(0, limit).map((diagnostic, index) => (
    <Text
      key={`${sectionId}:${diagnostic.code}:${index}`}
      color={diagnostic.severity === 'error' ? 'yellow' : 'gray'}
      wrap="truncate-end"
    >
      {'  '}
      {formatDiagnostic(diagnostic)}
    </Text>
  ));
}

function filterActive(entries: readonly SkillPanelActiveEntry[], query: string): readonly SkillPanelActiveEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter((entry) =>
    [entry.name, entry.source, entry.execution, entry.packageHash, entry.current ? 'current' : 'pinned'].some((value) =>
      value.toLocaleLowerCase().includes(needle),
    ),
  );
}

function filterAvailable(
  entries: readonly SkillPanelAvailableEntry[],
  query: string,
): readonly SkillPanelAvailableEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter((entry) =>
    [entry.name, entry.description, entry.source, entry.execution, entry.packageHash].some((value) =>
      value.toLocaleLowerCase().includes(needle),
    ),
  );
}

function filterCandidates(
  entries: readonly SkillPanelCandidateEntry[],
  query: string,
): readonly SkillPanelCandidateEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter((entry) =>
    [
      entry.name,
      entry.source,
      ...entry.diagnostics.flatMap((diagnostic) => [diagnostic.code, diagnostic.field ?? '', diagnostic.name ?? '']),
    ].some((value) => value.toLocaleLowerCase().includes(needle)),
  );
}

function filterDiagnostics(
  diagnostics: readonly SkillPanelDiagnostic[],
  query: string,
): readonly SkillPanelDiagnostic[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return diagnostics;
  return diagnostics.filter((diagnostic) =>
    [diagnostic.code, diagnostic.field ?? '', diagnostic.name ?? ''].some((value) =>
      value.toLocaleLowerCase().includes(needle),
    ),
  );
}

function visibleCount<T>(total: number, entries: readonly T[], query: string): number {
  return query.trim().length === 0 ? total : entries.length;
}

function formatDiagnostic(diagnostic: SkillPanelDiagnostic): string {
  const target = diagnostic.field ?? diagnostic.name;
  return target === undefined ? clip(diagnostic.code, 100) : `${clip(diagnostic.code, 100)} (${clip(target, 80)})`;
}

function clip(value: string, maxLength = MAX_ROW_TEXT): string {
  const characters = Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' '));
  return characters.length <= maxLength
    ? characters.join('')
    : `${characters.slice(0, Math.max(0, maxLength - 3)).join('')}...`;
}

function isSkillPanelSnapshot(value: unknown): value is SkillPanelSnapshot {
  if (!isRecord(value) || !isRecord(value.watch) || !isRecord(value.counts)) return false;
  return (
    typeof value.generation === 'number' &&
    isWatchState(value.watch.state) &&
    Array.isArray(value.watch.errors) &&
    value.watch.errors.every(isDiagnostic) &&
    hasNumericCounts(value.counts) &&
    Array.isArray(value.available) &&
    value.available.every(isAvailableEntry) &&
    Array.isArray(value.active) &&
    value.active.every(isActiveEntry) &&
    Array.isArray(value.shadowed) &&
    value.shadowed.every(isCandidateEntry) &&
    Array.isArray(value.quarantined) &&
    value.quarantined.every(isCandidateEntry) &&
    Array.isArray(value.commandConflicts) &&
    value.commandConflicts.every(isDiagnostic) &&
    Array.isArray(value.diagnostics) &&
    value.diagnostics.every(isDiagnostic) &&
    (value.activeChild === undefined ||
      (isRecord(value.activeChild) &&
        typeof value.activeChild.name === 'string' &&
        typeof value.activeChild.runId === 'string' &&
        typeof value.activeChild.packageHash === 'string')) &&
    (value.fault === undefined || value.fault === 'archive_io_uncertain')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isWatchState(value: unknown): boolean {
  return value === 'static' || value === 'ready' || value === 'degraded' || value === 'reloading';
}

function hasNumericCounts(value: Record<string, unknown>): boolean {
  return ['available', 'active', 'shadowed', 'quarantined', 'commandConflicts'].every(
    (key) => typeof value[key] === 'number',
  );
}

function isDiagnostic(value: unknown): value is SkillPanelDiagnostic {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    (value.severity === 'error' || value.severity === 'warning') &&
    typeof value.recoverable === 'boolean' &&
    (value.field === undefined || typeof value.field === 'string') &&
    (value.name === undefined || typeof value.name === 'string')
  );
}

function isAvailableEntry(value: unknown): value is SkillPanelAvailableEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.source === 'string' &&
    (value.execution === 'shared' || value.execution === 'isolated') &&
    typeof value.packageHash === 'string' &&
    typeof value.shortCommand === 'boolean'
  );
}

function isActiveEntry(value: unknown): value is SkillPanelActiveEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.source === 'string' &&
    (value.execution === 'shared' || value.execution === 'isolated') &&
    typeof value.packageHash === 'string' &&
    typeof value.current === 'boolean'
  );
}

function isCandidateEntry(value: unknown): value is SkillPanelCandidateEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.source === 'string' &&
    Array.isArray(value.diagnostics) &&
    value.diagnostics.every(isDiagnostic)
  );
}
