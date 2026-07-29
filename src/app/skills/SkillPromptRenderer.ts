import { Buffer } from 'node:buffer';

import { estimatePromptTokens } from '../../system-prompt/builder.js';
import type { PromptTokenEstimator } from '../../system-prompt/types.js';
import { getActiveSkillTokenBudget, SKILL_LIMITS } from './limits.js';
import { normalizeSkillResourcePath } from './SkillPackageReader.js';
import type {
  SkillCatalogPromptItem,
  SkillDefinition,
  SkillPlaceholder,
} from './types.js';

export interface SkillPromptRendererOptions {
  readonly estimateTokens?: PromptTokenEstimator;
}

export interface RenderedSkillCatalog {
  readonly content: string;
  readonly selectedNames: readonly string[];
  readonly omittedCount: number;
  readonly estimatedTokens: number;
}

export type RenderedActiveSkills =
  | {
      readonly ok: true;
      readonly content: string;
      readonly estimatedTokens: number;
      readonly packageHashes: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error:
        | {
            readonly code: 'active_skill_budget_exceeded';
            readonly budgetTokens: number;
            readonly estimatedTokens: number;
          }
        | { readonly code: 'duplicate_active_skill'; readonly name: string };
    };

export interface SkillInvocationBindingInput {
  readonly definition: SkillDefinition;
  readonly rawArguments: string;
  readonly argv: readonly string[];
  readonly trigger: 'user' | 'model';
}

export interface SkillBindingDiagnostic {
  readonly code: 'unknown_skill_placeholder';
  readonly token: string;
  readonly offset: number;
  readonly message: string;
}

export type RenderedSkillInvocationBinding =
  | {
      readonly ok: true;
      readonly role: 'user';
      readonly content: string;
      readonly estimatedTokens: number;
      readonly diagnostics: readonly SkillBindingDiagnostic[];
    }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: 'skill_arguments_too_large';
        readonly actualBytes: number;
        readonly maxBytes: number;
      };
    };

export class SkillPromptRenderer {
  readonly #estimateTokens: PromptTokenEstimator | undefined;

  constructor(options: SkillPromptRendererOptions = {}) {
    this.#estimateTokens = options.estimateTokens;
  }

  renderCatalog(items: readonly SkillCatalogPromptItem[]): RenderedSkillCatalog {
    if (items.length === 0) {
      return freezeCatalogResult('', [], 0, 0);
    }
    assertUniqueNames(items);

    for (let selectedCount = items.length; selectedCount >= 0; selectedCount--) {
      const selected = items.slice(0, selectedCount);
      const omittedCount = items.length - selectedCount;
      const content = renderCatalogContent(selected, omittedCount);
      const estimatedTokens = this.#estimate(content);
      if (estimatedTokens <= SKILL_LIMITS.maxCatalogTokens) {
        return freezeCatalogResult(
          content,
          selected.map(({ name }) => name),
          omittedCount,
          estimatedTokens,
        );
      }
    }

    return freezeCatalogResult('', [], items.length, 0);
  }

  renderActiveSkills(
    definitions: readonly SkillDefinition[],
    modelContextTokens: number,
  ): RenderedActiveSkills {
    const seen = new Set<string>();
    for (const definition of definitions) {
      if (seen.has(definition.name)) {
        return Object.freeze({
          ok: false,
          error: Object.freeze({ code: 'duplicate_active_skill', name: definition.name }),
        });
      }
      seen.add(definition.name);
    }

    const content = renderActiveSkillContent(definitions);
    const estimatedTokens = this.#estimate(content);
    const budgetTokens = getActiveSkillTokenBudget(modelContextTokens);
    if (estimatedTokens > budgetTokens) {
      return Object.freeze({
        ok: false,
        error: Object.freeze({
          code: 'active_skill_budget_exceeded',
          budgetTokens,
          estimatedTokens,
        }),
      });
    }

    return Object.freeze({
      ok: true,
      content,
      estimatedTokens,
      packageHashes: Object.freeze(definitions.map(({ packageHash }) => packageHash)),
    });
  }

