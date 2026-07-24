import type { Dirent } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { readBoundedDirectory } from '../../../src/app/skills/boundedDirectory.js';

describe('readBoundedDirectory', () => {
  it('reads at most cap + 1 entries and always closes the directory handle', async () => {
    const values = ['a', 'b', 'c', 'd', 'e'].map(fakeDirent);
    const read = vi.fn(async () => values.shift() ?? null);
    const close = vi.fn(async () => undefined);

    const result = await readBoundedDirectory('ignored', 3, async () => ({ read, close }));

    expect(result.entries.map((entry) => entry.name)).toEqual(['a', 'b', 'c']);
    expect(result.truncated).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledOnce();
  });

  it('recognizes an exact cap after one bounded EOF read', async () => {
    const values = ['a', 'b', 'c'].map(fakeDirent);
    const read = vi.fn(async () => values.shift() ?? null);
    const close = vi.fn(async () => undefined);

    await expect(
      readBoundedDirectory('ignored', 3, async () => ({ read, close })),
    ).resolves.toMatchObject({ truncated: false });
    expect(read).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledOnce();
  });
});

function fakeDirent(name: string): Dirent<string> {
  return {
    name,
    parentPath: '',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isDirectory: () => true,
    isFIFO: () => false,
    isFile: () => false,
    isSocket: () => false,
    isSymbolicLink: () => false,
  };
}
