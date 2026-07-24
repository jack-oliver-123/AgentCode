import { parseDocument } from 'yaml';

import type {
  ParseSkillOptions,
  SkillDefinitionDraft,
  SkillDiagnostic,
  SkillExecutionMode,
  SkillHistoryMode,
  SkillParseResult,
  SkillPlaceholder,
} from './types.js';

const SKILL_NAME_PATTERN = /^(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const EXECUTION_KEY = 'agentcode.execution';
const VISIBLE_TOOLS_KEY = 'agentcode.visible-tools';
const HISTORY_KEY = 'agentcode.history';
const HISTORY_TURNS_KEY = 'agentcode.history-turns';
const MODEL_KEY = 'agentcode.model';

interface ExtractedFrontmatter {
  readonly yaml: string;
  readonly body: string;
}

export function parseSkill(rawDocument: string, options: ParseSkillOptions): SkillParseResult {
  const extracted = extractFrontmatter(rawDocument);
  if (!extracted.ok) return extracted;

  const parsed = parseYamlMapping(extracted.value.yaml);
  if (!parsed.ok) return parsed;

  const diagnostics: SkillDiagnostic[] = [];
  const frontmatter = parsed.value;
  const name = readRequiredString(frontmatter, 'name', diagnostics);
  const description = readRequiredString(frontmatter, 'description', diagnostics);
  const metadata = readMetadata(frontmatter['metadata'], diagnostics);

  validateName(name, options.directoryName, diagnostics);
  validateDescription(description, diagnostics);

  const execution = readExecution(metadata, diagnostics);
  const visibleTools = readVisibleTools(metadata, diagnostics);
  const history = readHistory(metadata, execution, diagnostics);
  const historyTurns = readHistoryTurns(metadata, execution, history, diagnostics);
  const model = readModel(metadata, execution, diagnostics);
  const allowedTools = readOptionalToolList(frontmatter['allowed-tools'], diagnostics);
  const license = readOptionalString(frontmatter, 'license', diagnostics);
  const compatibility = readOptionalString(frontmatter, 'compatibility', diagnostics);
  const placeholderScan = scanPlaceholders(extracted.value.body);
  diagnostics.push(...placeholderScan.diagnostics);

  if (
    hasErrors(diagnostics) ||
    name === undefined ||
    description === undefined ||
    metadata === undefined ||
    execution === undefined ||
    visibleTools === undefined ||
    history === undefined ||
    allowedTools === undefined
  ) {
    return deepFreeze({ ok: false, diagnostics });
  }

  const value: SkillDefinitionDraft = {
    name,
    description,
    body: extracted.value.body,
    ...(license !== undefined ? { license } : {}),
    ...(compatibility !== undefined ? { compatibility } : {}),
    metadata,
    allowedTools,
    allowedToolsAuthoritative: false,
    execution,
    visibleTools,
    history,
    ...(historyTurns !== undefined ? { historyTurns } : {}),
    ...(model !== undefined ? { model } : {}),
    placeholders: placeholderScan.placeholders,
  };

  return deepFreeze({ ok: true, value, diagnostics });
}

function extractFrontmatter(rawDocument: string):
  | { readonly ok: true; readonly value: ExtractedFrontmatter }
  | { readonly ok: false; readonly diagnostics: readonly SkillDiagnostic[] } {
  const opening = rawDocument.match(/^---\r?\n/u);
  if (opening === null) {
    return failure('missing_frontmatter', 'SKILL.md must begin with a YAML frontmatter delimiter.');
  }

  const closingPattern = /^---\r?$/gmu;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(rawDocument);
  if (closing === null) {
    return failure('unterminated_frontmatter', 'SKILL.md frontmatter is missing its closing delimiter.');
  }

  let bodyOffset = closing.index + closing[0].length;
  if (rawDocument[bodyOffset] === '\n') bodyOffset++;

  return {
    ok: true,
    value: {
      yaml: rawDocument.slice(opening[0].length, closing.index),
      body: rawDocument.slice(bodyOffset),
    },
  };
}

function parseYamlMapping(yaml: string):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly diagnostics: readonly SkillDiagnostic[] } {
  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(yaml, { strict: true, uniqueKeys: true });
  } catch {
    return failure('invalid_yaml', 'SKILL.md frontmatter is not valid YAML.');
  }

  if (document.errors.length > 0) {
    return failure('invalid_yaml', 'SKILL.md frontmatter is not valid YAML.');
  }

  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 0 }) as unknown;
  } catch {
    return failure('invalid_yaml', 'SKILL.md frontmatter contains unsupported YAML aliases.');
  }

  if (!isPlainRecord(value)) {
    return failure('invalid_frontmatter', 'SKILL.md frontmatter must be a mapping.');
  }
  return { ok: true, value };
}

