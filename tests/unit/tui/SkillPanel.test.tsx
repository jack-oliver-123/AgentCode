import { renderToString } from 'ink';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { SkillPanelAvailableEntry } from '../../../src/app/runtime/types.js';
import { SkillPanel, getVisibleAvailableWindow } from '../../../src/tui/components/SkillPanel.js';
import { StatusPanel } from '../../../src/tui/components/StatusPanel.js';
import { TranscriptPane } from '../../../src/tui/components/TranscriptPane.js';

const panelData = {
  generation: 7,
  watch: {
    state: 'degraded',
    errors: [{ code: 'watch_error', severity: 'error', recoverable: true, field: 'watcher' }],
  },
  counts: {
    available: 2,
    active: 1,
    shadowed: 1,
    quarantined: 1,
    commandConflicts: 1,
  },
  available: [
    {
      name: 'commit',
      description: 'Create a focused local commit.',
      source: 'bundled',
      execution: 'shared',
      packageHash: 'aaaaaaaaaaaa',
      shortCommand: true,
    },
    {
      name: 'test',
      description: 'Run the relevant test suite.',
      source: 'project .agentcode',
      execution: 'isolated',
      packageHash: 'bbbbbbbbbbbb',
      shortCommand: true,
    },
  ],
  active: [{ name: 'commit', source: 'bundled', execution: 'shared', packageHash: 'aaaaaaaaaaaa', current: true }],
  shadowed: [{ name: 'old-review', source: 'user .agents', diagnostics: [] }],
  quarantined: [
    {
      name: 'broken',
      source: 'project .agents',
      diagnostics: [{ code: 'invalid_frontmatter', severity: 'error', recoverable: true, field: 'description' }],
    },
  ],
  commandConflicts: [
    {
      code: 'short_command_conflict',
      severity: 'warning',
      recoverable: true,
      name: 'review',
    },
  ],
  diagnostics: [],
  activeChild: { name: 'test', runId: 'child-1', packageHash: 'bbbbbbbbbbbb' },
  truncated: {},
  sop: 'TOP_SECRET_SOP',
  binding: 'TOP_SECRET_BINDING',
  sourceId: 'TOP_SECRET_SOURCE_ID',
};

