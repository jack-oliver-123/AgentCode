import { describe, expect, it } from 'vitest';

import {
  SKILL_LIMITS,
  getActiveSkillTokenBudget,
  getHistoryTokenBudget,
  getResultSummaryTokenBudget,
  getSummaryInputTokenBudget,
  parseSkill,
} from '../../../src/app/skills/index.js';

function skillDocument(frontmatter: string, body = '# Instructions\n\nDo the work.'): string {
  return `---\n${frontmatter.trim()}\n---\n${body}`;
}

function expectParseError(document: string, code: string, field?: string): void {
  const result = parseSkill(document, { directoryName: 'sample' });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code,
        ...(field !== undefined ? { field } : {}),
      }),
    ]),
  );
}

describe('parseSkill', () => {
  it('parses a minimal shared AgentCode skill without treating allowed-tools as authorization', () => {
    const result = parseSkill(
      skillDocument(`
name: sample
description: Review a change when a focused code review is requested.
license: MIT
compatibility: Agent Skills compatible
allowed-tools: Read Search
metadata:
  author: example
  agentcode.execution: shared
  agentcode.visible-tools: "read_file search_code"
`),
      { directoryName: 'sample' },
    );

    expect(result).toMatchObject({
      ok: true,
      value: {
        name: 'sample',
        description: 'Review a change when a focused code review is requested.',
        execution: 'shared',
        visibleTools: ['read_file', 'search_code'],
        history: 'none',
        allowedTools: ['Read', 'Search'],
        metadata: {
          author: 'example',
          'agentcode.execution': 'shared',
          'agentcode.visible-tools': 'read_file search_code',
        },
      },
    });
    if (!result.ok) return;
    expect(result.value.allowedToolsAuthoritative).toBe(false);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.metadata)).toBe(true);
    expect(Object.isFrozen(result.value.visibleTools)).toBe(true);
  });

  it('parses isolated history/model settings and defaults history to none', () => {
    const recent = parseSkill(
      skillDocument(`
name: sample
description: Run tests when isolated verification is requested.
metadata:
  agentcode.execution: isolated
  agentcode.visible-tools: ""
  agentcode.history: recent
  agentcode.history-turns: "20"
  agentcode.model: openai/gpt-4.1-mini
`),
      { directoryName: 'sample' },
    );
    expect(recent).toMatchObject({
      ok: true,
      value: {
        execution: 'isolated',
        visibleTools: [],
        history: 'recent',
        historyTurns: 20,
        model: 'openai/gpt-4.1-mini',
      },
    });

    const defaultHistory = parseSkill(
      skillDocument(`
name: sample
description: Run a task when isolated execution is requested.
metadata:
  agentcode.execution: isolated
  agentcode.visible-tools: read_file
`),
      { directoryName: 'sample' },
    );
    expect(defaultHistory).toMatchObject({ ok: true, value: { history: 'none' } });
  });

  it.each([
    ['-sample', 'invalid_name'],
    ['sample-', 'invalid_name'],
    ['sample--name', 'invalid_name'],
    ['Sample', 'invalid_name'],
    ['a'.repeat(65), 'invalid_name'],
  ])('rejects invalid name %s', (name, code) => {
    expectParseError(
      skillDocument(`
name: ${name}
description: Do work when requested.
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
`),
      code,
      'name',
    );
  });

  it('requires the skill name to match its parent directory', () => {
    const result = parseSkill(
      skillDocument(`
name: another
description: Do work when requested.
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
`),
      { directoryName: 'sample' },
    );
    expect(result).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: 'name_directory_mismatch', field: 'name' })],
    });
  });

  it.each([
    ['', 'invalid_description'],
    ['line one\nline two', 'invalid_description'],
    [`clean${String.fromCharCode(0)}text`, 'invalid_description'],
    [`clean${String.fromCharCode(0x7f)}text`, 'invalid_description'],
    ['x'.repeat(1025), 'invalid_description'],
  ])('rejects invalid description', (description, code) => {
    const encodedDescription = JSON.stringify(description);
    expectParseError(
      skillDocument(`
name: sample
description: ${encodedDescription}
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
`),
      code,
      'description',
    );
  });

  it.each([
    ['metadata: []', 'invalid_metadata', 'metadata'],
    ['metadata:\n  owner: 42', 'invalid_metadata_value', 'metadata.owner'],
    ['metadata:\n  agentcode:\n    execution: shared', 'invalid_metadata_value', 'metadata.agentcode'],
    [
      'metadata:\n  agentcode.execution: shared\n  agentcode.visible-tools: read_file\n  nested: { key: value }',
      'invalid_metadata_value',
      'metadata.nested',
    ],
  ])('rejects metadata that is not a flat string map', (metadata, code, field) => {
    expectParseError(
      skillDocument(`
name: sample
description: Do work when requested.
${metadata}
`),
      code,
      field,
    );
  });

  it.each([
    [
      'metadata:\n  agentcode.execution: other\n  agentcode.visible-tools: read_file',
      'invalid_execution',
      'metadata.agentcode.execution',
    ],
    [
      'metadata:\n  agentcode.execution: shared',
      'missing_visible_tools',
      'metadata.agentcode.visible-tools',
    ],
    [
      'metadata:\n  agentcode.execution: shared\n  agentcode.visible-tools: read_file\n  agentcode.history: none',
      'history_not_allowed',
      'metadata.agentcode.history',
    ],
    [
      'metadata:\n  agentcode.execution: shared\n  agentcode.visible-tools: read_file\n  agentcode.model: gpt-4.1',
      'model_not_allowed',
      'metadata.agentcode.model',
    ],
    [
      'metadata:\n  agentcode.execution: isolated\n  agentcode.visible-tools: read_file\n  agentcode.history: recent',
      'missing_history_turns',
      'metadata.agentcode.history-turns',
    ],
    [
      'metadata:\n  agentcode.execution: isolated\n  agentcode.visible-tools: read_file\n  agentcode.history: summary\n  agentcode.history-turns: "3"',
      'history_turns_not_allowed',
      'metadata.agentcode.history-turns',
    ],
    [
      'metadata:\n  agentcode.execution: isolated\n  agentcode.visible-tools: read_file\n  agentcode.history: recent\n  agentcode.history-turns: "0"',
      'invalid_history_turns',
      'metadata.agentcode.history-turns',
    ],
    [
      'metadata:\n  agentcode.execution: isolated\n  agentcode.visible-tools: read_file\n  agentcode.model: "bad model"',
      'invalid_model',
      'metadata.agentcode.model',
    ],
    [
      `metadata:\n  agentcode.execution: isolated\n  agentcode.visible-tools: read_file\n  agentcode.model: ${'a'.repeat(129)}`,
      'invalid_model',
      'metadata.agentcode.model',
    ],
  ])('rejects invalid AgentCode metadata combinations', (metadata, code, field) => {
    expectParseError(
      skillDocument(`
name: sample
description: Do work when requested.
${metadata}
`),
      code,
      field,
    );
  });

  it('rejects duplicate visible tool names instead of silently changing the declaration', () => {
    expectParseError(
      skillDocument(`
name: sample
description: Do work when requested.
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file read_file
`),
      'duplicate_visible_tool',
      'metadata.agentcode.visible-tools',
    );
  });

  it('ignores unknown standard-extension top-level fields and records supported placeholders', () => {
    const result = parseSkill(
      skillDocument(
        `
name: sample
description: Do work when requested.
x-client-field: kept-by-other-clients
metadata:
  agentcode.execution: shared
  agentcode.visible-tools: read_file
`,
        'Use $ARGUMENTS, $0, $9, $$, and leave $UNKNOWN unchanged.',
      ),
      { directoryName: 'sample' },
    );

    expect(result).toMatchObject({
      ok: true,
      value: {
        placeholders: [
          { kind: 'arguments', token: '$ARGUMENTS' },
          { kind: 'positional', token: '$0', index: 0 },
          { kind: 'positional', token: '$9', index: 9 },
          { kind: 'literal-dollar', token: '$$' },
          { kind: 'unknown', token: '$UNKNOWN' },
        ],
      },
      diagnostics: [expect.objectContaining({ code: 'unknown_placeholder', severity: 'warning' })],
    });
  });

  it.each([
    ['', 'missing_frontmatter'],
    ['# no frontmatter', 'missing_frontmatter'],
    ['---\nname: sample', 'unterminated_frontmatter'],
    ['---\nname: [\n---\nbody', 'invalid_yaml'],
    ['---\n- item\n---\nbody', 'invalid_frontmatter'],
  ])('returns typed diagnostics for malformed frontmatter', (document, code) => {
    expectParseError(document, code);
  });
});

