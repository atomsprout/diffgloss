import type { CostSummary } from "../schema/types.ts";
import type { LLMResponse, LLMUsage, ModelPricePerMillion } from "./types.ts";

const DEFAULT_PRICE: ModelPricePerMillion = {
  input: 3.0,
  output: 15.0,
  cachedInput: 0.3,
};

/**
 * USD per 1M token pricing used for pre-run dry-run estimates and runtime hard budget
 * enforcement. First match wins, so specific model ids precede family fallbacks.
 *
 * Anthropic rows: first-party API list prices (as of 2026-11). Where a cache-read price is
 * not published per model, it is taken as 0.1x input. Bedrock/Vertex pricing may differ.
 * Non-Anthropic rows are approximate and not re-verified; adjust if you rely on them.
 */
const MODEL_PRICING: Array<[RegExp, ModelPricePerMillion]> = [
  // Claude Fable / Mythos
  [/claude-(fable|mythos)-5-2/i, { input: 8.0, output: 40.0, cachedInput: 0.2 }],
  [/claude-(fable|mythos)/i, { input: 10.0, output: 50.0, cachedInput: 1.0 }],
  // Claude Opus
  [/claude-opus-5-5/i, { input: 4.0, output: 20.0, cachedInput: 0.2 }],
  [/claude-opus-(5|4-[5-9])(?![0-9])/i, { input: 5.0, output: 25.0, cachedInput: 0.5 }],
  // Opus 4.0 / 4.1 / 3 (e.g. claude-opus-4-20250514, claude-opus-4-1, claude-3-opus-20240229)
  [/claude-opus-4-(0|1|20\d{6})(?![0-9])|claude-3-opus/i, { input: 15.0, output: 75.0, cachedInput: 1.5 }],
  [/claude.*opus/i, { input: 5.0, output: 25.0, cachedInput: 0.5 }],
  // Claude Sonnet
  [/claude-sonnet-5-5/i, { input: 2.0, output: 10.0, cachedInput: 0.1 }],
  [/claude-sonnet-5(?![0-9-])|claude-sonnet-5-[0-4](?![0-9])/i, { input: 2.0, output: 10.0, cachedInput: 0.2 }],
  [/claude.*sonnet/i, { input: 3.0, output: 15.0, cachedInput: 0.3 }],
  // Claude Haiku (Haiku 5.5: prompts <=100K tokens; larger prompts cost 5x)
  [/claude-haiku-5-5/i, { input: 0.1, output: 0.5, cachedInput: 0.01 }],
  [/claude-haiku-4-5/i, { input: 1.0, output: 5.0, cachedInput: 0.1 }],
  [/claude-3-5-haiku|claude-haiku-3-5/i, { input: 0.8, output: 4.0, cachedInput: 0.08 }],
  [/claude.*haiku/i, { input: 1.0, output: 5.0, cachedInput: 0.1 }],
  // Other providers (approximate)
  [/gpt-5.*mini|o4-mini|gpt-4o-mini/i, { input: 0.25, output: 2.0, cachedInput: 0.05 }],
  [/gpt-5|gpt-4\.1|gpt-4o|o3/i, { input: 2.5, output: 10.0, cachedInput: 0.625 }],
  [/gemini.*flash/i, { input: 0.15, output: 0.6, cachedInput: 0.04 }],
  [/gemini.*pro/i, { input: 1.25, output: 10.0, cachedInput: 0.31 }],
  [/deepseek/i, { input: 0.27, output: 1.1, cachedInput: 0.07 }],
  [/mock/i, { input: 0.0, output: 0.0, cachedInput: 0.0 }],
];

export function getModelPricing(model: string): ModelPricePerMillion {
  for (const [pattern, price] of MODEL_PRICING) {
    if (pattern.test(model)) return price;
  }
  return DEFAULT_PRICE;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.8);
}