describe('SkillPanel', () => {
  it('renders every public Skill state without exposing internal fields', () => {
    const output = renderToString(<SkillPanel data={panelData} onCommand={vi.fn()} />);

    expect(output).toContain('Skills');
    expect(output).toContain('generation 7');
    expect(output).toContain('watch degraded');
    expect(output).toContain('AVAILABLE (2)');
    expect(output).toContain('commit');
    expect(output).toContain('bundled');
    expect(output).toContain('shared');
    expect(output).toContain('aaaaaaaaaaaa');
    expect(output).toContain('SHADOWED (1)');
    expect(output).toContain('QUARANTINED (1)');
    expect(output).toContain('invalid_frontmatter');
    expect(output).toContain('COMMAND CONFLICTS (1)');
    expect(output).toContain('WATCH ERRORS (1)');
    expect(output).toContain('Child: test');
    expect(output).not.toContain('TOP_SECRET');
  });

  it('clips long rows and renders a finite single-column window', () => {
    const output = renderToString(
      <SkillPanel
        data={{
          ...panelData,
          available: Array.from({ length: 80 }, (_, index) => ({
            ...panelData.available[0],
            name: `skill-${index}`,
            description: `description-${index}-${'x'.repeat(2_000)}`,
          })),
          counts: { ...panelData.counts, available: 80 },
        }}
        onCommand={vi.fn()}
      />,
    );

    expect(output).toContain('skill-0');
    expect(output).not.toContain('skill-79');
    expect(output).toContain('more available Skills');
    expect(output).not.toContain('x'.repeat(2_000));
  });

  it('uses one global row budget across every populated section', () => {
    const diagnostics = Array.from({ length: 20 }, (_, index) => ({
      code: `diagnostic-${index}`,
      severity: 'error' as const,
      recoverable: true,
    }));
    const candidates = Array.from({ length: 20 }, (_, index) => ({
      name: `candidate-${index}`,
      source: 'project',
      diagnostics,
    }));
    const output = renderToString(
      <SkillPanel
        data={{
          ...panelData,
          available: Array.from({ length: 20 }, (_, index) => ({
            ...panelData.available[0],
            name: `available-${index}`,
          })),
          active: Array.from({ length: 20 }, (_, index) => ({
            name: `active-${index}`,
            source: 'bundled',
            execution: 'shared' as const,
            packageHash: `hash-${index}`,
            current: true,
          })),
          shadowed: candidates,
          quarantined: candidates,
          commandConflicts: diagnostics,
          diagnostics,
          watch: { state: 'degraded', errors: diagnostics },
          counts: {
            available: 20,
            active: 20,
            shadowed: 20,
            quarantined: 20,
            commandConflicts: 20,
          },
        }}
        maxRows={16}
        onCommand={vi.fn()}
      />,
    );

    expect(output.split('\n')).toHaveLength(18);
    expect(output).toContain('available 20');
    expect(output).toContain('quarantined 20');
    expect(output).toContain('WATCH ERRORS (20)');
  });

  it('uses no vertical margin when a modal leaves room for only the title row', () => {
    const output = renderToString(<SkillPanel data={panelData} maxRows={1} onCommand={vi.fn()} />);

    expect(output.split('\n')).toHaveLength(1);
    expect(output).toContain('Skills | generation 7 | watch degraded');
  });

  it('keeps a pinned active version distinct from a newer available version', () => {
    const output = renderToString(
      <SkillPanel
        data={{
          ...panelData,
          available: [
            {
              ...panelData.available[0],
              packageHash: 'newnewnewnew',
            },
          ],
          active: [
            {
              name: 'commit',
              source: 'bundled',
              execution: 'shared',
              packageHash: 'oldoldoldold',
              current: false,
            },
          ],
          counts: { ...panelData.counts, available: 1, active: 1 },
        }}
        onCommand={vi.fn()}
      />,
    );

    expect(output).toContain('ACTIVE (1)');
    expect(output).toContain('oldoldoldold');
    expect(output).toContain('[pinned]');
    expect(output).toContain('newnewnewnew');
    expect(output).toContain('[update available]');
    expect(output).not.toContain('newnewnewnew [active]');
  });

  it('keeps the selected available Skill inside the rendered window', () => {
    const entries: SkillPanelAvailableEntry[] = Array.from({ length: 12 }, (_, index) => ({
      name: `skill-${index}`,
      description: 'description',
      source: 'bundled',
      execution: 'shared',
      packageHash: 'aaaaaaaaaaaa',
      shortCommand: true,
    }));

    expect(getVisibleAvailableWindow(entries, 8, 4).map((entry) => entry.name)).toEqual([
      'skill-5',
      'skill-6',
      'skill-7',
      'skill-8',
    ]);
  });

  it('neutralizes terminal control sequences before enforcing the row budget', () => {
    const output = renderToString(
      <SkillPanel
        data={{
          generation: 1,
          watch: { state: 'ready', errors: [] },
          counts: { available: 1, active: 0, shadowed: 0, quarantined: 0, commandConflicts: 0 },
          available: [
            {
              name: '\u001b]0;owned\u0007evil\nname',
              description: 'description\rwith\ttabs',
              source: 'project',
              execution: 'shared',
              packageHash: 'aaaaaaaaaaaa',
              shortCommand: true,
            },
          ],
          active: [],
          shadowed: [],
          quarantined: [],
          commandConflicts: [],
          diagnostics: [],
          truncated: {},
        }}
        maxRows={8}
        onCommand={vi.fn()}
      />,
    );

    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u0007');
    expect(output).not.toContain('\r');
    expect(output.split('\n').length).toBeLessThanOrEqual(10);
    expect(output).toContain('evil name');
  });

  it('formats the Status Skill partition as readable text instead of raw JSON', () => {
    const output = renderToString(
      <StatusPanel
        data={{
          skills: {
            status: 'available',
            catalogGeneration: 7,
            counts: { available: 3, active: 1, shadowed: 1, quarantined: 1 },
            activeNames: ['commit'],
            watchState: 'ready',
            activeChild: { name: 'test', runId: 'child-1' },
          },
        }}
      />,
    );

    expect(output).toContain('skills: active 1 (commit)');
    expect(output).toContain('generation 7');
    expect(output).toContain('child test');
    expect(output).not.toContain('{"status"');
  });

  it('renders typed Skill activity labels without source, hash, or child transcript details', () => {
    const output = renderToString(
      <TranscriptPane
        messages={[]}
        activities={[
          {
            id: 'activity-1',
            type: 'skill',
            event: 'skill.activated',
            name: 'commit',
            sourceId: 'TOP_SECRET_SOURCE_ID',
            packageHash: 'a'.repeat(64),
            createdAt: 1,
          },
          {
            id: 'activity-2',
            type: 'skill',
            event: 'skill.run.completed',
            name: 'test',
            sourceId: 'TOP_SECRET_SOURCE_ID',
            packageHash: 'b'.repeat(64),
            createdAt: 2,
          },
        ]}
        showThinking={false}
      />,
    );

    expect(output).toContain('Skill activated: commit');
    expect(output).toContain('Skill result: test completed');
    expect(output).not.toContain('TOP_SECRET_SOURCE_ID');
    expect(output).not.toContain('a'.repeat(64));
  });
});
