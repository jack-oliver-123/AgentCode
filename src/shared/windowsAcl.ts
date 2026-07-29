import { execFile as nodeExecFile } from 'node:child_process';
import { win32 } from 'node:path';

const SYSTEM_SID = 'S-1-5-18';
const ACL_TARGET_ENV = 'AGENTCODE_ACL_TARGET';
const ACL_ROOT_ENV = 'AGENTCODE_ACL_VERIFIED_ROOT';

const READ_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:AGENTCODE_ACL_TARGET
$verifiedRoot = $env:AGENTCODE_ACL_VERIFIED_ROOT

function Read-AgentCodeAclEntry([string]$path) {
  $item = Get-Item -LiteralPath $path -Force
  $acl = Get-Acl -LiteralPath $path
  $owner = ([System.Security.Principal.NTAccount]$acl.Owner).Translate([System.Security.Principal.SecurityIdentifier]).Value
  $aces = @($acl.Access | ForEach-Object {
    $sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    [pscustomobject]@{
      sid = $sid
      type = $_.AccessControlType.ToString()
      rights = $_.FileSystemRights.ToString()
      inherited = [bool]$_.IsInherited
      inheritanceFlags = $_.InheritanceFlags.ToString()
      inheritedFrom = $null
    }
  })
  [pscustomobject]@{
    path = $item.FullName
    kind = if ($item.PSIsContainer) { 'directory' } else { 'file' }
    accessRulesProtected = [bool]$acl.AreAccessRulesProtected
    reparsePoint = [bool](($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    ownerSid = $owner
    aces = $aces
  }
}

$targetPath = [System.IO.Path]::GetFullPath($target)
$paths = @()
if ([string]::IsNullOrWhiteSpace($verifiedRoot)) {
  $paths = @($targetPath)
} else {
  $rootPath = [System.IO.Path]::GetFullPath($verifiedRoot)
  $current = $targetPath
  $reversePaths = @()
  while ($true) {
    $reversePaths += $current
    if ([string]::Equals($current, $rootPath, [System.StringComparison]::OrdinalIgnoreCase)) { break }
    $parent = [System.IO.Directory]::GetParent($current)
    if ($null -eq $parent) { throw 'ACL target is outside the verified root.' }
    $next = $parent.FullName
    if ([string]::Equals($next, $current, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw 'ACL target is outside the verified root.'
    }
    $current = $next
  }
  [array]::Reverse($reversePaths)
  $paths = $reversePaths
}

$entries = @($paths | ForEach-Object { Read-AgentCodeAclEntry $_ })
[pscustomobject]@{
  rootPath = $paths[0]
  targetPath = $paths[$paths.Count - 1]
  entries = $entries
} | ConvertTo-Json -Compress -Depth 7
`.trim();

export interface ExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecFileOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface WindowsAclAce {
  sid: string;
  type: string;
  rights: string;
  inherited: boolean;
  inheritanceFlags: string;
  inheritedFrom: string | null;
}

export interface WindowsAclSnapshot {
  ownerSid: string;
  aces: WindowsAclAce[];
}

export interface WindowsAclPathSnapshot extends WindowsAclSnapshot {
  path: string;
  kind: 'directory' | 'file';
  accessRulesProtected: boolean;
  reparsePoint: boolean;
}

export interface WindowsAclChainSnapshot {
  rootPath: string;
  targetPath: string;
  entries: WindowsAclPathSnapshot[];
}

export interface WindowsAclPort {
  secureRoot(path: string): Promise<void>;
  verifyChild(root: string, path: string): Promise<void>;
}

export interface CreateWindowsAclPortOptions {
  readonly execFile?: ExecFileRunner;
  readonly systemRoot?: string;
}

export function createWindowsAclPort(options: CreateWindowsAclPortOptions = {}): WindowsAclPort {
  const execFile = options.execFile ?? runExecFile;
  const systemTools = resolveWindowsSystemTools(options.systemRoot);
  let identityPromise: Promise<{ account: string; sid: string }> | undefined;

  const getIdentity = (): Promise<{ account: string; sid: string }> => {
    identityPromise ??= execFile(systemTools.whoami, ['/user', '/fo', 'csv', '/nh'], {}).then((result) =>
      parseWhoAmIUserCsv(result.stdout),
    );
    return identityPromise;
  };

  return Object.freeze({
    async secureRoot(path: string): Promise<void> {
      const target = win32.resolve(path);
      const identity = await getIdentity();
      // 新建目录的 owner 可收紧 DACL，但父 ACL 可能未授予 WRITE_OWNER；先补足当前用户权限。
      await execFile(
        systemTools.icacls,
        [target, '/inheritance:r', '/grant:r', `*${identity.sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`],
        {},
      );
      await execFile(systemTools.icacls, [target, '/setowner', identity.account], {});
      const chain = await readAclChainSnapshot(execFile, systemTools.powershell, target);
      validateWindowsAclRootChain(chain, { userSid: identity.sid, target });
    },

    async verifyChild(root: string, path: string): Promise<void> {
      const identity = await getIdentity();
      const verifiedRoot = win32.resolve(root);
      const target = win32.resolve(path);
      const chain = await readAclChainSnapshot(execFile, systemTools.powershell, target, verifiedRoot);
      validateWindowsAclChainSnapshot(chain, {
        userSid: identity.sid,
        verifiedRoot,
        target,
      });
    },
  });
}

export function parseWhoAmIUserCsv(value: string): { account: string; sid: string } {
  const match = value.trim().match(/^"((?:[^"]|"")*)","(S-[0-9-]+)"$/u);
  if (match === null) throw new Error('Unable to parse whoami user identity.');
  return { account: match[1]!.replace(/""/gu, '"'), sid: match[2]! };
}

export function validateWindowsAclSnapshot(
  snapshot: WindowsAclSnapshot,
  options:
    | { readonly userSid: string; readonly kind: 'root' }
    | { readonly userSid: string; readonly kind: 'child'; readonly verifiedRoot: string },
): void {
  if (foldSid(snapshot.ownerSid) !== foldSid(options.userSid)) {
    throw new Error('Windows private path owner does not match the current user.');
  }
  if (snapshot.aces.length !== 2) {
    throw new Error('Windows private path contains an unexpected principal.');
  }

  const expectedSids = new Set([foldSid(options.userSid), foldSid(SYSTEM_SID)]);
  const actualSids = new Set<string>();
  for (const ace of snapshot.aces) {
    if (ace.type !== 'Allow') throw new Error('Windows private path must contain only allow entries.');
    if (
      !ace.rights
        .split(',')
        .map((part) => part.trim())
        .includes('FullControl')
    ) {
      throw new Error('Windows private path entries must grant FullControl.');
    }
    const sid = foldSid(ace.sid);
    if (!expectedSids.has(sid) || actualSids.has(sid)) {
      throw new Error('Windows private path contains an unexpected principal.');
    }
    actualSids.add(sid);

    if (options.kind === 'root') {
      if (ace.inherited) throw new Error('Windows private root must disable inherited allow entries.');
      const flags = new Set(ace.inheritanceFlags.split(',').map((part) => part.trim()));
      if (!flags.has('ContainerInherit') || !flags.has('ObjectInherit')) {
        throw new Error('Windows private root entries must inherit to child objects.');
      }
    } else if (
      ace.inherited &&
      (ace.inheritedFrom === null ||
        comparableWindowsPath(ace.inheritedFrom) !== comparableWindowsPath(options.verifiedRoot))
    ) {
      throw new Error('Windows private child has an unsafe inheritance source.');
    }
  }

  if (actualSids.size !== expectedSids.size) {
    throw new Error('Windows private path is missing an expected principal.');
  }
}

export function validateWindowsAclChainSnapshot(
  chain: WindowsAclChainSnapshot,
  options: {
    readonly userSid: string;
    readonly verifiedRoot: string;
    readonly target: string;
  },
): void {
  const root = normalizeWindowsPath(options.verifiedRoot);
  const target = normalizeWindowsPath(options.target);
  const relative = win32.relative(root, target);
  if (
    relative.length === 0 ||
    win32.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${win32.sep}`)
  ) {
    throw new Error('Windows private child must be inside the verified private root.');
  }
  if (
    comparableWindowsPath(chain.rootPath) !== comparableWindowsPath(root) ||
    comparableWindowsPath(chain.targetPath) !== comparableWindowsPath(target)
  ) {
    throw new Error('Windows ACL chain does not match the requested root and target.');
  }

  const segments = relative.split(/[\\/]/u).filter((segment) => segment.length > 0);
  const expectedPaths = [root];
  let current = root;
  for (const segment of segments) {
    current = win32.join(current, segment);
    expectedPaths.push(current);
  }
  if (chain.entries.length !== expectedPaths.length) {
    throw new Error('Windows ACL chain is not continuous.');
  }

  for (let index = 0; index < chain.entries.length; index++) {
    const entry = chain.entries[index]!;
    if (comparableWindowsPath(entry.path) !== comparableWindowsPath(expectedPaths[index]!)) {
      throw new Error('Windows ACL chain is not continuous.');
    }
    if (entry.reparsePoint) throw new Error('Windows private path contains a reparse point.');
    if (index < chain.entries.length - 1 && entry.kind !== 'directory') {
      throw new Error('Windows ACL chain contains a non-directory ancestor.');
    }
  }

  const rootEntry = chain.entries[0]!;
  validateWindowsAclRootEntry(rootEntry, options.userSid);
  for (let index = 1; index < chain.entries.length; index++) {
    const entry = chain.entries[index]!;
    if (entry.accessRulesProtected) {
      throw new Error('Windows private child must retain inheritance from the verified root.');
    }
    if (entry.aces.some((ace) => !ace.inherited)) {
      throw new Error('Windows private child has an unsafe inheritance source.');
    }
    validateWindowsAclSnapshot(
      {
        ownerSid: entry.ownerSid,
        aces: entry.aces.map((ace) => ({
          ...ace,
          inheritedFrom: ace.inherited ? root : null,
        })),
      },
      { userSid: options.userSid, kind: 'child', verifiedRoot: root },
    );
  }
}

async function readAclChainSnapshot(
  execFile: ExecFileRunner,
  powershellPath: string,
  target: string,
  verifiedRoot?: string,
): Promise<WindowsAclChainSnapshot> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [ACL_TARGET_ENV]: target,
    ...(verifiedRoot !== undefined ? { [ACL_ROOT_ENV]: verifiedRoot } : {}),
  };
  const result = await execFile(powershellPath, ['-NoProfile', '-NonInteractive', '-Command', READ_ACL_SCRIPT], {
    env,
  });
  let value: unknown;
  try {
    value = JSON.parse(result.stdout) as unknown;
  } catch {
    throw new Error('Unable to parse Windows ACL read-back output.');
  }
  if (!isAclChainSnapshot(value)) throw new Error('Windows ACL read-back output has an invalid schema.');
  return value;
}

