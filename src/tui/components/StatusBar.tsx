import { basename, dirname } from 'node:path';

import { Box, Text } from 'ink';
import React, { type ReactElement } from 'react';

import type { StatusBarSnapshot } from '../../app/status/StatusService.js';
import type { ResolvedConfig } from '../../config/schema.js';

export interface StatusBarProps {
  cwd?: string | undefined;
  resolvedConfig: ResolvedConfig;
  snapshot: StatusBarSnapshot;
}

export function StatusBar({ cwd, resolvedConfig, snapshot }: StatusBarProps): ReactElement {
  const cwdLabel = formatCwdLabel(cwd, resolvedConfig);
  const mode = snapshot.mode === 'review' ? '[REVIEW]' : snapshot.mode === 'plan' ? '[PLAN]' : '[DEFAULT]';
  const runStatus = snapshot.runStatus === 'streaming' ? 'generating' : snapshot.runStatus;
  const queue =
    snapshot.queueCount > 0 || snapshot.queuePaused
      ? ` · queued: ${snapshot.queueCount}${snapshot.queuePaused ? ' · paused' : ''}`
      : '';
  const skills =
    snapshot.activeSkillCount > 0
      ? ` | skills:${snapshot.activeSkillCount} · ${formatActiveSkills(snapshot.activeSkillNames, snapshot.activeSkillCount)}`
      : '';

  return (
    <Box flexDirection="column" flexShrink={0} marginBottom={1}>
      <Box flexWrap="nowrap">
        <Text color="blue"> /\_/\ </Text>
        <Box flexShrink={1}>
          <Text wrap="truncate-end">
            AgentCode <Text color="cyan">{mode}</Text>
            <Text color="gray"> · {runStatus === 'idle' ? 'ready' : runStatus}</Text>
          </Text>
        </Box>
      </Box>
      <Box flexWrap="nowrap">
        <Text color="blue">( </Text>
        <Text color="cyan">●</Text>
        <Text color="blue">.</Text>
        <Text color="cyan">●</Text>
        <Text color="blue"> ) </Text>
        <Box flexShrink={1}>
          <Text color="gray" wrap="truncate-end">
            model: {singleLine(snapshot.model)} · estimated: {snapshot.estimatedTokens} tokens (
            {snapshot.contextPercent}%)
          </Text>
        </Box>
      </Box>
      <Box flexWrap="nowrap">
        <Text color="blue"> &gt; ^ &lt; </Text>
        <Box flexShrink={1}>
          <Text color="gray" wrap="truncate-end">
            cwd: {singleLine(cwdLabel)}
            {queue}
            {skills} · provider: {resolvedConfig.config.protocol} · config: {resolvedConfig.source}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

function formatActiveSkills(names: readonly string[], count: number): string {
  const visibleNames = names.slice(0, 2).map((name) => clipSingleLine(name, 16));
  const visible = visibleNames.join(',');
  return count > visibleNames.length
    ? `${visible}${visible.length > 0 ? ',' : ''}+${count - visibleNames.length}`
    : visible;
}

function clipSingleLine(value: string, maxLength: number): string {
  const characters = Array.from(singleLine(value));
  return characters.length <= maxLength
    ? characters.join('')
    : `${characters.slice(0, Math.max(0, maxLength - 3)).join('')}...`;
}

function singleLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ');
}

function formatCwdLabel(cwd: string | undefined, resolvedConfig: ResolvedConfig): string {
  if (cwd !== undefined) return basename(cwd) || cwd;
  const configDirectory = dirname(resolvedConfig.path);
  return basename(dirname(configDirectory)) || basename(configDirectory);
}
