import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ARCHIVE_INSTRUCTIONS = [
  '.claude/commands/opsx/archive.md',
  '.claude/skills/openspec-archive-change/SKILL.md',
  '.codex/skills/openspec-archive-change/SKILL.md',
] as const;

const SYNC_INSTRUCTIONS = [
  '.claude/commands/opsx/sync.md',
  '.claude/skills/openspec-sync-specs/SKILL.md',
  '.codex/skills/openspec-sync-specs/SKILL.md',
] as const;

describe('OpenSpec archive instructions', () => {
  it.each(ARCHIVE_INSTRUCTIONS)('%s stops on every Cancel path and uses the declared openspec command', async (path) => {
    const content = await readFile(resolve(path), 'utf8');

    expect(content.match(/If the user chooses `Cancel`, stop immediately and do not archive the change\./g)).toHaveLength(3);
    expect(content.match(/"Archive anyway"(?: and|,) "Cancel"/g)).toHaveLength(2);
    expect(content).toMatch(/If changes needed:[^\n]*Cancel/i);
    expect(content).toMatch(/If already synced:[^\n]*Cancel/i);
    expect(content).not.toContain('Proceed to archive regardless of choice.');
    expect(content).not.toMatch(/\buse Task tool\b/i);
    expect(content).not.toMatch(/\bmkdir -p\b|\bmv "<changeRoot>"/u);
    expect(content).toContain('openspec-sync-specs');
    expect(content).toContain('<planningHome.specsDir>/<capability>/spec.md');
    expect(content).not.toContain('openspec/specs/<capability>/spec.md');
    expect(content).toContain('openspec archive');
    expect(content).toContain('allowed-tools: Bash(openspec:*)');
  });

  it.each(SYNC_INSTRUCTIONS)('%s resolves main specs from the selected store planning home', async (path) => {
    const content = await readFile(resolve(path), 'utf8');

    expect(content).toContain('openspec status --change "<name>" --json');
    expect(content).toContain('planningHome.specsDir');
    expect(content).toContain('authoritative main-spec root');
    expect(content).toContain('<planningHome.specsDir>/<capability>/spec.md');
    expect(content).not.toContain('openspec/specs/<capability>/spec.md');
    expect(content).toContain('--store <id>');
  });
});
