import * as vscode from "vscode";
import { ModelConfig, Provider, DetectedKey, AvailableModel } from "../shared/types";
import { ENV_KEY_VARS } from "../shared/constants";

/**
 * Priority order for env-key-based provider detection.
 * OpenAI first, then OpenRouter, then others.
 */
const ENV_PROVIDER_PRIORITY: Provider[] = [
  "openai",
  "openrouter",
  "anthropic",
  "cohere",
  "local",
];

/**
 * Default model IDs per provider, keyed by cost tier.
 * Used when an env key is detected and we override an agent's
 * Copilot-based config to use the detected provider instead.
 */
const PROVIDER_DEFAULT_MODELS: Record<Provider, Record<"cheap" | "balanced" | "expensive", string>> = {
  openai: {
    cheap: "gpt-5.6-terra",
    balanced: "gpt-5.6-terra",
    expensive: "gpt-5.6-terra",
  },
  openrouter: {
    cheap: "openai/gpt-5.6-terra",
    balanced: "openai/gpt-5.6-terra",
    expensive: "openai/gpt-5.6-terra",
  },
  anthropic: {
    cheap: "claude-3-5-haiku-20241022",
    balanced: "claude-3-5-sonnet-20241022",
    expensive: "claude-3-opus-20240229",
  },
  cohere: {
    cheap: "command-r-plus",
    balanced: "command-r-plus",
    expensive: "command-r-plus",
  },
  local: {
    cheap: "mistral-large-latest",
    balanced: "mistral-large-latest",
    expensive: "mistral-large-latest",
  },
  copilot: {
    cheap: "copilot:gpt-5.6-terra",
    balanced: "copilot:gpt-5.6-terra",
    expensive: "copilot:gpt-5.6-terra",
  },
};

/**
 * ModelRouter — resolves the ModelConfig for an agent request.
 *
 * Resolution order (per spec §5.2):
 *   1. Per-prompt override
 *   2. Workspace agent default (with env-key provider override)
 *   3. User global default
 *   4. Environment variable API keys (OpenAI → OpenRouter → others)
 *   5. Copilot (if enabled)
 *   6. SecretStorage
 *   7. Prompt user to add key
 */
export class ModelRouter implements vscode.Disposable {
  private secretKeys = new Map<Provider, string>(); // in-memory cache
  private detectedKeys: DetectedKey[] = [];
  private cachedEnvProvider: Provider | null | undefined = undefined; // undefined = not yet computed

  constructor(private ctx: vscode.ExtensionContext) {}

  /** Resolve the final ModelConfig to use for a given request. */
  async resolve(
    agentDefault: ModelConfig,
    override?: ModelConfig,
    options?: { modelPinned?: boolean }
  ): Promise<{ config: ModelConfig; source: string }> {
    if (override) return { config: override, source: "prompt-override" };
    if (agentDefault) {
      if (options?.modelPinned) {
        return { config: agentDefault, source: "user-pinned-agent-model" };
      }
      // If an env API key is detected, override the provider to use it
      // instead of Copilot. This lets users with OPENAI_API_KEY set
      // automatically route all agents through OpenAI.
      const envProvider = await this.detectEnvProvider();
      if (envProvider) {
        const overridden = this.applyEnvOverride(agentDefault, envProvider);
        if (overridden) return { config: overridden, source: `env-${envProvider}-override` };
      }
      return { config: agentDefault, source: "agent-default" };
    }
    return await this.resolveDefault();
  }

  /**
   * Resolve the *effective* model config for an agent for display purposes.
   * This is the same logic as `resolve()` but without an override — it
   * returns the config that would actually be used at runtime, reflecting
   * any env-key provider override.
   *
   * Use this in UIs (tree views, agent config panel) so users see the
   * actual provider/model that will be used, not the raw configured
   * default (which might say "copilot:claude-3.5-sonnet" while the
   * effective model is "openai:gpt-4o" due to an env key).
   */
  async resolveForDisplay(agentDefault: ModelConfig, options?: { modelPinned?: boolean }): Promise<{ config: ModelConfig; source: string }> {
    return this.resolve(agentDefault, undefined, options);
  }

  /**
   * Synchronous variant of resolveForDisplay — uses the cached env
   * provider detection result. If the cache hasn't been populated yet
   * (e.g. before the first resolve call), returns the raw agent default.
   */
  resolveForDisplaySync(agentDefault: ModelConfig, options?: { modelPinned?: boolean }): { config: ModelConfig; source: string } {
    if (options?.modelPinned) return { config: agentDefault, source: "user-pinned-agent-model" };
    if (this.cachedEnvProvider) {
      const overridden = this.applyEnvOverride(agentDefault, this.cachedEnvProvider);
      if (overridden) return { config: overridden, source: `env-${this.cachedEnvProvider}-override` };
    }
    return { config: agentDefault, source: "agent-default" };
  }