function resolveWindowsSystemTools(systemRoot = process.env['SystemRoot'] ?? process.env['WINDIR']): {
  readonly whoami: string;
  readonly icacls: string;
  readonly powershell: string;
} {
  if (systemRoot === undefined || systemRoot.includes('\0') || !/^[A-Za-z]:[\\/]/u.test(systemRoot)) {
    throw new Error('Unable to resolve the Windows system directory.');
  }
  const system32 = win32.join(win32.normalize(systemRoot), 'System32');
  return Object.freeze({
    whoami: win32.join(system32, 'whoami.exe'),
    icacls: win32.join(system32, 'icacls.exe'),
    powershell: win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  });
}

function validateWindowsAclRootChain(
  chain: WindowsAclChainSnapshot,
  options: { readonly userSid: string; readonly target: string },
): void {
  if (
    chain.entries.length !== 1 ||
    comparableWindowsPath(chain.rootPath) !== comparableWindowsPath(options.target) ||
    comparableWindowsPath(chain.targetPath) !== comparableWindowsPath(options.target)
  ) {
    throw new Error('Windows private root ACL read-back is inconsistent.');
  }
  validateWindowsAclRootEntry(chain.entries[0]!, options.userSid);
}

function validateWindowsAclRootEntry(entry: WindowsAclPathSnapshot, userSid: string): void {
  if (entry.kind !== 'directory') throw new Error('Windows private root must be a directory.');
  if (entry.reparsePoint) throw new Error('Windows private root must not be a reparse point.');
  if (!entry.accessRulesProtected) {
    throw new Error('Windows private root ACL must be protected from external inheritance.');
  }
  validateWindowsAclSnapshot(entry, { userSid, kind: 'root' });
}

