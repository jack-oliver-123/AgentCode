import { splitCompleteTurns, type CompleteTurn } from '../../context/compaction.js';
import { estimatePromptTokens } from '../../system-prompt/builder.js';
import type { PromptTokenEstimator } from '../../system-prompt/types.js';
import type { ChatMessage, ChatModelProvider, ProviderTextMessage } from '../../providers/types.js';
import { getHistoryTokenBudget, getSummaryInputTokenBudget } from './limits.js';

export type SkillHistoryPolicy =
  | { readonly mode: 'none' }
  | { readonly mode: 'summary' }
  | { readonly mode: 'recent'; readonly turns: number };

export interface BuildSkillHistoryInput {
  readonly policy: SkillHistoryPolicy;
  readonly parentMessages: readonly ChatMessage[];
  readonly invocation: ProviderTextMessage;
  readonly modelId: string;
  readonly contextWindowTokens: number;
  readonly signal?: AbortSignal;
}

export type SkillHistoryBuildResult =
  | {
      readonly ok: true;
      readonly mode: SkillHistoryPolicy['mode'];
      readonly messages: readonly ChatMessage[];
    }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: 'skill_history_budget_exceeded' | 'skill_history_summary_failed' | 'stopped';
        readonly message: string;
      };
    };

export interface SkillHistoryBuilderOptions {
  readonly estimateTokens?: PromptTokenEstimator;
}

const SUMMARY_SYSTEM = 'Summarize the supplied parent conversation for a child Skill run. Preserve facts, constraints, and unfinished work. Do not call tools.';

export class SkillHistoryBuilder {
  readonly #provider: ChatModelProvider;
  readonly #estimateTokens: PromptTokenEstimator | undefined;

  constructor(provider: ChatModelProvider, options: SkillHistoryBuilderOptions = {}) {
    this.#provider = provider;
    this.#estimateTokens = options.estimateTokens;
  }

  async build(input: BuildSkillHistoryInput): Promise<SkillHistoryBuildResult> {
    if (input.policy.mode === 'recent' && (!Number.isSafeInteger(input.policy.turns) || input.policy.turns < 1 || input.policy.turns > 20)) {
      throw new RangeError('recent history turns must be an integer from 1 to 20.');
    }
    const historyBudget = getHistoryTokenBudget(input.contextWindowTokens);
    const invocationTokens = this.#estimate(input.invocation.content);
    if (invocationTokens > historyBudget) return budgetFailure();
    if (input.signal?.aborted) return stoppedFailure();
    if (input.policy.mode === 'none') return success('none', []);

    const turns = collectCompleteTurns(input.parentMessages);
    if (input.policy.mode === 'recent') {
      const selected = fitNewestTurns(
        turns.slice(-input.policy.turns),
        historyBudget - invocationTokens,
        (turn) => this.#estimateMessages(turn.messages),
      );
      return success('recent', selected.flatMap((turn) => cloneMessages(turn.messages)));
    }

    if (turns.length === 0) return success('summary', []);
    const summaryInputBudget = getSummaryInputTokenBudget(input.contextWindowTokens);
    const selected = fitNewestTurns(turns, summaryInputBudget, (turn) => this.#estimateMessages(turn.messages));
    if (selected.length === 0) return budgetFailure();
    const request = {
      model: input.modelId,
      system: SUMMARY_SYSTEM,
      messages: cloneMessages(selected.flatMap((turn) => turn.messages)),
      tools: [],
      toolChoice: 'none' as const,
      thinking: { enabled: false },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    };
    let text = '';
    let completed = false;
    try {
      for await (const event of this.#provider.stream(request)) {
        if (event.type === 'content.delta') text += event.delta;
        if (event.type === 'response.error') return summaryFailure(event.error.message);
        if (event.type === 'response.complete') {
          completed = true;
          break;
        }
      }
    } catch (error) {
      if (input.signal?.aborted) return stoppedFailure();
      return summaryFailure(error instanceof Error ? error.message : 'Skill history summary failed.');
    }
    if (input.signal?.aborted) return stoppedFailure();
    if (!completed || text.length === 0) return summaryFailure('Skill history summary did not complete.');
    const content = `<skill-history-summary>\n${text}\n</skill-history-summary>`;
    if (this.#estimate(content) + invocationTokens > historyBudget) return budgetFailure();
    return success('summary', [{ role: 'user', content }]);
  }

  #estimate(content: string): number {
    return estimatePromptTokens(content, this.#estimateTokens);
  }

  #estimateMessages(messages: readonly ChatMessage[]): number {
    return messages.reduce((total, message) => total + this.#estimate(JSON.stringify(message)), 0);
  }
}

function collectCompleteTurns(messages: readonly ChatMessage[]): CompleteTurn[] {
  const starts: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === 'user' && message.provenance !== 'steer') starts.push(index);
  }
  const complete: CompleteTurn[] = [];
  for (let index = 0; index < starts.length; index++) {
    const start = starts[index]!;
    const end = starts[index + 1] ?? messages.length;
    const candidate = messages.slice(start, end);
    try {
      const [turn] = splitCompleteTurns(candidate, 0);
      if (turn !== undefined) complete.push({ ...turn, start, endExclusive: end });
    } catch {
      // Semantic tail damage is skipped without mutating the parent history.
    }
  }
  return complete;
}

function fitNewestTurns(
  turns: readonly CompleteTurn[],
  budget: number,
  estimate: (turn: CompleteTurn) => number,
): CompleteTurn[] {
  let used = 0;
  let start = turns.length;
  for (let index = turns.length - 1; index >= 0; index--) {
    const tokens = estimate(turns[index]!);
    if (used + tokens > budget) break;
    used += tokens;
    start = index;
  }
  return turns.slice(start);
}

function cloneMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => structuredClone(message));
}

function success(mode: SkillHistoryPolicy['mode'], messages: readonly ChatMessage[]): SkillHistoryBuildResult {
  return { ok: true, mode, messages: Object.freeze(cloneMessages(messages)) };
}

function budgetFailure(): SkillHistoryBuildResult {
  return {
    ok: false,
    error: { code: 'skill_history_budget_exceeded', message: 'Skill history and invocation exceed the history budget.' },
  };
}

function summaryFailure(message: string): SkillHistoryBuildResult {
  return { ok: false, error: { code: 'skill_history_summary_failed', message } };
}

function stoppedFailure(): SkillHistoryBuildResult {
  return { ok: false, error: { code: 'stopped', message: 'Skill history preparation was stopped.' } };
}
