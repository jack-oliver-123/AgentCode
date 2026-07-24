import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'agentcode';
const MAX_PACKAGE_JSON_BYTES = 64 * 1024;

export type BundledSkillRootErrorCode = 'bundled_skill_root_missing' | 'bundled_package_invalid';

export class BundledSkillRootError extends Error {
  constructor(
    readonly code: BundledSkillRootErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BundledSkillRootError';
  }
}

export interface ResolveBundledSkillRootOptions {
  readonly moduleUrl?: string | URL;
  readonly injectedRoot?: string;
}

export async function resolveBundledSkillRoot(options: ResolveBundledSkillRootOptions = {}): Promise<string> {
  if (options.injectedRoot !== undefined) {
    return validatePackageRoot(dirname(resolve(options.injectedRoot)), resolve(options.injectedRoot));
  }

  const moduleUrl = options.moduleUrl ?? import.meta.url;
  let current = dirname(fileURLToPath(moduleUrl));
  for (;;) {
    const packageJson = join(current, 'package.json');
    if (await isPresent(packageJson)) {
      return validatePackageRoot(current, join(current, 'skills'));
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new BundledSkillRootError('bundled_skill_root_missing', 'Unable to locate the bundled Skill package root.');
    }
    current = parent;
  }
}

async function validatePackageRoot(packageRoot: string, skillsRoot: string): Promise<string> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(skillsRoot);
  } catch {
    throw new BundledSkillRootError('bundled_skill_root_missing', 'Bundled Skill root is unavailable.');
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new BundledSkillRootError('bundled_skill_root_missing', 'Bundled Skill root is unavailable.');
  }

  const packageJson = join(packageRoot, 'package.json');
  const packageName = await readPackageName(packageJson);
  if (packageName !== PACKAGE_NAME) {
    throw new BundledSkillRootError(
      'bundled_package_invalid',
      'Bundled Skills do not belong to the AgentCode package.',
    );
  }
  return realpath(skillsRoot);
}

async function readPackageName(packageJson: string): Promise<string | undefined> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(packageJson);
  } catch {
    throw new BundledSkillRootError('bundled_package_invalid', 'Bundled Skill package metadata is unavailable.');
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_PACKAGE_JSON_BYTES) {
    throw new BundledSkillRootError('bundled_package_invalid', 'Bundled Skill package metadata is invalid.');
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(packageJson, 'utf8'));
    return isRecord(parsed) && typeof parsed.name === 'string' ? parsed.name : undefined;
  } catch {
    throw new BundledSkillRootError('bundled_package_invalid', 'Bundled Skill package metadata is invalid.');
  }
}

async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
