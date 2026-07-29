import { describe, expect, it, vi } from 'vitest';

import { SkillHistoryBuilder } from '../../../src/app/skills/SkillHistoryBuilder.js';
import type { ChatMessage, ChatModelProvider, ProviderEvent, ProviderRequest } from '../../../src/providers/types.js';

describe('SkillHistoryBuilder', () => {
  it('none 返回空 history，且不修改父 messages', async () => {
    const parent = turns(3);
    const before = structuredClone(parent);
    const provider = streamProvider([]);

    const result = await new SkillHistoryBuilder(provider).build({
      policy: { mode: 'none' },
      parentMessages: parent,
      invocation: { role: 'user', content: 'current task' },
      modelId: 'gpt-4o-mini',
      contextWindowTokens: 128_000,
    });

    expect(result).toEqual({ ok: true, mode: 'none', messages: [] });
    expect(parent).toEqual(before);
    expect(provider.requests).toEqual([]);
  });

  it('recent 只选择最后 N 个完整 turn，保留 Steer 和 tool pair，丢弃 incomplete tail', async () => {
    const parent: ChatMessage[] = [
      ...turns(1),
      { role: 'user', content: 'tool turn' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't-1', name: 'read_file', argumentsText: '{}' }] },
      { role: 'user', content: 'steer', provenance: 'steer' },
      { role: 'tool', toolCallId: 't-1', toolName: 'read_file', content: 'result', isError: false },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'incomplete' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'dangling', name: 'read_file', argumentsText: '{}' }] },
    ];

    const result = await new SkillHistoryBuilder(streamProvider([])).build({
      policy: { mode: 'recent', turns: 1 },
      parentMessages: parent,
      invocation: { role: 'user', content: 'current' },
      modelId: 'gpt-4o-mini',
      contextWindowTokens: 128_000,
    });

    expect(result).toMatchObject({ ok: true, mode: 'recent' });
    if (result.ok) {
      expect(result.messages.map(({ content }) => content)).toEqual(['tool turn', '', 'steer', 'result', 'done']);
      expect(result.messages.some((message) => message.content === 'incomplete')).toBe(false);
    }
  });

  it('recent 支持 20 turns，并按完整 turn 从旧到新裁剪 history budget', async () => {
    const result = await new SkillHistoryBuilder(streamProvider([]), { estimateTokens: (text) => text.length }).build({
      policy: { mode: 'recent', turns: 20 },
      parentMessages: turns(20, 20),
      invocation: { role: 'user', content: 'i'.repeat(10) },
      modelId: 'gpt-4',
      contextWindowTokens: 800,
    });

    expect(result).toMatchObject({ ok: true, mode: 'recent' });
    if (result.ok) {
      expect(result.messages.length).toBeGreaterThan(0);
      expect(result.messages.length).toBeLessThan(40);
      expect(result.messages[0]?.role).toBe('user');
      expect(result.messages.at(-1)?.content).toContain('assistant');
    }
  });

  it('recent 将 assistant tool call 的 ID、名称和参数计入历史预算', async () => {
    const parent: ChatMessage[] = [
      { role: 'user', content: 'tool turn' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'large-call', name: 'read_file', argumentsText: 'x'.repeat(300) }],
      },
      { role: 'tool', toolCallId: 'large-call', toolName: 'read_file', content: 'result', isError: false },
      { role: 'assistant', content: 'done' },
    ];

    const result = await new SkillHistoryBuilder(streamProvider([]), {
      estimateTokens: (text) => text.length,
    }).build({
      policy: { mode: 'recent', turns: 1 },
      parentMessages: parent,
      invocation: { role: 'user', content: 'i' },
      modelId: 'gpt-4',
      contextWindowTokens: 400,
    });

    expect(result).toEqual({ ok: true, mode: 'recent', messages: [] });
  });

  it('summary 在结构化 tool call 超出摘要输入预算时不会调用 Provider', async () => {
    const provider = streamProvider([
      { type: 'content.delta', delta: 'must not summarize' },
      { type: 'response.complete' },
    ]);
    const parent: ChatMessage[] = [
      { role: 'user', content: 'tool turn' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'large-call', name: 'write_file', argumentsText: 'x'.repeat(300) }],
      },
      { role: 'tool', toolCallId: 'large-call', toolName: 'write_file', content: 'done', isError: false },
      { role: 'assistant', content: 'done' },
    ];

    const result = await new SkillHistoryBuilder(provider, {
      estimateTokens: (text) => text.length,
    }).build({
      policy: { mode: 'summary' },
      parentMessages: parent,
      invocation: { role: 'user', content: 'i' },
      modelId: 'gpt-4',
      contextWindowTokens: 400,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'skill_history_budget_exceeded' } });
    expect(provider.requests).toEqual([]);
  });

  it('当前 invocation 本身超出 history budget 时在 Provider 前拒绝', async () => {
    const provider = streamProvider([]);
    const result = await new SkillHistoryBuilder(provider, { estimateTokens: (text) => text.length }).build({
      policy: { mode: 'summary' },
      parentMessages: turns(3),
      invocation: { role: 'user', content: 'x'.repeat(30) },
      modelId: 'gpt-4',
      contextWindowTokens: 100,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'skill_history_budget_exceeded' } });
    expect(provider.requests).toEqual([]);
  });

  it('summary 使用 no-tools request、同 model/signal，返回单条 tagged context 且不修改父历史', async () => {
    const parent = turns(3);
    const before = structuredClone(parent);
    const controller = new AbortController();
    const provider = streamProvider([
      { type: 'content.delta', delta: 'summary text' },
      { type: 'response.complete' },
    ]);

    const result = await new SkillHistoryBuilder(provider).build({
      policy: { mode: 'summary' },
      parentMessages: parent,
      invocation: { role: 'user', content: 'current' },
      modelId: 'gpt-4o-mini',
      contextWindowTokens: 128_000,
      signal: controller.signal,
    });

    expect(result).toEqual({
      ok: true,
      mode: 'summary',
      messages: [{ role: 'user', content: '<skill-history-summary>\nsummary text\n</skill-history-summary>' }],
    });
    expect(provider.requests[0]).toMatchObject({
      model: 'gpt-4o-mini',
      tools: [],
      toolChoice: 'none',
      thinking: { enabled: false },
      signal: controller.signal,
    });
    expect(parent).toEqual(before);
  });

  it.each([
    [[{ type: 'response.error', error: { code: 'provider_error', message: 'failed', retryable: false } }], 'skill_history_summary_failed'],
    [[], 'skill_history_summary_failed'],
  ] as const)('summary error/无 complete 返回 typed failure', async (events, code) => {
    const result = await new SkillHistoryBuilder(streamProvider(events)).build({
      policy: { mode: 'summary' },
      parentMessages: turns(2),
      invocation: { role: 'user', content: 'current' },
      modelId: 'gpt-4o-mini',
      contextWindowTokens: 128_000,
    });
    expect(result).toMatchObject({ ok: false, error: { code } });
  });

  it('summary 遵守 Stop signal，不把取消包装成普通摘要失败', async () => {
    const controller = new AbortController();
    const provider = {
      protocol: 'openai' as const,
      supportsExtendedThinking: false,
      requests: [] as ProviderRequest[],
      stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
        this.requests.push(request);
        return (async function* () {
          controller.abort();
          request.signal?.throwIfAborted();
          yield { type: 'response.complete' } as ProviderEvent;
        })();
      },
    };

    const result = await new SkillHistoryBuilder(provider).build({
      policy: { mode: 'summary' },
      parentMessages: turns(2),
      invocation: { role: 'user', content: 'current' },
      modelId: 'gpt-4o-mini',
      contextWindowTokens: 128_000,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'stopped' } });
  });
});

function turns(count: number, width = 1): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => [
    { role: 'user' as const, content: `user-${index}-${'u'.repeat(width)}` },
    { role: 'assistant' as const, content: `assistant-${index}-${'a'.repeat(width)}` },
  ]).flat();
}

function streamProvider(events: readonly ProviderEvent[]): ChatModelProvider & { requests: ProviderRequest[] } {
  return {
    protocol: 'openai',
    supportsExtendedThinking: false,
    requests: [],
    stream(request) {
      this.requests.push(request);
      return (async function* () {
        for (const event of events) yield event;
      })();
    },
  };
}
