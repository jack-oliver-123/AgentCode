import { describe, expect, it } from 'vitest';

import {
  type ExecFileRunner,
  type WindowsAclChainSnapshot,
  type WindowsAclPathSnapshot,
  type WindowsAclSnapshot,
  createWindowsAclPort,
  parseWhoAmIUserCsv,
  validateWindowsAclChainSnapshot,
  validateWindowsAclSnapshot,
} from '../../../src/shared/windowsAcl.js';

const USER_SID = 'S-1-5-21-1000';
const SYSTEM_SID = 'S-1-5-18';

describe('windowsAcl', () => {
  it('parses quoted whoami CSV without locale-dependent headings', () => {
    expect(parseWhoAmIUserCsv('"DOMAIN\\user","S-1-5-21-1000"\r\n')).toEqual({
      account: 'DOMAIN\\user',
      sid: USER_SID,
    });
    expect(() => parseWhoAmIUserCsv('broken')).toThrow('whoami');
  });

  it('uses argument arrays and a static PowerShell script to secure and verify a root', async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const snapshot = validRootChainSnapshot();
    const execFile: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args: [...args], ...(options.env !== undefined ? { env: options.env } : {}) });
      if (file.endsWith('\\whoami.exe')) return { stdout: '"DOMAIN\\user","S-1-5-21-1000"\r\n', stderr: '' };
      if (file.endsWith('\\powershell.exe')) return { stdout: JSON.stringify(snapshot), stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const port = createWindowsAclPort({ execFile, systemRoot: 'C:\\Windows' });

    await port.secureRoot('C:\\private path');

    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({
      file: 'C:\\Windows\\System32\\whoami.exe',
      args: ['/user', '/fo', 'csv', '/nh'],
    });
    expect(calls[1]).toMatchObject({
      file: 'C:\\Windows\\System32\\icacls.exe',
      args: ['C:\\private path', '/inheritance:r', '/grant:r', `*${USER_SID}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`],
    });
    expect(calls[2]).toMatchObject({
      file: 'C:\\Windows\\System32\\icacls.exe',
      args: ['C:\\private path', '/setowner', 'DOMAIN\\user'],
    });
    expect(calls[3]?.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(calls[3]?.args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-Command', expect.any(String)]);
    expect(calls[3]?.args[3]).not.toContain('C:\\private path');
    expect(calls[3]?.env?.['AGENTCODE_ACL_TARGET']).toBe('C:\\private path');
  });

  it('grants the current user full control before setowner on restricted parent ACLs', async () => {
    const target = 'C:\\restricted parent\\private';
    const snapshot = validRootChainSnapshot();
    snapshot.rootPath = target;
    snapshot.targetPath = target;
    snapshot.entries[0]!.path = target;
    let rootAclSecured = false;
    const execFile: ExecFileRunner = async (file, args) => {
      if (file.endsWith('\\whoami.exe')) return { stdout: '"DOMAIN\\user","S-1-5-21-1000"\r\n', stderr: '' };
      if (file.endsWith('\\powershell.exe')) {
        return { stdout: JSON.stringify(snapshot), stderr: '' };
      }
      if (args.includes('/inheritance:r')) {
        rootAclSecured = true;
        return { stdout: '', stderr: '' };
      }
      if (args.includes('/setowner') && !rootAclSecured) {
        throw Object.assign(new Error('Access is denied.'), { code: 5 });
      }
      return { stdout: '', stderr: '' };
    };

    await expect(
      createWindowsAclPort({ execFile, systemRoot: 'C:\\Windows' }).secureRoot(target),
    ).resolves.toBeUndefined();
  });

  it('canonicalizes ACL targets with Windows path semantics on every host', async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execFile: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args: [...args], ...(options.env !== undefined ? { env: options.env } : {}) });
      if (file.endsWith('\\whoami.exe')) return { stdout: '"DOMAIN\\user","S-1-5-21-1000"\r\n', stderr: '' };
      if (file.endsWith('\\powershell.exe')) {
        return { stdout: JSON.stringify(validRootChainSnapshot()), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    await createWindowsAclPort({ execFile, systemRoot: 'C:\\Windows' }).secureRoot('C:\\private path\\.');

    expect(calls[1]?.args[0]).toBe('C:\\private path');
    expect(calls[3]?.env?.['AGENTCODE_ACL_TARGET']).toBe('C:\\private path');
  });

  it('rejects extra principals, wrong owners, deny entries, and unsafe inheritance', () => {
    expect(() =>
      validateWindowsAclSnapshot(
        { ...validRootSnapshot(), ownerSid: 'S-1-5-21-other' },
        { userSid: USER_SID, kind: 'root' },
      ),
    ).toThrow('owner');

    expect(() =>
      validateWindowsAclSnapshot(
        {
          ...validRootSnapshot(),
          aces: [...validRootSnapshot().aces, fullControlAce('S-1-5-32-545', false)],
        },
        { userSid: USER_SID, kind: 'root' },
      ),
    ).toThrow('principal');

    expect(() =>
      validateWindowsAclSnapshot(
        {
          ...validRootSnapshot(),
          aces: [{ ...fullControlAce(USER_SID, false), type: 'Deny' }, fullControlAce(SYSTEM_SID, false)],
        },
        { userSid: USER_SID, kind: 'root' },
      ),
    ).toThrow('allow');

    expect(() =>
      validateWindowsAclSnapshot(
        {
          ...validRootSnapshot(),
          aces: [fullControlAce(USER_SID, true), fullControlAce(SYSTEM_SID, true)],
        },
        { userSid: USER_SID, kind: 'root' },
      ),
    ).toThrow('inherit');
  });

  it('allows child entries inherited only from the verified private root', () => {
    const child: WindowsAclSnapshot = {
      ownerSid: USER_SID,
      aces: [
        { ...fullControlAce(USER_SID, true), inheritedFrom: 'C:\\private' },
        { ...fullControlAce(SYSTEM_SID, true), inheritedFrom: 'C:\\private' },
      ],
    };
    expect(() =>
      validateWindowsAclSnapshot(child, {
        userSid: USER_SID,
        kind: 'child',
        verifiedRoot: 'C:\\private',
      }),
    ).not.toThrow();

    child.aces[0]!.inheritedFrom = 'C:\\outside';
    expect(() =>
      validateWindowsAclSnapshot(child, {
        userSid: USER_SID,
        kind: 'child',
        verifiedRoot: 'C:\\private',
      }),
    ).toThrow('inheritance source');
  });

  it('proves inherited child ACLs from a protected root through the complete path chain', () => {
    const chain = validChainSnapshot();

    expect(() =>
      validateWindowsAclChainSnapshot(chain, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: 'C:\\private\\nested\\secret.txt',
      }),
    ).not.toThrow();

    chain.entries[1]!.aces[0] = fullControlAce(USER_SID, false);
    expect(() =>
      validateWindowsAclChainSnapshot(chain, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: 'C:\\private\\nested\\secret.txt',
      }),
    ).toThrow('inherit');
  });

  it('rejects unprotected roots, outside or discontinuous targets, and reparse points', () => {
    const unprotected = validChainSnapshot();
    unprotected.entries[0]!.accessRulesProtected = false;
    expect(() =>
      validateWindowsAclChainSnapshot(unprotected, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: 'C:\\private\\nested\\secret.txt',
      }),
    ).toThrow('protected');

    const outside = validChainSnapshot();
    outside.targetPath = 'C:\\outside\\secret.txt';
    outside.entries[2]!.path = outside.targetPath;
    expect(() =>
      validateWindowsAclChainSnapshot(outside, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: outside.targetPath,
      }),
    ).toThrow('inside');

    const discontinuous = validChainSnapshot();
    discontinuous.entries[1]!.path = 'C:\\private\\other';
    expect(() =>
      validateWindowsAclChainSnapshot(discontinuous, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: 'C:\\private\\nested\\secret.txt',
      }),
    ).toThrow('continuous');

    const reparse = validChainSnapshot();
    reparse.entries[1]!.reparsePoint = true;
    expect(() =>
      validateWindowsAclChainSnapshot(reparse, {
        userSid: USER_SID,
        verifiedRoot: 'C:\\private',
        target: 'C:\\private\\nested\\secret.txt',
      }),
    ).toThrow('reparse');
  });

  it('uses a static chain read-back for child verification instead of trusting the supplied root label', async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execFile: ExecFileRunner = async (file, args, options) => {
      calls.push({ file, args: [...args], ...(options.env !== undefined ? { env: options.env } : {}) });
      if (file.endsWith('\\whoami.exe')) return { stdout: '"DOMAIN\\user","S-1-5-21-1000"\r\n', stderr: '' };
      if (file.endsWith('\\powershell.exe')) return { stdout: JSON.stringify(validChainSnapshot()), stderr: '' };
      return { stdout: '', stderr: '' };
    };

    await createWindowsAclPort({ execFile, systemRoot: 'C:\\Windows' }).verifyChild(
      'C:\\private',
      'C:\\private\\nested\\secret.txt',
    );

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      env: {
        AGENTCODE_ACL_TARGET: 'C:\\private\\nested\\secret.txt',
        AGENTCODE_ACL_VERIFIED_ROOT: 'C:\\private',
      },
    });
    const script = calls[1]!.args[3];
    expect(script).toContain('AreAccessRulesProtected');
    expect(script).not.toContain('inheritedFrom = if ($_.IsInherited -and $verifiedRoot)');
  });
});