  /**
   * Resolve the extension's default LLM — used for internal tasks that
   * aren't tied to a specific agent (e.g. Verifier's project analysis,
   * tooling detection, error diagnosis).
   *
   * Resolution order:
   *   1. aiCodingOS.defaults.model setting (if set)
   *   2. Environment variable API keys (OpenAI → OpenRouter → others)
   *   3. Copilot (if enabled)
   *   4. SecretStorage
   */
  async resolveDefault(): Promise<{ config: ModelConfig; source: string }> {
    // 1. Check for a user-configured default model
    const defaultModelStr = vscode.workspace
      .getConfiguration("aiCodingOS.defaults")
      .get<string>("model");
    if (defaultModelStr) {
      const parsed = this.parseModelString(defaultModelStr);
      if (parsed) return { config: parsed, source: "user-default" };
    }
    // 2. Environment variable API keys (priority: OpenAI → OpenRouter → others)
    const envProvider = await this.detectEnvProvider();
    if (envProvider) {
      const tier = vscode.workspace
        .getConfiguration("aiCodingOS.defaults")
        .get<number>("maxTokens", 16000) >= 16000 ? "balanced" : "balanced";
      const modelId = PROVIDER_DEFAULT_MODELS[envProvider][tier];
      return {
        config: {
          provider: envProvider,
          modelId,
          temperature: 0.2,
          maxTokens: vscode.workspace
            .getConfiguration("aiCodingOS.defaults")
            .get<number>("maxTokens", 16000),
          costTier: "balanced",
        },
        source: `env-${envProvider}-default`,
      };
    }
    // 3. Copilot if enabled
    const copilotEnabled = vscode.workspace
      .getConfiguration("aiCodingOS.copilot")
      .get<boolean>("enabled", true);
    if (copilotEnabled) {
      return {
        config: {
          provider: "copilot",
          modelId: "copilot:gpt-5.6-terra",
          temperature: 0.2,
          maxTokens: 16000,
          costTier: "balanced",
        },
        source: "copilot-default",
      };
    }
    // 4. SecretStorage keys
    for (const provider of ["openai", "anthropic", "openrouter"] as Provider[]) {
      const key = await this.getKey(provider);
      if (key) {
        const modelId = provider === "openai" ? "gpt-5.6-terra"
          : provider === "anthropic" ? "claude-3-5-sonnet-20241022"
          : "openai/gpt-5.6-terra";
        return {
          config: { provider, modelId, temperature: 0.2, maxTokens: 16000, costTier: "balanced" },
          source: `${provider}-secret`,
        };
      }
    }
    throw new Error("No model available: enable Copilot or configure an API key.");
  }

  /** Parse a model string like "openai:gpt-4o" or "anthropic:claude-3-5-sonnet". */
  private parseModelString(s: string): ModelConfig | undefined {
    const parts = s.split(":");
    if (parts.length < 2) return undefined;
    const provider = parts[0] as Provider;
    const modelId = parts.slice(1).join(":");
    if (!["openai", "anthropic", "cohere", "local", "copilot", "openrouter"].includes(provider)) {
      return undefined;
    }
    return {
      provider,
      modelId,
      temperature: 0.2,
      maxTokens: vscode.workspace.getConfiguration("aiCodingOS.defaults").get<number>("maxTokens", 16000),
      costTier: "balanced",
    };
  }

  /**
   * Detect the highest-priority provider whose API key is present in
   * environment variables or SecretStorage. Returns null if none found.
   *
   * Priority: OpenAI → OpenRouter → Anthropic → Cohere → local
   *
   * The result is cached for the lifetime of the process (env vars
   * don't change at runtime). Call `clearEnvProviderCache()` to force
   * re-detection (e.g. after the user stores a new key).
   */
  async detectEnvProvider(): Promise<Provider | null> {
    if (this.cachedEnvProvider !== undefined) return this.cachedEnvProvider;
    // Respect the autoDetect setting — if disabled, skip env detection
    const autoDetect = vscode.workspace
      .getConfiguration("aiCodingOS.envKey")
      .get<boolean>("autoDetect", true);
    if (!autoDetect) {
      this.cachedEnvProvider = null;
      return null;
    }
    for (const provider of ENV_PROVIDER_PRIORITY) {
      const key = await this.getKey(provider);
      if (key) {
        this.cachedEnvProvider = provider;
        return provider;
      }
    }
    this.cachedEnvProvider = null;
    return null;
  }

  /** Force re-detection of env provider on next call. */
  clearEnvProviderCache(): void {
    this.cachedEnvProvider = undefined;
  }