export function calculateUsageUsd(model: string, usage: LLMUsage): number {
  const price = getModelPricing(model);
  const nonCached = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const cost =
    (nonCached / 1_000_000) * price.input +
    (usage.cachedInputTokens / 1_000_000) * price.cachedInput +
    (usage.outputTokens / 1_000_000) * price.output;
  return Number(cost.toFixed(6));
}

export class BudgetExceededError extends Error {
  readonly spentUsd: number;
  readonly budgetUsd: number;
  readonly estimatedNextUsd: number;

  constructor(
    spentUsd: number,
    budgetUsd: number,
    estimatedNextUsd: number,
  ) {
    super(
      `Diffgloss budget cap reached: spent $${spentUsd.toFixed(4)} + next call ~$${estimatedNextUsd.toFixed(4)} exceeds limit $${budgetUsd.toFixed(2)}.`,
    );
    this.name = "BudgetExceededError";
    this.spentUsd = spentUsd;
    this.budgetUsd = budgetUsd;
    this.estimatedNextUsd = estimatedNextUsd;
  }
}

export class BudgetTracker {
  private readonly provider: string;
  private readonly model: string;
  private readonly budgetUsd: number;
  private readonly judgeModel?: string;
  private inputTokens = 0;
  private outputTokens = 0;
  private cachedInputTokens = 0;
  private spentUsd = 0;
  private reservedUsd = 0;
  private exceeded = false;

  constructor(
    provider: string,
    model: string,
    budgetUsd: number,
    judgeModel?: string,
  ) {
    this.provider = provider;
    this.model = model;
    this.budgetUsd = budgetUsd;
    this.judgeModel = judgeModel;
  }

  /**
   * Throws BudgetExceededError if the next call (plus any in-flight reservations) would exceed
   * the cap. Returns the estimated USD cost of the call.
   */
  checkBeforeCall(model: string, promptText: string, expectedOutputTokens = 1500): number {
    const estInput = estimateTokens(promptText);
    const estCost = calculateUsageUsd(model, {
      inputTokens: estInput,
      outputTokens: expectedOutputTokens,
      cachedInputTokens: 0,
    });
    const committed = this.spentUsd + this.reservedUsd;
    if (this.budgetUsd > 0 && committed + estCost > this.budgetUsd) {
      this.exceeded = true;
      throw new BudgetExceededError(committed, this.budgetUsd, estCost);
    }
    return estCost;
  }

  /**
   * Concurrency-safe call wrapper: reserves the estimated cost before the call so parallel
   * calls cannot jointly overshoot the cap, then settles the reservation against real usage.
   */
  async guardedCall(
    model: string,
    promptText: string,
    expectedOutputTokens: number,
    call: () => Promise<LLMResponse>,
  ): Promise<LLMResponse> {
    const reserved = this.checkBeforeCall(model, promptText, expectedOutputTokens);
    this.reservedUsd += reserved;
    try {
      const res = await call();
      this.reservedUsd = Math.max(0, this.reservedUsd - reserved);
      this.record(model, res.usage);
      return res;
    } catch (err) {
      this.reservedUsd = Math.max(0, this.reservedUsd - reserved);
      throw err;
    }
  }

  record(model: string, usage: LLMUsage): number {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    this.cachedInputTokens += usage.cachedInputTokens;
    const delta = calculateUsageUsd(model, usage);
    this.spentUsd = Number((this.spentUsd + delta).toFixed(6));
    if (this.budgetUsd > 0 && this.spentUsd >= this.budgetUsd) {
      this.exceeded = true;
    }
    return delta;
  }

  markExceeded(): void {
    this.exceeded = true;
  }

  getSummary(): CostSummary {
    return {
      provider: this.provider,
      model: this.model,
      judge_model: this.judgeModel,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      cached_input_tokens: this.cachedInputTokens,
      estimated_usd: this.spentUsd,
      budget_usd: this.budgetUsd,
      budget_exceeded: this.exceeded,
    };
  }
}
