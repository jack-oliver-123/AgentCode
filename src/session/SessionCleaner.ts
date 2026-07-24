import type { Dirent } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { atomicWritePrivateFile, findSafeDirectory, readSafeFile } from '../shared/safeFs.js';

const CLEAN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FILE_MODE = 0o600;
const SKILL_WORKSPACE_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

export interface SessionCleanerOptions {
  now?: () => number;
}

export async function maybeClean(cwd: string, options: SessionCleanerOptions = {}): Promise<void> {
  const now = options.now?.() ?? Date.now();
  const agentcodeDir = join(cwd, '.agentcode');
  const lastCleanupPath = join(agentcodeDir, 'last_cleanup');

  try {
    if (!(await cleanupIsDue(cwd, lastCleanupPath, now))) {
      return;
    }

    const sessions = await cleanOldSessions(cwd, join(agentcodeDir, 'sessions'), now);
    await cleanSkillWorkspaces(
      cwd,
      join(agentcodeDir, 'skill-workspaces'),
      sessions.remaining,
      sessions.removed,
      now,
    );
    await atomicWritePrivateFile(cwd, lastCleanupPath, new Date(now).toISOString(), FILE_MODE);
  } catch (error) {
    console.warn('[SessionCleaner] 会话清理失败', error);
  }
}

async function cleanupIsDue(cwd: string, lastCleanupPath: string, now: number): Promise<boolean> {
  try {
    const result = await readSafeFile(cwd, lastCleanupPath, 1024);
    if (result === undefined || result.truncated) return true;
    const timestamp = Date.parse(result.buffer.toString('utf8').trim());
    return !Number.isFinite(timestamp) || now - timestamp > CLEAN_INTERVAL_MS;
  } catch {
    return true;
  }
}

async function cleanOldSessions(
  cwd: string,
  sessionsDir: string,
  now: number,
): Promise<{ remaining: ReadonlySet<string>; removed: ReadonlySet<string> }> {
  const safeSessionsDir = await findSafeDirectory(cwd, sessionsDir);
  if (safeSessionsDir === undefined) return { remaining: new Set(), removed: new Set() };
  let entries: Dirent<string>[];
  try {
    entries = await readdir(safeSessionsDir, { encoding: 'utf8', withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return { remaining: new Set(), removed: new Set() };
    throw error;
  }

  const remaining = new Set<string>();
  const removed = new Set<string>();
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) {
        return;
      }
      const filePath = join(safeSessionsDir, entry.name);
      const sessionId = entry.name.slice(0, -'.jsonl'.length);
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) return;
        if (now - info.mtimeMs > SESSION_MAX_AGE_MS) {
          await rm(filePath);
          removed.add(sessionId);
        } else {
          remaining.add(sessionId);
        }
      } catch (error) {
        remaining.add(sessionId);
        console.warn(`[SessionCleaner] 跳过无法清理的会话: ${filePath}`, error);
      }
    }),
  );
  return { remaining, removed };
}

async function cleanSkillWorkspaces(
  cwd: string,
  workspacesDir: string,
  remainingSessions: ReadonlySet<string>,
  removedSessions: ReadonlySet<string>,
  now: number,
): Promise<void> {
  const safeRoot = await findSafeDirectory(cwd, workspacesDir);
  if (safeRoot === undefined) return;
  let entries: Dirent<string>[];
  try {
    entries = await readdir(safeRoot, { encoding: 'utf8', withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return;
      const path = join(safeRoot, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink()) return;
        const parentRemoved = removedSessions.has(entry.name);
        const orphanExpired =
          !remainingSessions.has(entry.name) &&
          !parentRemoved &&
          now - info.mtimeMs > SKILL_WORKSPACE_ORPHAN_AGE_MS;
        if (parentRemoved || orphanExpired) await rm(path, { recursive: true });
      } catch (error) {
        console.warn(`[SessionCleaner] 跳过无法清理的 Skill workspace: ${path}`, error);
      }
    }),
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