  /**
   * Override an agent's model config to use the detected env provider.
   * Preserves temperature, maxTokens, and costTier from the agent config.
   * Maps the costTier to an appropriate model ID for the detected provider.
   *
   * Returns undefined if the provider has no default models defined
   * (shouldn't happen, but defensive).
   */
  private applyEnvOverride(agentDefault: ModelConfig, envProvider: Provider): ModelConfig | undefined {
    const tier = agentDefault.costTier ?? "balanced";
    const defaults = PROVIDER_DEFAULT_MODELS[envProvider];
    if (!defaults) return undefined;
    const modelId = defaults[tier];
    if (!modelId) return undefined;
    // Also pick a fallback model from the "cheap" tier if available
    const fallbackModelId = defaults.cheap !== modelId ? defaults.cheap : undefined;
    return {
      provider: envProvider,
      modelId,
      temperature: agentDefault.temperature,
      maxTokens: agentDefault.maxTokens,
      fallbackModelId,
      costTier: agentDefault.costTier,
    };
  }

  /** Scan environment variables for known API keys. Requires consent. */
  async scanEnvKeys(): Promise<DetectedKey[]> {
    const consent = await this.ensureConsent();
    if (!consent) return [];
    const out: DetectedKey[] = [];
    for (const [provider, vars] of Object.entries(ENV_KEY_VARS)) {
      for (const v of vars) {
        const present = !!process.env[v];
        out.push({
          provider: provider as Provider,
          envVar: v,
          present,
          validated: present,
          storedInSecretStorage: this.secretKeys.has(provider as Provider),
        });
      }
    }
    this.detectedKeys = out;
    return out;
  }

  getDetectedKeys(): DetectedKey[] {
    return this.detectedKeys;
  }

  /**
   * Refresh the detected-keys snapshot without touching process.env or
   * requiring consent. Env-var presence is preserved from the last scan;
   * only the SecretStorage flags are recomputed. Use this after
   * storeKey/removeKey so UIs reflect the change immediately — posting
   * the stale `getDetectedKeys()` snapshot leaves the "Stored" column
   * out of date until the next full env scan.
   */
  refreshDetectedKeys(): DetectedKey[] {
    if (this.detectedKeys.length === 0) {
      // No env scan has run yet — synthesize a snapshot from SecretStorage
      // so the UI can still show which providers have stored keys.
      this.detectedKeys = Object.entries(ENV_KEY_VARS).flatMap(([provider, vars]) =>
        vars.map((v) => ({
          provider: provider as Provider,
          envVar: v,
          present: false,
          validated: false,
          storedInSecretStorage: this.secretKeys.has(provider as Provider),
        }))
      );
      return this.detectedKeys;
    }
    this.detectedKeys = this.detectedKeys.map((k) => ({
      ...k,
      storedInSecretStorage: this.secretKeys.has(k.provider),
    }));
    return this.detectedKeys;
  }

  /**
   * Validate an API key by making a minimal authenticated request to the
   * provider's API. Returns an empty string on success, or a human-readable
   * error message on failure. Providers without a cheap listing endpoint
   * (cohere, local, copilot) are accepted without a network check.
   */
  async validateKey(provider: Provider, key: string): Promise<string> {
    if (!key || !key.trim()) return "Empty key.";
    try {
      switch (provider) {
        case "openai": {
          const res = await fetch("https://api.openai.com/v1/models", {
            headers: { Authorization: `Bearer ${key}` },
          });
          if (res.ok) return "";
          return res.status === 401
            ? "Key rejected (401 Unauthorized) — check that it is correct and active."
            : `OpenAI returned HTTP ${res.status}.`;
        }
        case "openrouter": {
          const res = await fetch("https://openrouter.ai/api/v1/models", {
            headers: { Authorization: `Bearer ${key}` },
          });
          if (res.ok) return "";
          return res.status === 401
            ? "Key rejected (401 Unauthorized) — check that it is correct and active."
            : `OpenRouter returned HTTP ${res.status}.`;
        }
        case "anthropic": {
          const res = await fetch("https://api.anthropic.com/v1/models", {
            headers: {
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
            },
          });
          if (res.ok) return "";
          return res.status === 401
            ? "Key rejected (401 Unauthorized) — check that it is correct and active."
            : `Anthropic returned HTTP ${res.status}.`;
        }
        default:
          // No cheap listing endpoint for cohere/local/copilot — accept as-is.
          return "";
      }
    } catch (e: any) {
      return `Could not reach ${provider} API: ${e?.message ?? e}`;
    }
  }

  async storeKey(provider: Provider, key: string): Promise<void> {
    await this.ctx.secrets.store(`aiCodingOS.key.${provider}`, key);
    this.secretKeys.set(provider, key);
    this.clearEnvProviderCache();
  }

