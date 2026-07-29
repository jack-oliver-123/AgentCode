import { lookupContextWindowStrict } from '../../context/contextWindow.js';
import type { ChatModelProvider } from '../../providers/types.js';

export interface ResolveSkillModelInput {
  readonly provider: ChatModelProvider;
  readonly mainModel: string;
  readonly mainContextWindowTokens: number;
  readonly skillModel?: string;
}

export type SkillModelResolution =
  | {
      readonly ok: true;
      readonly provider: ChatModelProvider;
      readonly modelId: string;
      readonly contextWindowTokens: number;
    }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: 'invalid_skill_model' | 'unsupported_skill_model';
        readonly message: string;
      };
    };

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export class SkillModelResolver {
  resolve(input: ResolveSkillModelInput): SkillModelResolution {
    if (input.skillModel === undefined) {
      if (!Number.isSafeInteger(input.mainContextWindowTokens) || input.mainContextWindowTokens <= 0) {
        throw new RangeError('mainContextWindowTokens must be a positive safe integer.');
      }
      return {
        ok: true,
        provider: input.provider,
        modelId: input.mainModel,
        contextWindowTokens: input.mainContextWindowTokens,
      };
    }
    if (!MODEL_ID_PATTERN.test(input.skillModel)) {
      return {
        ok: false,
        error: { code: 'invalid_skill_model', message: 'Skill model ID must be 1..128 allowlisted ASCII characters.' },
      };
    }
    const contextWindowTokens = lookupContextWindowStrict(input.skillModel);
    if (contextWindowTokens === undefined) {
      return {
        ok: false,
        error: { code: 'unsupported_skill_model', message: 'Skill model has no known context-window mapping.' },
      };
    }
    return {
      ok: true,
      provider: input.provider,
      modelId: input.skillModel,
      contextWindowTokens,
    };
  }
}
