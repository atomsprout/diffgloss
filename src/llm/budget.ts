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
 * OpenAI / Gemini / DeepSeek rows: official pricing pages read 2026-12-02. Unknown ids in a
 * known family fall back to a deliberately high price so the budget cap errs on the safe side.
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
  // OpenAI (developers.openai.com/api/docs/pricing, Standard tier, <=272K context, 2026-12).
  // Pro models list no cached-input price, so cached input is billed at full input rate.
  [/gpt-5\.[45]-pro/i, { input: 30.0, output: 180.0, cachedInput: 30.0 }],
  [/gpt-5\.2-pro/i, { input: 21.0, output: 168.0, cachedInput: 21.0 }],
  [/gpt-5-pro/i, { input: 15.0, output: 120.0, cachedInput: 15.0 }],
  [/o3-pro/i, { input: 20.0, output: 80.0, cachedInput: 20.0 }],
  [/gpt-6\.2-astra/i, { input: 8.0, output: 40.0, cachedInput: 0.4 }],
  [/gpt-6\.1-terra/i, { input: 1.0, output: 5.0, cachedInput: 0.05 }],
  [/gpt-6(\.\d+)?-luna/i, { input: 0.1, output: 0.5, cachedInput: 0.01 }],
  [/gpt-6(\.\d+)?-sol/i, { input: 2.0, output: 10.0, cachedInput: 0.2 }],
  [/gpt-6/i, { input: 10.0, output: 50.0, cachedInput: 1.0 }], // gpt-6-astra; unknown gpt-6.x
  [/gpt-5\.6-sol/i, { input: 5.0, output: 30.0, cachedInput: 0.5 }],
  [/gpt-5\.6-terra/i, { input: 2.0, output: 12.0, cachedInput: 0.2 }],
  [/gpt-5\.6-luna/i, { input: 0.2, output: 1.2, cachedInput: 0.02 }],
  [/gpt-5\.5/i, { input: 5.0, output: 30.0, cachedInput: 0.5 }],
  [/gpt-5\.4-mini/i, { input: 0.75, output: 4.5, cachedInput: 0.075 }],
  [/gpt-5\.4-nano/i, { input: 0.2, output: 1.25, cachedInput: 0.02 }],
  [/gpt-5\.4/i, { input: 2.5, output: 15.0, cachedInput: 0.25 }],
  [/gpt-5\.2/i, { input: 1.75, output: 14.0, cachedInput: 0.175 }],
  [/gpt-5-nano/i, { input: 0.05, output: 0.4, cachedInput: 0.005 }],
  [/gpt-5-mini/i, { input: 0.25, output: 2.0, cachedInput: 0.025 }],
  [/gpt-5(\.1)?(?![.\d])/i, { input: 1.25, output: 10.0, cachedInput: 0.125 }],
  [/gpt-5/i, { input: 5.0, output: 30.0, cachedInput: 0.5 }], // unknown gpt-5.x
  [/gpt-4\.1-mini/i, { input: 0.4, output: 1.6, cachedInput: 0.1 }],
  [/gpt-4\.1/i, { input: 2.0, output: 8.0, cachedInput: 0.5 }],
  [/gpt-4o-mini/i, { input: 0.15, output: 0.6, cachedInput: 0.075 }],
  [/gpt-4o/i, { input: 2.5, output: 10.0, cachedInput: 1.25 }],
  // o4-mini is no longer listed; priced as o3 (an upper bound)
  [/(^|[^a-z0-9])o(3|4-mini)(?![\w.])/i, { input: 2.0, output: 8.0, cachedInput: 0.5 }],
  // Google Gemini (aistudio.google.com/docs/pricing, Paid Standard tier, <=200K prompts).
  [/gemini-4-(carbon|argon)/i, { input: 4.0, output: 20.0, cachedInput: 0.2 }],
  [/gemini-4-neon/i, { input: 3.0, output: 15.0, cachedInput: 0.15 }],
  [/gemini-4-hydrogen/i, { input: 1.5, output: 7.5, cachedInput: 0.075 }],
  [/gemini-4/i, { input: 4.0, output: 20.0, cachedInput: 0.2 }],
  // 3.6/3.8 Flash: $0.75/$3.75 through 2026-12-31; the 2027 rate is used (conservative)
  [/gemini-3\.[68]-flash/i, { input: 1.5, output: 7.5, cachedInput: 0.15 }],
  [/gemini-3\.1-flash-lite/i, { input: 0.25, output: 1.5, cachedInput: 0.025 }],
  [/gemini-2\.5-flash-lite/i, { input: 0.1, output: 0.4, cachedInput: 0.01 }],
  [/gemini.*flash/i, { input: 0.5, output: 3.0, cachedInput: 0.05 }],
  [/gemini.*pro/i, { input: 2.0, output: 12.0, cachedInput: 0.2 }],
  // DeepSeek (api-docs.deepseek.com/quick_start/pricing): peak-hour rates (conservative).
  [/deepseek.*flash/i, { input: 0.3, output: 1.2, cachedInput: 0.006 }],
  // deepseek-v4-pro; legacy ids (deepseek-chat / deepseek-reasoner) are not listed any more
  [/deepseek/i, { input: 1.32, output: 3.96, cachedInput: 0.044 }],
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