function readRequiredString(
  record: Record<string, unknown>,
  field: string,
  diagnostics: SkillDiagnostic[],
): string | undefined {
  const value = record[field];
  if (typeof value !== 'string') {
    diagnostics.push(errorDiagnostic(`invalid_${field}`, `${field} must be a string.`, field));
    return undefined;
  }
  return value;
}

function readOptionalString(
  record: Record<string, unknown>,
  field: string,
  diagnostics: SkillDiagnostic[],
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    diagnostics.push(errorDiagnostic(`invalid_${field}`, `${field} must be a string.`, field));
    return undefined;
  }
  return value;
}

function readMetadata(
  value: unknown,
  diagnostics: SkillDiagnostic[],
): Readonly<Record<string, string>> | undefined {
  if (!isPlainRecord(value)) {
    diagnostics.push(errorDiagnostic('invalid_metadata', 'metadata must be a flat string mapping.', 'metadata'));
    return undefined;
  }

  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      diagnostics.push(
        errorDiagnostic(
          'invalid_metadata_value',
          'Every metadata value must be a string.',
          `metadata.${key}`,
        ),
      );
      continue;
    }
    metadata[key] = entry;
  }
  return metadata;
}

function validateName(name: string | undefined, directoryName: string, diagnostics: SkillDiagnostic[]): void {
  if (name === undefined) return;
  if (name.length < 1 || name.length > 64 || !SKILL_NAME_PATTERN.test(name)) {
    diagnostics.push(
      errorDiagnostic(
        'invalid_name',
        'name must be 1-64 lowercase ASCII letters, digits, or single hyphen separators.',
        'name',
      ),
    );
    return;
  }
  if (name !== directoryName) {
    diagnostics.push(
      errorDiagnostic('name_directory_mismatch', 'name must match the parent directory name.', 'name'),
    );
  }
}

function validateDescription(description: string | undefined, diagnostics: SkillDiagnostic[]): void {
  if (description === undefined) return;
  const unicodeLength = Array.from(description).length;
  if (
    description.trim().length === 0 ||
    unicodeLength > 1024 ||
    containsControlCharacters(description)
  ) {
    diagnostics.push(
      errorDiagnostic(
        'invalid_description',
        'description must be a non-empty single line of at most 1024 Unicode characters.',
        'description',
      ),
    );
  }
}

function containsControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  }
  return false;
}

function readExecution(
  metadata: Readonly<Record<string, string>> | undefined,
  diagnostics: SkillDiagnostic[],
): SkillExecutionMode | undefined {
  const value = metadata?.[EXECUTION_KEY];
  if (value === undefined) {
    diagnostics.push(
      errorDiagnostic('missing_execution', 'AgentCode execution metadata is required.', `metadata.${EXECUTION_KEY}`),
    );
    return undefined;
  }
  if (value !== 'shared' && value !== 'isolated') {
    diagnostics.push(
      errorDiagnostic('invalid_execution', 'AgentCode execution must be shared or isolated.', `metadata.${EXECUTION_KEY}`),
    );
    return undefined;
  }
  return value;
}

function readVisibleTools(
  metadata: Readonly<Record<string, string>> | undefined,
  diagnostics: SkillDiagnostic[],
): readonly string[] | undefined {
  const value = metadata?.[VISIBLE_TOOLS_KEY];
  if (value === undefined) {
    diagnostics.push(
      errorDiagnostic(
        'missing_visible_tools',
        'AgentCode visible-tools metadata is required.',
        `metadata.${VISIBLE_TOOLS_KEY}`,
      ),
    );
    return undefined;
  }

  const tools = splitWhitespace(value);
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool)) {
      diagnostics.push(
        errorDiagnostic(
          'duplicate_visible_tool',
          'AgentCode visible-tools must not contain duplicates.',
          `metadata.${VISIBLE_TOOLS_KEY}`,
        ),
      );
      return undefined;
    }
    seen.add(tool);
  }
  return tools;
}

function readHistory(
  metadata: Readonly<Record<string, string>> | undefined,
  execution: SkillExecutionMode | undefined,
  diagnostics: SkillDiagnostic[],
): SkillHistoryMode | undefined {
  const value = metadata?.[HISTORY_KEY];
  if (execution === 'shared' && value !== undefined) {
    diagnostics.push(
      errorDiagnostic('history_not_allowed', 'Shared skills cannot declare history.', `metadata.${HISTORY_KEY}`),
    );
    return undefined;
  }
  if (value === undefined) return 'none';
  if (value !== 'none' && value !== 'summary' && value !== 'recent') {
    diagnostics.push(
      errorDiagnostic('invalid_history', 'history must be none, summary, or recent.', `metadata.${HISTORY_KEY}`),
    );
    return undefined;
  }
  return value;
}

