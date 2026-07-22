import * as vscode from "vscode";
import { ModelConfig } from "../shared/types";
import { buildMaxTokensParams, buildTemperatureParams } from "./modelContracts";

/**
 * LlmClient — minimal chat-completion interface.
 * Implementations: CopilotLlmClient, OpenAiLlmClient, AnthropicLlmClient, OpenRouterLlmClient.
 */
export interface LlmClient {
  complete(prompt: string, opts: ModelConfig, onProgress?: (chunk: string) => void): Promise<string>;
  completeWithSystem?(systemPrompt: string, userPrompt: string, opts: ModelConfig): Promise<string>;
}

/** Factory that returns the right client for a provider. */
export class LlmClientFactory {
  constructor(private modelRouter: import("./modelRouter").ModelRouter) {}

  async getClient(config: ModelConfig): Promise<LlmClient> {
    switch (config.provider) {
      case "copilot":
        return new CopilotLlmClient();
      case "openai":
        return new OpenAiLlmClient(await this.modelRouter.getKey("openai"));
      case "anthropic":
        return new AnthropicLlmClient(await this.modelRouter.getKey("anthropic"));
      case "openrouter":
        return new OpenRouterLlmClient(await this.modelRouter.getKey("openrouter"));
      case "local":
      case "cohere":
      default:
        throw new Error(`Provider '${config.provider}' not yet implemented.`);
    }
  }
}

/** Copilot via the VS Code LM API. */
export class CopilotLlmClient implements LlmClient {
  async complete(prompt: string, opts: ModelConfig): Promise<string> {
    return this.completeWithSystem("", prompt, opts);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig): Promise<string> {
    const models = await vscode.lm.selectChatModels();
    if (models.length === 0) {
      throw new Error("No Copilot models available. Enable GitHub Copilot or configure an API key.");
    }
    // Log available models for debugging
    console.log("[ai-coding-os] Available Copilot models:", models.map((m) => ({ id: m.id, family: m.family, vendor: m.vendor, name: m.name })));

    // The config may store "copilot:claude-3.5-sonnet" but the actual
    // model ID from vscode.lm is just "claude-3.5-sonnet". Try both.
    const rawId = opts.modelId;
    const strippedId = rawId.startsWith("copilot:") ? rawId.slice("copilot:".length) : rawId;

    const model =
      models.find((m) => m.id === rawId) ??
      models.find((m) => m.id === strippedId) ??
      models.find((m) => m.family === strippedId) ??
      models.find((m) => m.family?.includes(strippedId)) ??
      models.find((m) => m.id.includes("gpt-5.6-terra") || m.family?.includes("gpt-5.6-terra")) ??
      models.find((m) => m.family?.includes("gpt-4o")) ??
      models[0];

    console.log(`[ai-coding-os] Selected model: ${model.id} (family: ${model.family}, vendor: ${model.vendor})`);

    const messages: vscode.LanguageModelChatMessage[] = [];
    if (systemPrompt) {
      messages.push(vscode.LanguageModelChatMessage.Assistant(systemPrompt));
    }
    messages.push(vscode.LanguageModelChatMessage.User(userPrompt));

    // Add a timeout so the call doesn't hang forever
    const timeoutMs = vscode.workspace
      .getConfiguration("aiCodingOS.defaults")
      .get<number>("timeoutMs", 120000);

    const doRequest = async (): Promise<string> => {
      const response = await model.sendRequest(messages, { justification: "AI Coding OS prompt" });
      let out = "";
      for await (const chunk of response.text) out += chunk;
      return out;
    };

    return await Promise.race([
      doRequest(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Copilot request timed out after ${timeoutMs / 1000}s`)), timeoutMs)
      ),
    ]);
  }
}

abstract class HttpLlmClient implements LlmClient {
  constructor(protected apiKey?: string) {}
  abstract complete(prompt: string, opts: ModelConfig, onProgress?: (c: string) => void): Promise<string>;
  protected ensureKey(): void {
    if (!this.apiKey) throw new Error("Missing API key for provider.");
  }
  protected timeoutSignal(): { signal: AbortSignal; clear: () => void } {
    const timeoutMs = vscode.workspace
      .getConfiguration("aiCodingOS.defaults")
      .get<number>("timeoutMs", 120000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
  }
}

export class OpenAiLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig): Promise<string> {
    return this.completeWithSystem("", prompt, opts);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig): Promise<string> {
    this.ensureKey();
    const { signal, clear } = this.timeoutSignal();
    try {
      const messages: Array<{ role: string; content: string }> = [];
      if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
      messages.push({ role: "user", content: userPrompt });
      // Build request body using the model's API contract.
      // GPT-5.6 reasoning models use max_completion_tokens instead of
      // max_tokens, and don't support temperature.
      const body: Record<string, any> = {
        model: opts.modelId,
        ...buildMaxTokensParams("openai", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("openai", opts.modelId, opts.temperature),
        messages,
      };
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new Error(`OpenAI error ${res.status}: ${await res.text()}`);
      const json: any = await res.json();
      return json.choices?.[0]?.message?.content ?? "";
    } finally {
      clear();
    }
  }
}

export class AnthropicLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig): Promise<string> {
    return this.completeWithSystem("", prompt, opts);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig): Promise<string> {
    this.ensureKey();
    const { signal, clear } = this.timeoutSignal();
    try {
      // Build request body using the model's API contract.
      // Anthropic uses max_tokens (required) and supports temperature.
      const body: any = {
        model: opts.modelId,
        ...buildMaxTokensParams("anthropic", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("anthropic", opts.modelId, opts.temperature),
        messages: [{ role: "user", content: userPrompt }],
      };
      if (systemPrompt) body.system = systemPrompt;
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey!,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new Error(`Anthropic error ${res.status}: ${await res.text()}`);
      const json: any = await res.json();
      return json.content?.[0]?.text ?? "";
    } finally {
      clear();
    }
  }
}

export class OpenRouterLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig): Promise<string> {
    return this.completeWithSystem("", prompt, opts);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig): Promise<string> {
    this.ensureKey();
    const { signal, clear } = this.timeoutSignal();
    try {
      const messages: Array<{ role: string; content: string }> = [];
      if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
      messages.push({ role: "user", content: userPrompt });
      // Build request body using the model's API contract.
      // OpenRouter accepts max_tokens for all models (it handles translation),
      // but we still clamp to the underlying model's limit.
      const body: Record<string, any> = {
        model: opts.modelId,
        ...buildMaxTokensParams("openrouter", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("openrouter", opts.modelId, opts.temperature),
        messages,
      };
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new Error(`OpenRouter error ${res.status}: ${await res.text()}`);
      const json: any = await res.json();
      return json.choices?.[0]?.message?.content ?? "";
    } finally {
      clear();
    }
  }
}
