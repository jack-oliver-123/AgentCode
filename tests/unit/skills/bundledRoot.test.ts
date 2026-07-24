import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { resolveBundledSkillRoot } from '../../../src/app/skills/bundledRoot.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('resolveBundledSkillRoot', () => {
  it('resolves source and dist module URLs to the same published skills directory', async () => {
    const expected = await realpath(join(REPO_ROOT, 'skills'));

    await expect(
      resolveBundledSkillRoot({
        moduleUrl: pathToFileURL(join(REPO_ROOT, 'src', 'app', 'skills', 'bundledRoot.ts')),
      }),
    ).resolves.toBe(expected);
    await expect(
      resolveBundledSkillRoot({
        moduleUrl: pathToFileURL(join(REPO_ROOT, 'dist', 'app', 'skills', 'bundledRoot.js')),
      }),
    ).resolves.toBe(expected);
  });

  it('accepts an injected skills root only when it belongs to an agentcode package', async () => {
    const packageRoot = await createPackageRoot('agentcode');
    const skillsRoot = join(packageRoot, 'skills');

    await expect(resolveBundledSkillRoot({ injectedRoot: skillsRoot })).resolves.toBe(await realpath(skillsRoot));
  });

  it('classifies missing and unrelated injected roots as startup-fatal errors', async () => {
    const validPackageRoot = await createPackageRoot('agentcode');
    const unrelatedPackageRoot = await createPackageRoot('other-package');

    await expect(
      resolveBundledSkillRoot({ injectedRoot: join(validPackageRoot, 'missing-skills') }),
    ).rejects.toMatchObject({ code: 'bundled_skill_root_missing' });
    await expect(resolveBundledSkillRoot({ injectedRoot: join(unrelatedPackageRoot, 'skills') })).rejects.toMatchObject(
      { code: 'bundled_package_invalid' },
    );
  });
});

async function createPackageRoot(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agentcode-bundled-root-'));
  tempRoots.push(root);
  await mkdir(join(root, 'skills'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name }), 'utf8');
  return root;
}
