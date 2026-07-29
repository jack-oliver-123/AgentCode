import { defaultRegistry } from './registry.js';
import type {
  PromptTokenEstimator,
  SystemPromptBuildInput,
  SystemPromptBuildOutput,
  SystemPromptModule,
} from './types.js';

const SKILL_CATALOG_MODULE_ID = 'skill-catalog';
const ACTIVE_SKILLS_MODULE_ID = 'active-skills';

/**
 * 构建系统提示（system + reminder）。
 *
 * @param registry 完整的模块注册表。注意：传入时会**完全替代** defaultRegistry，
 *   而非合并。调用方应确保传入完整模块集合（如 loadDynamicModules 的返回值）。
 *   省略或传 undefined 时使用内置 defaultRegistry。
 */
export function buildSystemPrompt(
  input: SystemPromptBuildInput,
  registry?: SystemPromptModule[],
): SystemPromptBuildOutput {
  const modules = withDynamicSkillModules(registry ?? defaultRegistry, input);

  // system 构建
  const disabledSet = new Set((input.disabled ?? []).filter(Boolean));
  const enabledModules = modules
    .filter((m) => !disabledSet.has(m.id) && m.content.length > 0)
    .sort((a, b) => a.order - b.order);
  const system = enabledModules.map((m) => m.content).join('\n\n');

  // reminder 构建
  const parts: string[] = [];

  // 1. 环境上下文
  if (input.env) {
    let envLine = `OS: ${input.env.os} | Shell: ${input.env.shell} | CWD: ${input.env.cwd} | Date: ${input.env.date}`;
    if (input.env.gitBranch !== undefined) {
      const dirtyFlag =
        input.env.gitDirty === true ? ' [dirty]' : input.env.gitDirty === undefined ? ' [status unknown]' : '';
      envLine += ` | Git: ${input.env.gitBranch}${dirtyFlag}`;
    }
    parts.push(envLine);
  }

  // 2. 模式指令（default 模式跳过）
  if (input.mode !== 'default') {
    const interval = Math.max(1, Math.floor(input.reminderInterval ?? 4));
    const isFullReminder = input.turnIndex === 0 || input.turnIndex % interval === 0;
    if (isFullReminder) {
      // 完整版（模式标识 + 核心约束）
      parts.push(`当前模式: ${input.mode} | 仅输出结构化计划，不直接修改文件`);
    } else {
      // 精简版（仅模式标识）
      parts.push(`mode: ${input.mode}`);
    }
  }

  // 3. plan 上下文
  if (input.plan && input.plan.length > 0) {
    const planLines = input.plan.map((step, i) => `Step ${i + 1}: ${step.title} - ${step.description}`);
    parts.push(`<active-plan>\n${planLines.join('\n')}\n</active-plan>`);
  }

  const reminder = parts.join('\n');

  return {
    system,
    reminder,
    estimatedSystemTokens: estimatePromptTokens(system, input.tokenEstimator),
  };
}

export function estimatePromptTokens(
  content: string,
  estimator: PromptTokenEstimator = defaultPromptTokenEstimator,
): number {
  const estimated = estimator(content);
  if (!Number.isSafeInteger(estimated) || estimated < 0) {
    throw new RangeError('Prompt token estimator must return a non-negative safe integer.');
  }
  return estimated;
}

function defaultPromptTokenEstimator(content: string): number {
  return Math.ceil(content.length / 4);
}

function withDynamicSkillModules(
  modules: readonly SystemPromptModule[],
  input: SystemPromptBuildInput,
): SystemPromptModule[] {
  const withoutReservedModules = modules.filter(
    ({ id }) => id !== SKILL_CATALOG_MODULE_ID && id !== ACTIVE_SKILLS_MODULE_ID,
  );
  return [
    ...withoutReservedModules,
    {
      id: SKILL_CATALOG_MODULE_ID,
      order: 220,
      content: input.skills?.catalog ?? '',
    },
    {
      id: ACTIVE_SKILLS_MODULE_ID,
      order: 230,
      content: input.skills?.active ?? '',
    },
  ];
}
