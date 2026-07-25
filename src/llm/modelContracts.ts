/**
 * ModelContracts — documents and encodes the different API request body
 * shapes required by different LLM model families.
 *
 * ## Why this exists
 *
 * Different LLM providers (and even different model families within the same
 * provider) have different request body contracts:
 *
 * ### OpenAI
 * - **GPT-4o / GPT-4o-mini** (chat models): use `max_tokens`, `temperature`
 * - **GPT-5.6 Sol/Terra/Luna** (reasoning models): use `max_completion_tokens`
 *   instead of `max_tokens`. The `temperature` parameter is also not supported
 *   — reasoning models use `reasoning_effort` (low/medium/high) instead.
 * - **o1 / o3-mini** (older reasoning models): same as GPT-5.6 — use
 *   `max_completion_tokens`, no `temperature`.
 *
 * ### Anthropic
 * - All Claude models: use `max_tokens` (required), `system` field for system
 *   prompt (not a system role message).
 *
 * ### OpenRouter
 * - Proxies to various providers. Generally accepts `max_tokens` but may
 *   forward to models that require `max_completion_tokens`. Best to use
 *   `max_tokens` and let OpenRouter handle the translation.
 *
 * ## How to use
 *
 * Call `getModelContract(provider, modelId)` to get the contract for a specific
 * model. The contract tells you:
 * - Which max tokens parameter name to use
 * - Whether temperature is supported
 * - What the max output token limit is
 * - Any additional parameters to include
 */

export interface ModelContract {
  /** The parameter name for max output tokens (e.g. "max_tokens" or "max_completion_tokens") */
  maxTokensParam: "max_tokens" | "max_completion_tokens";
  /** Whether the temperature parameter is supported */
  supportsTemperature: boolean;
  /** Maximum output tokens the model supports */
  maxOutputTokens: number;
  /**
   * Whether tool calling must go through `/v1/responses` instead of
   * `/v1/chat/completions`.
   *
   * OpenAI reasoning models reject function tools on `/v1/chat/completions`
   * unless `reasoning_effort` is "none" — i.e. unless you turn off the very
   * thing you picked the model for. `/v1/responses` supports both.
   */
  usesResponsesApiForTools?: boolean;
  /** Additional parameters to include in the request body (e.g. reasoning_effort) */
  additionalParams?: Record<string, any>;
}

/** Default contract for standard chat models (GPT-4o, Claude, etc.) */
const STANDARD_CHAT_CONTRACT: ModelContract = {
  maxTokensParam: "max_tokens",
  supportsTemperature: true,
  maxOutputTokens: 16384,
};

/** Contract for OpenAI reasoning models (GPT-5.6 Sol/Terra/Luna, o1, o3) */
const OPENAI_REASONING_CONTRACT: ModelContract = {
  maxTokensParam: "max_completion_tokens",
  supportsTemperature: false,
  maxOutputTokens: 128000,
  usesResponsesApiForTools: true,
};

/**
 * Known model contracts keyed by provider + model ID prefix.
 * The first matching prefix wins.
 */
const KNOWN_CONTRACTS: Array<{
  provider: string;
  modelPrefix: string;
  contract: ModelContract;
}> = [
  // OpenAI GPT-5.6 family (reasoning models)
  { provider: "openai", modelPrefix: "gpt-5.6", contract: OPENAI_REASONING_CONTRACT },
  // OpenAI o-series reasoning models
  { provider: "openai", modelPrefix: "o1", contract: OPENAI_REASONING_CONTRACT },
  { provider: "openai", modelPrefix: "o3", contract: OPENAI_REASONING_CONTRACT },
  { provider: "openai", modelPrefix: "o4", contract: OPENAI_REASONING_CONTRACT },
  // OpenAI standard chat models (GPT-4o, GPT-4, GPT-3.5)
  { provider: "openai", modelPrefix: "gpt-4o", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 16384 } },
  { provider: "openai", modelPrefix: "gpt-4", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 8192 } },
  { provider: "openai", modelPrefix: "gpt-3.5", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 4096 } },
  // Anthropic Claude models
  { provider: "anthropic", modelPrefix: "claude-3-5-sonnet", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 8192 } },
  { provider: "anthropic", modelPrefix: "claude-3-5-haiku", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 8192 } },
  { provider: "anthropic", modelPrefix: "claude-3-opus", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 4096 } },
  { provider: "anthropic", modelPrefix: "claude-3-sonnet", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 4096 } },
  { provider: "anthropic", modelPrefix: "claude-3-haiku", contract: { ...STANDARD_CHAT_CONTRACT, maxOutputTokens: 4096 } },
];

/**
 * Get the API contract for a specific provider + model.
 * Falls back to the standard chat contract if the model is unknown.
 */
export function getModelContract(provider: string, modelId: string): ModelContract {
  // Check known contracts — first match wins
  for (const entry of KNOWN_CONTRACTS) {
    if (entry.provider === provider && modelId.startsWith(entry.modelPrefix)) {
      return entry.contract;
    }
  }
  // OpenRouter: models are prefixed with the provider, e.g. "openai/gpt-5.6-terra"
  if (provider === "openrouter") {
    const slashIdx = modelId.indexOf("/");
    if (slashIdx >= 0) {
      const subProvider = modelId.slice(0, slashIdx);
      const subModel = modelId.slice(slashIdx + 1);
      // For OpenRouter, we use max_tokens (OpenRouter handles translation)
      // but check if the underlying model is a reasoning model
      for (const entry of KNOWN_CONTRACTS) {
        if (entry.provider === subProvider && subModel.startsWith(entry.modelPrefix)) {
          // OpenRouter accepts max_tokens for all models, so override the param name
          return {
            ...entry.contract,
            maxTokensParam: "max_tokens",
          };
        }
      }
    }
    return STANDARD_CHAT_CONTRACT;
  }
  // Default: standard chat contract
  return STANDARD_CHAT_CONTRACT;
}

/**
 * Build the request body parameters for max tokens, respecting the model's contract.
 * Returns an object that can be spread into the request body.
 */
export function buildMaxTokensParams(
  provider: string,
  modelId: string,
  requestedMaxTokens: number
): Record<string, number> {
  const contract = getModelContract(provider, modelId);
  const clamped = Math.min(requestedMaxTokens, contract.maxOutputTokens);
  return { [contract.maxTokensParam]: clamped };
}

/**
 * Build the request body parameters for temperature, respecting the model's contract.
 * Returns an empty object if temperature is not supported.
 */
export function buildTemperatureParams(
  provider: string,
  modelId: string,
  temperature: number
): Record<string, number> {
  const contract = getModelContract(provider, modelId);
  if (!contract.supportsTemperature) return {};
  return { temperature };
}

/**
 * Whether a tool-calling request for this model must use `/v1/responses`.
 * Only meaningful for the OpenAI provider.
 */
export function usesResponsesApiForTools(provider: string, modelId: string): boolean {
  return provider === "openai" && getModelContract(provider, modelId).usesResponsesApiForTools === true;
}

/** Output token limit for a model, after clamping the requested value. */
export function clampMaxOutputTokens(
  provider: string,
  modelId: string,
  requestedMaxTokens: number
): number {
  return Math.min(requestedMaxTokens, getModelContract(provider, modelId).maxOutputTokens);
}
