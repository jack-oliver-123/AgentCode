export type SkillExecutionMode = 'shared' | 'isolated';

export type SkillHistoryMode = 'none' | 'summary' | 'recent';

export type SkillPlaceholder =
  | { readonly kind: 'arguments'; readonly token: '$ARGUMENTS'; readonly offset: number }
  | { readonly kind: 'positional'; readonly token: string; readonly index: number; readonly offset: number }
  | { readonly kind: 'literal-dollar'; readonly token: '$$'; readonly offset: number }
  | { readonly kind: 'unknown'; readonly token: string; readonly offset: number };

export type SkillDiagnosticSeverity = 'error' | 'warning';

export interface SkillDiagnostic {
  readonly code: string;
  readonly severity: SkillDiagnosticSeverity;
  readonly message: string;
  readonly recoverable: boolean;
  readonly field?: string;
}

export interface SkillDefinitionDraft {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly allowedTools: readonly string[];
  /** Standard allowed-tools is interoperability metadata, never an AgentCode grant. */
  readonly allowedToolsAuthoritative: false;
  readonly execution: SkillExecutionMode;
  readonly visibleTools: readonly string[];
  readonly history: SkillHistoryMode;
  readonly historyTurns?: number;
  readonly model?: string;
  readonly placeholders: readonly SkillPlaceholder[];
}

export type SkillScope =
  | 'project-agentcode'
  | 'project-agents'
  | 'user-agentcode'
  | 'user-agents'
  | 'bundled';

export interface SkillSource {
  readonly scope: SkillScope;
  readonly sourceId: string;
  readonly relativePackagePath: string;
  readonly label: string;
}

export type SkillResourceEntry = SkillResourceDirectoryEntry | SkillResourceFileEntry;

export interface SkillResourceDirectoryEntry {
  readonly path: string;
  readonly type: 'directory';
  readonly size: 0;
  readonly sha256: null;
}

export interface SkillResourceFileEntry {
  readonly path: string;
  readonly type: 'file';
  readonly size: number;
  readonly sha256: string;
}

export interface SkillDefinition extends SkillDefinitionDraft {
  readonly source: SkillSource;
  readonly definitionHash: string;
  readonly packageHash: string;
  readonly resources: readonly SkillResourceEntry[];
}

export interface SkillPackageSnapshot {
  readonly definition: SkillDefinition;
  readonly source: SkillSource;
  readonly definitionHash: string;
  readonly packageHash: string;
  readonly resources: readonly SkillResourceEntry[];
}

export interface SkillCatalogCandidate {
  readonly name: string;
  readonly source: SkillSource;
  readonly packageHash?: string;
  readonly diagnostics: readonly SkillDiagnostic[];
}

export interface SkillCatalogPromptItem {
  readonly name: string;
  readonly description: string;
  readonly sourceLabel: string;
  readonly packageHash: string;
}

export interface SkillCatalogSnapshot {
  readonly generation: number;
  readonly effectiveByName: ReadonlyMap<string, SkillDefinition>;
  readonly shadowed: readonly SkillCatalogCandidate[];
  readonly quarantined: readonly SkillCatalogCandidate[];
  readonly diagnostics: readonly SkillDiagnostic[];
  readonly catalogPromptItems: readonly SkillCatalogPromptItem[];
  readonly watchState: 'static' | 'ready' | 'degraded' | 'reloading';
}

export interface SkillSessionActiveItem {
  readonly name: string;
  readonly sourceId: string;
  readonly packageHash: string;
  readonly activatedAt: number;
  readonly lastUsedOrder: number;
}

export interface SkillSessionSnapshot {
  readonly sessionId: string;
  readonly activeShared: readonly SkillSessionActiveItem[];
  readonly lastUsedOrder: number;
  readonly activeChild?: {
    readonly skillRunId: string;
    readonly name: string;
    readonly packageHash: string;
  };
  readonly generation: number;
  readonly fault?: 'archive_io_uncertain';
}

export interface SkillInvocation {
  readonly skillRunId: string;
  readonly name: string;
  readonly sourceId: string;
  readonly packageHash: string;
  readonly providerContent: string;
  readonly uiText: string;
  readonly rawArguments: string;
  readonly argv: readonly string[];
  readonly trigger: 'user' | 'model';
  readonly parentRunId?: string;
}

export type SkillParseResult =
  | {
      readonly ok: true;
      readonly value: SkillDefinitionDraft;
      readonly diagnostics: readonly SkillDiagnostic[];
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly SkillDiagnostic[];
    };

export interface ParseSkillOptions {
  readonly directoryName: string;
}
