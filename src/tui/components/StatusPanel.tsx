import { Box, Text } from 'ink';
import React, { type ReactElement } from 'react';

export function StatusPanel({ data }: { data: unknown }): ReactElement {
  const sections = statusSections(data);
  return (
    <Box flexDirection="column" marginY={1} paddingLeft={2}>
      <Text color="blue">Status details</Text>
      {sections.map(([label, value]) => (
        <Text key={label} wrap="truncate-end">
          <Text color="cyan">{label}: </Text>{value}
        </Text>
      ))}
    </Box>
  );
}

function statusSections(data: unknown): Array<[string, string]> {
  if (!isRecord(data)) return [['status', inline(data)]];
  const sections: Array<[string, string]> = [];
  for (const key of ['runtime', 'provider', 'context', 'session', 'permission', 'memory', 'git', 'mcp', 'skills', 'config'] as const) {
    if (data[key] === undefined) continue;
    if (key === 'skills') sections.push(...formatSkills(data[key]));
    else sections.push([key, inline(data[key])]);
  }
  if (isRecord(data['errors'])) {
    if (data['errors']['command'] !== undefined) sections.push(['command error', inline(data['errors']['command'])]);
    if (data['errors']['agent'] !== undefined) sections.push(['agent error', inline(data['errors']['agent'])]);
  }
  return sections.length > 0 ? sections : [['status', inline(data)]];
}

function formatSkills(value: unknown): Array<[string, string]> {
  if (!isRecord(value)) return [['skills', inline(value)]];
  if (value['status'] === 'unknown' || value['status'] === 'unavailable') {
    return [['skills', String(value['status'])]];
  }
  const counts = isRecord(value['counts']) ? value['counts'] : {};
  const active = typeof counts['active'] === 'number' ? counts['active'] : 0;
  const names = Array.isArray(value['activeNames'])
    ? value['activeNames'].filter((name): name is string => typeof name === 'string').slice(0, 5)
    : [];
  let activeLine = `active ${active}${names.length > 0 ? ` (${names.join(', ')})` : ''}`;
  if (isRecord(value['activeChild']) && typeof value['activeChild']['name'] === 'string') {
    activeLine += ` | child ${value['activeChild']['name']}`;
  }
  return [
    ['skills', activeLine],
    [
      'skill catalog',
      `generation ${numberOrUnknown(value['catalogGeneration'])} | available ${numberOrUnknown(counts['available'])} | shadowed ${numberOrUnknown(counts['shadowed'])} | quarantined ${numberOrUnknown(counts['quarantined'])}`,
    ],
    ['skill watch', typeof value['watchState'] === 'string' ? value['watchState'] : 'unknown'],
  ];
}

function numberOrUnknown(value: unknown): number | 'unknown' {
  return typeof value === 'number' ? value : 'unknown';
}

function inline(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  if (serialized === undefined) return String(value);
  const singleLine = serialized.replace(/\s+/gu, ' ');
  return singleLine.length <= 220 ? singleLine : `${singleLine.slice(0, 217)}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
