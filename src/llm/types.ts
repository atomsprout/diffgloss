import type { ProviderDialect } from "../schema/types.ts";

export interface LLMMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LLMRequest {
  system: string;
  /**
   * Large, stable context shared across many calls in one run (repo rules, declared intent).
   * Sent after `system` as a cacheable prefix (Anthropic cache_control breakpoint; automatic
   * prefix caching on OpenAI-compatible APIs), so it is billed at cached rates after call one.
   */
  systemContext?: string;
  messages: LLMMessage[];
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface LLMResponse {
  text: string;
  usage: LLMUsage;
  model: string;
  provider: ProviderDialect;
}

export interface LLMClientConfig {
  provider: ProviderDialect;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
}

export interface LLMClient {
  readonly provider: ProviderDialect;
  readonly model: string;
  complete(req: LLMRequest): Promise<LLMResponse>;
}

export interface ModelPricePerMillion {
  input: number;
  output: number;
  cachedInput: number;
}

/** Joins system instructions and the shared cacheable context for single-string APIs. */
export function flattenSystem(req: Pick<LLMRequest, "system" | "systemContext">): string {
  return req.systemContext ? `${req.system}\n\n${req.systemContext}` : req.system;
}