  renderInvocationBinding(input: SkillInvocationBindingInput): RenderedSkillInvocationBinding {
    const actualBytes = Buffer.byteLength(input.rawArguments, 'utf8');
    if (actualBytes > SKILL_LIMITS.maxArgumentBytes) {
      return Object.freeze({
        ok: false,
        error: Object.freeze({
          code: 'skill_arguments_too_large',
          actualBytes,
          maxBytes: SKILL_LIMITS.maxArgumentBytes,
        }),
      });
    }

    const unknownPlaceholders = uniqueUnknownPlaceholders(input.definition.placeholders);
    const diagnostics = Object.freeze(
      unknownPlaceholders.map((placeholder) =>
        Object.freeze({
          code: 'unknown_skill_placeholder' as const,
          token: placeholder.token,
          offset: placeholder.offset,
          message: `Unknown Skill placeholder ${placeholder.token} remains literal.`,
        }),
      ),
    );
    const positional = Array.from({ length: 10 }, (_, index) => input.argv[index] ?? null);
    const record = {
      schema: 'agentcode-skill-invocation-v1',
      name: input.definition.name,
      sourceId: input.definition.source.sourceId,
      packageHash: input.definition.packageHash,
      trigger: input.trigger,
      bindings: {
        arguments: input.rawArguments,
        positional,
        literalDollar: '$',
      },
      unknownPlaceholders: unknownPlaceholders.map(({ token }) => token),
    };
    const content = [
      '<skill-invocation-binding schema="agentcode-skill-invocation-v1">',
      safeJsonStringify(record),
      '</skill-invocation-binding>',
    ].join('\n');

    return Object.freeze({
      ok: true,
      role: 'user',
      content,
      estimatedTokens: this.#estimate(content),
      diagnostics,
    });
  }

  #estimate(content: string): number {
    return estimatePromptTokens(content, this.#estimateTokens);
  }
}

function renderCatalogContent(
  items: readonly SkillCatalogPromptItem[],
  omittedCount: number,
): string {
  const lines = [
    '<available-skills schema="agentcode-skill-catalog-v1">',
    'Activate a listed Skill with activate_skill using its exact name.',
    ...items.map((item) =>
      safeJsonStringify({
        name: item.name,
        description: item.description,
        source: item.sourceLabel,
      }),
    ),
  ];
  if (omittedCount > 0) {
    lines.push(safeJsonStringify({ omitted: omittedCount }));
  }
  lines.push('</available-skills>');
  return lines.join('\n');
}

function renderActiveSkillContent(definitions: readonly SkillDefinition[]): string {
  if (definitions.length === 0) {
    return '';
  }

  const records = definitions.map((definition) => {
    const safeResources = definition.resources.flatMap((resource) => {
      const normalized = normalizeSkillResourcePath(resource.path);
      if (!normalized.ok) {
        return [];
      }
      return [
        {
          path: normalized.path,
          type: resource.type,
          size: resource.size,
        },
      ];
    });
    const resources = safeResources.slice(0, SKILL_LIMITS.maxEntriesPerPackage);
    return safeJsonStringify({
      name: definition.name,
      source: definition.source.label,
      packageHash: definition.packageHash,
      instructions: definition.body,
      resources,
      omittedResources: definition.resources.length - resources.length,
    });
  });

  return [
    '<active-skills schema="agentcode-active-skills-v1">',
    ...records,
    '</active-skills>',
  ].join('\n');
}

function safeJsonStringify(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function uniqueUnknownPlaceholders(
  placeholders: readonly SkillPlaceholder[],
): readonly Extract<SkillPlaceholder, { kind: 'unknown' }>[] {
  const seen = new Set<string>();
  return placeholders.filter(
    (placeholder): placeholder is Extract<SkillPlaceholder, { kind: 'unknown' }> => {
      if (placeholder.kind !== 'unknown' || seen.has(placeholder.token)) {
        return false;
      }
      seen.add(placeholder.token);
      return true;
    },
  );
}

function assertUniqueNames(items: readonly { readonly name: string }[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name)) {
      throw new Error(`Skill prompt catalog contains duplicate name "${item.name}".`);
    }
    seen.add(item.name);
  }
}

function freezeCatalogResult(
  content: string,
  selectedNames: readonly string[],
  omittedCount: number,
  estimatedTokens: number,
): RenderedSkillCatalog {
  return Object.freeze({
    content,
    selectedNames: Object.freeze([...selectedNames]),
    omittedCount,
    estimatedTokens,
  });
}
