import type { Dirent } from 'node:fs';
import { opendir } from 'node:fs/promises';

export interface DirectoryReadHandle {
  read(): Promise<Dirent<string> | null>;
  close(): Promise<void>;
}

export type OpenDirectory = (directory: string) => Promise<DirectoryReadHandle>;

export interface BoundedDirectoryRead {
  readonly entries: readonly Dirent<string>[];
  readonly truncated: boolean;
}

const openNodeDirectory: OpenDirectory = async (directory) => opendir(directory, { encoding: 'utf8' });

export async function readBoundedDirectory(
  directory: string,
  maxEntries: number,
  openDirectory: OpenDirectory = openNodeDirectory,
): Promise<BoundedDirectoryRead> {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError('maxEntries must be a non-negative safe integer.');
  }
  const handle = await openDirectory(directory);
  const entries: Dirent<string>[] = [];
  try {
    for (;;) {
      const entry = await handle.read();
      if (entry === null) return { entries: Object.freeze(entries), truncated: false };
      if (entries.length >= maxEntries) return { entries: Object.freeze(entries), truncated: true };
      entries.push(entry);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}