function validRootSnapshot(): WindowsAclSnapshot {
  return {
    ownerSid: USER_SID,
    aces: [fullControlAce(USER_SID, false), fullControlAce(SYSTEM_SID, false)],
  };
}

function fullControlAce(sid: string, inherited: boolean) {
  return {
    sid,
    type: 'Allow' as const,
    rights: 'FullControl',
    inherited,
    inheritanceFlags: 'ContainerInherit, ObjectInherit',
    inheritedFrom: null as string | null,
  };
}

function validChainSnapshot(): WindowsAclChainSnapshot {
  return {
    rootPath: 'C:\\private',
    targetPath: 'C:\\private\\nested\\secret.txt',
    entries: [
      pathSnapshot('C:\\private', 'directory', true, false, [
        fullControlAce(USER_SID, false),
        fullControlAce(SYSTEM_SID, false),
      ]),
      pathSnapshot('C:\\private\\nested', 'directory', false, false, [
        fullControlAce(USER_SID, true),
        fullControlAce(SYSTEM_SID, true),
      ]),
      pathSnapshot('C:\\private\\nested\\secret.txt', 'file', false, false, [
        fullControlAce(USER_SID, true),
        fullControlAce(SYSTEM_SID, true),
      ]),
    ],
  };
}

function validRootChainSnapshot(): WindowsAclChainSnapshot {
  return {
    rootPath: 'C:\\private path',
    targetPath: 'C:\\private path',
    entries: [
      pathSnapshot('C:\\private path', 'directory', true, false, [
        fullControlAce(USER_SID, false),
        fullControlAce(SYSTEM_SID, false),
      ]),
    ],
  };
}

function pathSnapshot(
  path: string,
  kind: 'directory' | 'file',
  accessRulesProtected: boolean,
  reparsePoint: boolean,
  aces: WindowsAclSnapshot['aces'],
): WindowsAclPathSnapshot {
  return {
    path,
    kind,
    accessRulesProtected,
    reparsePoint,
    ownerSid: USER_SID,
    aces,
  };
}
