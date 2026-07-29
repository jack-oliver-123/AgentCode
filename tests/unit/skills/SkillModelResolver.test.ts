import { describe, expect, it } from 'vitest';

import { SkillModelResolver } from '../../../src/app/skills/SkillModelResolver.js';
import type { ChatModelProvider } from '../../../src/providers/types.js';

const provider = { protocol: 'openai' } as ChatModelProvider;

describe('SkillModelResolver', () => {
  it('未指定 Skill model 时复用主 model、当前 context window 和同一 Provider 实例', () => {
    const resolver = new SkillModelResolver();

    expect(resolver.resolve({ provider, mainModel: 'custom-main', mainContextWindowTokens: 7777 })).toEqual({
      ok: true,
      provider,
      modelId: 'custom-main',
      contextWindowTokens: 7777,
    });
  });

  it.each([
    ['gpt-4o-mini', 128_000],
    ['gpt-4-turbo-preview', 128_000],
    ['gpt-4-0613', 8_000],
    ['claude-3-7-sonnet', 200_000],
  ])('对显式已知 model %s 使用最长前缀严格解析', (modelId, contextWindowTokens) => {
    const result = new SkillModelResolver().resolve({
      provider,
      mainModel: 'main',
      mainContextWindowTokens: 100,
      skillModel: modelId,
    });

    expect(result).toEqual({ ok: true, provider, modelId, contextWindowTokens });
  });

  it.each(['', 'unknown-model', 'bad model', '模型', 'x'.repeat(129), 'gpt-4\nsecret'])(
    '在 Provider 前拒绝非法或未知显式 model: %j',
    (skillModel) => {
      expect(
        new SkillModelResolver().resolve({
          provider,
          mainModel: 'main',
          mainContextWindowTokens: 100,
          skillModel,
        }),
      ).toMatchObject({ ok: false, error: { code: expect.stringMatching(/invalid_skill_model|unsupported_skill_model/) } });
    },
  );
});