function readHistoryTurns(
  metadata: Readonly<Record<string, string>> | undefined,
  execution: SkillExecutionMode | undefined,
  history: SkillHistoryMode | undefined,
  diagnostics: SkillDiagnostic[],
): number | undefined {
  const value = metadata?.[HISTORY_TURNS_KEY];
  if (execution !== 'isolated' || history !== 'recent') {
    if (value !== undefined) {
      diagnostics.push(
        errorDiagnostic(
          'history_turns_not_allowed',
          'history-turns is only valid for isolated recent history.',
          `metadata.${HISTORY_TURNS_KEY}`,
        ),
      );
    }
    return undefined;
  }

  if (value === undefined) {
    diagnostics.push(
      errorDiagnostic(
        'missing_history_turns',
        'history-turns is required when history is recent.',
        `metadata.${HISTORY_TURNS_KEY}`,
      ),
    );
    return undefined;
  }
  if (!/^(?:[1-9]|1[0-9]|20)$/u.test(value)) {
    diagnostics.push(
      errorDiagnostic(
        'invalid_history_turns',
        'history-turns must be a string integer from 1 to 20.',
        `metadata.${HISTORY_TURNS_KEY}`,
      ),
    );
    return undefined;
  }
  return Number.parseInt(value, 10);
}

function readModel(
  metadata: Readonly<Record<string, string>> | undefined,
  execution: SkillExecutionMode | undefined,
  diagnostics: SkillDiagnostic[],
): string | undefined {
  const value = metadata?.[MODEL_KEY];
  if (value === undefined) return undefined;
  if (execution !== 'isolated') {
    diagnostics.push(
      errorDiagnostic('model_not_allowed', 'Shared skills cannot declare a model.', `metadata.${MODEL_KEY}`),
    );
    return undefined;
  }
  if (!MODEL_PATTERN.test(value)) {
    diagnostics.push(
      errorDiagnostic('invalid_model', 'model has an invalid identifier.', `metadata.${MODEL_KEY}`),
    );
    return undefined;
  }
  return value;
}

function readOptionalToolList(
  value: unknown,
  diagnostics: SkillDiagnostic[],
): readonly string[] | undefined {
  if (value === undefined) return [];
  if (typeof value !== 'string') {
    diagnostics.push(
      errorDiagnostic('invalid_allowed_tools', 'allowed-tools must be a whitespace-delimited string.', 'allowed-tools'),
    );
    return undefined;
  }
  return splitWhitespace(value);
}

function scanPlaceholders(body: string): {
  readonly placeholders: readonly SkillPlaceholder[];
  readonly diagnostics: readonly SkillDiagnostic[];
} {
  const placeholders: SkillPlaceholder[] = [];
  const diagnostics: SkillDiagnostic[] = [];

  for (let offset = 0; offset < body.length; offset++) {
    if (body[offset] !== '$') continue;
    const next = body[offset + 1];
    if (next === '$') {
      placeholders.push({ kind: 'literal-dollar', token: '$$', offset });
      offset++;
      continue;
    }
    if (next !== undefined && /[0-9]/u.test(next)) {
      let end = offset + 2;
      while (end < body.length && /[0-9]/u.test(body[end]!)) end++;
      const token = body.slice(offset, end);
      if (token.length === 2) {
        placeholders.push({ kind: 'positional', token, index: Number.parseInt(next, 10), offset });
      } else {
        pushUnknownPlaceholder(token, offset, placeholders, diagnostics);
      }
      offset = end - 1;
      continue;
    }
    if (next !== undefined && /[A-Za-z_]/u.test(next)) {
      let end = offset + 2;
      while (end < body.length && /[A-Za-z0-9_]/u.test(body[end]!)) end++;
      const token = body.slice(offset, end);
      if (token === '$ARGUMENTS') {
        placeholders.push({ kind: 'arguments', token: '$ARGUMENTS', offset });
      } else {
        pushUnknownPlaceholder(token, offset, placeholders, diagnostics);
      }
      offset = end - 1;
    }
  }

  return { placeholders, diagnostics };
}

function pushUnknownPlaceholder(
  token: string,
  offset: number,
  placeholders: SkillPlaceholder[],
  diagnostics: SkillDiagnostic[],
): void {
  placeholders.push({ kind: 'unknown', token, offset });
  diagnostics.push({
    code: 'unknown_placeholder',
    severity: 'warning',
    message: 'Skill body contains an unknown placeholder that will remain unchanged.',
    recoverable: true,
    field: 'body',
  });
}

function splitWhitespace(value: string): readonly string[] {
  const trimmed = value.trim();
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/u);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hasErrors(diagnostics: readonly SkillDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}

function failure(
  code: string,
  message: string,
  field?: string,
): { readonly ok: false; readonly diagnostics: readonly SkillDiagnostic[] } {
  return deepFreeze({ ok: false, diagnostics: [errorDiagnostic(code, message, field)] });
}

function errorDiagnostic(code: string, message: string, field?: string): SkillDiagnostic {
  return {
    code,
    severity: 'error',
    message,
    recoverable: true,
    ...(field !== undefined ? { field } : {}),
  };
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
