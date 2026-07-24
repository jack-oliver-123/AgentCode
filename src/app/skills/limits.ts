export const SKILL_LIMITS = Object.freeze({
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

export function getActiveSkillTokenBudget(modelContextTokens: number): number {
  return boundedTokenBudget(modelContextTokens, SKILL_LIMITS.maxActiveSkillTokens, 0.25);
}

export function getHistoryTokenBudget(modelContextTokens: number): number {
  return boundedTokenBudget(modelContextTokens, SKILL_LIMITS.maxHistoryTokens, 0.25);
}

export function getSummaryInputTokenBudget(modelContextTokens: number): number {
  return boundedTokenBudget(modelContextTokens, SKILL_LIMITS.maxSummaryInputTokens, 0.5);
}

export function getResultSummaryTokenBudget(modelContextTokens: number): number {
  return boundedTokenBudget(modelContextTokens, SKILL_LIMITS.maxResultSummaryTokens, 0.05);
}

function boundedTokenBudget(modelContextTokens: number, fixedMaximum: number, fraction: number): number {
  if (!Number.isSafeInteger(modelContextTokens) || modelContextTokens <= 0) {
    throw new RangeError('modelContextTokens must be a positive safe integer.');
  }
  return Math.min(fixedMaximum, Math.floor(modelContextTokens * fraction));
}