  async getKey(provider: Provider): Promise<string | undefined> {
    if (this.secretKeys.has(provider)) return this.secretKeys.get(provider);
    // Check SecretStorage first
    const stored = await this.ctx.secrets.get(`aiCodingOS.key.${provider}`);
    if (stored) {
      this.secretKeys.set(provider, stored);
      return stored;
    }
    // Fall back to environment variables (no consent prompt needed for a
    // read of a single var — the bulk scan still requires consent per spec §12.2)
    const vars = ENV_KEY_VARS[provider] ?? [];
    for (const v of vars) {
      const val = process.env[v];
      if (val) {
        this.secretKeys.set(provider, val);
        return val;
      }
    }
    return undefined;
  }

  async removeKey(provider: Provider): Promise<void> {
    await this.ctx.secrets.delete(`aiCodingOS.key.${provider}`);
    this.secretKeys.delete(provider);
    this.clearEnvProviderCache();
  }

  /**
   * List all models available across providers whose keys are present.
   * Used to populate the model dropdown in the Agent Config panel.
   *
   * Returns models grouped by provider. Copilot models come from the
   * VS Code LM API; OpenAI/Anthropic/OpenRouter models come from their
   * respective /models endpoints (only queried if a key is available).
   */
  async listAvailableModels(): Promise<AvailableModel[]> {
    const out: AvailableModel[] = [];

    // Copilot — always available if enabled
    const copilotEnabled = vscode.workspace
      .getConfiguration("aiCodingOS.copilot")
      .get<boolean>("enabled", true);
    if (copilotEnabled) {
      try {
        const models = await vscode.lm.selectChatModels();
        for (const m of models) {
          out.push({
            provider: "copilot",
            modelId: m.id,
            displayName: `${m.vendor ?? "copilot"} · ${m.family ?? m.id}`,
            contextWindow: m.maxInputTokens,
          });
        }
      } catch {
        // Copilot not available — skip
      }
      if (out.length === 0) {
        // Fallback static list if LM API returns nothing
        out.push(
          { provider: "copilot", modelId: "copilot:gpt-5.6-terra", displayName: "Copilot · GPT-5.6 Terra" },
          { provider: "copilot", modelId: "copilot:gpt-4o", displayName: "Copilot · GPT-4o" },
          { provider: "copilot", modelId: "copilot:gpt-4o-mini", displayName: "Copilot · GPT-4o mini" },
          { provider: "copilot", modelId: "copilot:claude-3.5-sonnet", displayName: "Copilot · Claude 3.5 Sonnet" }
        );
      }
    }

    // OpenAI
    const openaiKey = await this.getKey("openai");
    if (openaiKey) {
      try {
        const res = await fetch("https://api.openai.com/v1/models", {
          headers: { Authorization: `Bearer ${openaiKey}` },
        });
        if (res.ok) {
          const json: any = await res.json();
          for (const m of json.data ?? []) {
            out.push({
              provider: "openai",
              modelId: m.id,
              displayName: `OpenAI · ${m.id}`,
            });
          }
        }
      } catch {
        // network error — skip
      }
    }

    // Anthropic
    const anthropicKey = await this.getKey("anthropic");
    if (anthropicKey) {
      // Anthropic doesn't have a public /models endpoint that returns a list
      // without specific headers; use a static list of current models.
      out.push(
        { provider: "anthropic", modelId: "claude-3-5-sonnet-20241022", displayName: "Anthropic · Claude 3.5 Sonnet" },
        { provider: "anthropic", modelId: "claude-3-5-haiku-20241022", displayName: "Anthropic · Claude 3.5 Haiku" },
        { provider: "anthropic", modelId: "claude-3-opus-20240229", displayName: "Anthropic · Claude 3 Opus" }
      );
    }

    // OpenRouter
    const openrouterKey = await this.getKey("openrouter");
    if (openrouterKey) {
      try {
        const res = await fetch("https://openrouter.ai/api/v1/models", {
          headers: { Authorization: `Bearer ${openrouterKey}` },
        });
        if (res.ok) {
          const json: any = await res.json();
          for (const m of json.data ?? []) {
            out.push({
              provider: "openrouter",
              modelId: m.id,
              displayName: `OpenRouter · ${m.id}`,
            });
          }
        }
      } catch {
        // network error — skip
      }
    }

    return out;
  }

  private async ensureConsent(): Promise<boolean> {
    const enabled = vscode.workspace
      .getConfiguration("aiCodingOS.envScan")
      .get<boolean>("enabled", true);
    if (enabled) return true;
    const choice = await vscode.window.showWarningMessage(
      "AI Coding OS wants to check your environment variables for known API keys (presence only — values are never logged). Allow?",
      { modal: true },
      "Allow Once",
      "Always Allow",
      "Deny"
    );
    if (choice === "Always Allow") {
      await vscode.workspace
        .getConfiguration("aiCodingOS.envScan")
        .update("enabled", true, vscode.ConfigurationTarget.Global);
      return true;
    }
    return choice === "Allow Once";
  }

  dispose(): void {
    // nothing
  }
}