function isAclSnapshot(value: unknown): value is WindowsAclSnapshot {
  return (
    isRecord(value) &&
    typeof value['ownerSid'] === 'string' &&
    Array.isArray(value['aces']) &&
    value['aces'].every(
      (entry) =>
        isRecord(entry) &&
        typeof entry['sid'] === 'string' &&
        typeof entry['type'] === 'string' &&
        typeof entry['rights'] === 'string' &&
        typeof entry['inherited'] === 'boolean' &&
        typeof entry['inheritanceFlags'] === 'string' &&
        (entry['inheritedFrom'] === null || typeof entry['inheritedFrom'] === 'string'),
    )
  );
}

function isAclPathSnapshot(value: unknown): value is WindowsAclPathSnapshot {
  if (!isAclSnapshot(value)) return false;
  const record = value as WindowsAclSnapshot & Record<string, unknown>;
  return (
    typeof record['path'] === 'string' &&
    (record['kind'] === 'directory' || record['kind'] === 'file') &&
    typeof record['accessRulesProtected'] === 'boolean' &&
    typeof record['reparsePoint'] === 'boolean'
  );
}

function isAclChainSnapshot(value: unknown): value is WindowsAclChainSnapshot {
  return (
    isRecord(value) &&
    typeof value['rootPath'] === 'string' &&
    typeof value['targetPath'] === 'string' &&
    Array.isArray(value['entries']) &&
    value['entries'].every(isAclPathSnapshot)
  );
}

function runExecFile(file: string, args: readonly string[], options: ExecFileOptions): Promise<ExecFileResult> {
  return new Promise((resolvePromise, reject) => {
    nodeExecFile(
      file,
      [...args],
      { windowsHide: true, encoding: 'utf8', ...(options.env !== undefined ? { env: options.env } : {}) },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
  });
}

function foldSid(value: string): string {
  return value.toUpperCase();
}

function comparableWindowsPath(value: string): string {
  return normalizeWindowsPath(value).toLowerCase();
}

function normalizeWindowsPath(value: string): string {
  return win32.normalize(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