describe('Skill limits', () => {
  it('has one immutable source for every normative count, byte and watcher limit', () => {
    expect(SKILL_LIMITS).toEqual({
      maxCandidatesPerRoot: 128,
      maxEntriesPerPackage: 256,
      maxRelativeDepth: 8,
      maxSkillFileBytes: 256 * 1024,
      maxResourceBytes: 2 * 1024 * 1024,
      maxPackageBytes: 8 * 1024 * 1024,
      maxRescanBytes: 64 * 1024 * 1024,
      maxCatalogTokens: 4096,
      maxActiveSkillTokens: 32768,
      maxArgumentBytes: 32 * 1024,
      maxTextResourceBytes: 256 * 1024,
      maxHistoryTokens: 32768,
      maxSummaryInputTokens: 65536,
      maxResultSummaryTokens: 2048,
      maxChildArchiveBytes: 32 * 1024 * 1024,
      childTerminalReserveBytes: 64 * 1024,
      maxChildNonterminalRecordBytes: 256 * 1024,
      childOperationAllowanceBytes: 512 * 1024,
      watcherDebounceMs: 150,
      watcherPollingMs: 2000,
      maxWatcherHandles: 1024,
      orphanRetentionMs: 24 * 60 * 60 * 1000,
    });
    expect(Object.isFrozen(SKILL_LIMITS)).toBe(true);
  });

  it.each([
    [getActiveSkillTokenBudget, 131071, 32767],
    [getActiveSkillTokenBudget, 131072, 32768],
    [getActiveSkillTokenBudget, 131073, 32768],
    [getHistoryTokenBudget, 131071, 32767],
    [getHistoryTokenBudget, 131072, 32768],
    [getHistoryTokenBudget, 131073, 32768],
    [getSummaryInputTokenBudget, 131071, 65535],
    [getSummaryInputTokenBudget, 131072, 65536],
    [getSummaryInputTokenBudget, 131073, 65536],
    [getResultSummaryTokenBudget, 40959, 2047],
    [getResultSummaryTokenBudget, 40960, 2048],
    [getResultSummaryTokenBudget, 40961, 2048],
  ])('computes N-1/N/N+1 token budgets', (budget, contextTokens, expected) => {
    expect(budget(contextTokens)).toBe(expected);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid model context windows',
    (contextTokens) => {
      expect(() => getActiveSkillTokenBudget(contextTokens)).toThrow(RangeError);
    },
  );
});
