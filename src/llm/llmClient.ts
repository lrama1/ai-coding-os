import * as vscode from "vscode";
import { ModelConfig } from "../shared/types";
import { buildMaxTokensParams, buildTemperatureParams, clampMaxOutputTokens, usesResponsesApiForTools } from "./modelContracts";
import {
  CONTINUE_INSTRUCTION,
  DEFAULT_MAX_CONTINUATIONS,
  FinishReason,
  isTruncated,
  mergeContinuation,
  normalizeFinishReason,
} from "./continuation";
import { ToolCall, ToolLoopOptions, ToolLoopResult } from "./toolTypes";

/**
 * LlmClient — minimal chat-completion interface.
 * Implementations: CopilotLlmClient, OpenAiLlmClient, AnthropicLlmClient, OpenRouterLlmClient.
 */
export interface LlmClient {
  complete(prompt: string, opts: ModelConfig, onProgress?: (chunk: string) => void, signal?: AbortSignal): Promise<string>;
  completeWithSystem?(systemPrompt: string, userPrompt: string, opts: ModelConfig, signal?: AbortSignal): Promise<string>;
  /**
   * Run a tool-calling loop: the model may request workspace reads and is
   * re-prompted with the results until it answers or `maxTurns` is reached.
   * Optional — callers must fall back to `completeWithSystem`.
   */
  completeWithTools?(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult>;
  /** Whether this client can currently run a tool loop (host/API dependent). */
  supportsTools?(): boolean;
}

/** Run every call in a turn, keeping results aligned with their call ids. */
async function runCalls(
  calls: ToolCall[],
  loop: ToolLoopOptions
): Promise<Array<{ call: ToolCall; result: string }>> {
  return Promise.all(
    calls.map(async (call) => ({ call, result: await loop.execute(call) }))
  );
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
  async complete(prompt: string, opts: ModelConfig, _onProgress?: (chunk: string) => void, signal?: AbortSignal): Promise<string> {
    return this.completeWithSystem("", prompt, opts, signal);
  }

  /** Bridge a run's AbortSignal into the LM API's CancellationToken. */
  private toToken(signal?: AbortSignal): vscode.CancellationToken | undefined {
    if (!signal) return undefined;
    const source = new vscode.CancellationTokenSource();
    if (signal.aborted) source.cancel();
    else signal.addEventListener("abort", () => source.cancel(), { once: true });
    return source.token;
  }

  /** Resolve the configured model id to an available LM API model. */
  private async selectModel(opts: ModelConfig): Promise<vscode.LanguageModelChat> {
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
    return model;
  }

  private timeoutMs(): number {
    return vscode.workspace.getConfiguration("aiCodingOS.defaults").get<number>("timeoutMs", 120000);
  }

  /** Reject if a single request outlives the configured timeout. */
  private withTimeout<T>(work: Thenable<T>, label: string): Promise<T> {
    const ms = this.timeoutMs();
    let timer: NodeJS.Timeout;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([Promise.resolve(work), guard]).finally(() => clearTimeout(timer!)) as Promise<T>;
  }

  /**
   * NOTE: the VS Code LM API exposes no finish reason, so a response that
   * hits the model's output cap is indistinguishable from a complete one.
   * The truncation continuation implemented for the HTTP providers cannot be
   * applied here. Use a direct API key for very large generations.
   */
  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig, signal?: AbortSignal): Promise<string> {
    const model = await this.selectModel(opts);

    // The VS Code LM API has no dedicated system role. Instructions must be
    // sent in a User message — putting them in an Assistant message makes the
    // model treat them as its own prior output, which badly degrades
    // instruction following (notably for strict JSON output).
    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        systemPrompt ? `${systemPrompt}\n\n---\n\n${userPrompt}` : userPrompt
      ),
    ];

    const token = this.toToken(signal);
    const doRequest = async (): Promise<string> => {
      const response = await model.sendRequest(messages, { justification: "AI Coding OS prompt" }, token);
      let out = "";
      for await (const chunk of response.text) out += chunk;
      return out;
    };

    return this.withTimeout(doRequest(), "Copilot request");
  }

  /** Tool calling landed in VS Code 1.90; older hosts lack these classes. */
  supportsTools(): boolean {
    return (
      typeof (vscode as any).LanguageModelToolCallPart === "function" &&
      typeof (vscode as any).LanguageModelToolResultPart === "function" &&
      typeof (vscode as any).LanguageModelTextPart === "function"
    );
  }

  async completeWithTools(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    if (!this.supportsTools()) {
      const text = await this.completeWithSystem(systemPrompt, userPrompt, opts);
      return { text, turns: 1, toolCalls: 0, exhausted: false };
    }
    const model = await this.selectModel(opts);
    const tools: vscode.LanguageModelChatTool[] = loop.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(
        systemPrompt ? `${systemPrompt}\n\n---\n\n${userPrompt}` : userPrompt
      ),
    ];

    let toolCalls = 0;
    let lastText = "";

    for (let turn = 1; turn <= loop.maxTurns; turn++) {
      // On the final turn, withhold the tools so the model must answer
      // rather than asking for more context it will never receive.
      const isFinalTurn = turn === loop.maxTurns;
      const response = await this.withTimeout(
        model.sendRequest(
          messages,
          isFinalTurn ? { justification: "AI Coding OS prompt" } : { tools, justification: "AI Coding OS prompt" },
          this.toToken(loop.signal)
        ),
        "Copilot request"
      );

      let text = "";
      const calls: ToolCall[] = [];
      const assistantParts: Array<vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart> = [];
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          text += part.value;
          assistantParts.push(part);
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          calls.push({ id: part.callId, name: part.name, args: (part.input ?? {}) as Record<string, any> });
          assistantParts.push(part);
        }
      }

      loop.onTurn?.({ turn, text, calls });
      if (text) lastText = text;

      if (calls.length === 0) {
        return { text, turns: turn, toolCalls, exhausted: false };
      }

      toolCalls += calls.length;
      const results = await runCalls(calls, loop);
      messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));
      messages.push(
        vscode.LanguageModelChatMessage.User(
          results.map(
            (r) =>
              new vscode.LanguageModelToolResultPart(r.call.id, [new vscode.LanguageModelTextPart(r.result)])
          )
        )
      );
    }

    return { text: lastText, turns: loop.maxTurns, toolCalls, exhausted: true };
  }
}

abstract class HttpLlmClient implements LlmClient {
  constructor(protected apiKey?: string) {}
  abstract complete(prompt: string, opts: ModelConfig, onProgress?: (c: string) => void, signal?: AbortSignal): Promise<string>;
  protected ensureKey(): void {
    if (!this.apiKey) throw new Error("Missing API key for provider.");
  }
  /**
   * Timeout signal for one HTTP request, optionally combined with the run's
   * cancellation signal so pressing Cancel aborts the in-flight fetch (and
   * stops paying for tokens) instead of letting it run to completion.
   */
  protected timeoutSignal(external?: AbortSignal): { signal: AbortSignal; clear: () => void } {
    const timeoutMs = vscode.workspace
      .getConfiguration("aiCodingOS.defaults")
      .get<number>("timeoutMs", 120000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", onExternalAbort, { once: true });
    return {
      signal: controller.signal,
      clear: () => {
        clearTimeout(timer);
        external?.removeEventListener("abort", onExternalAbort);
      },
    };
  }

  supportsTools(): boolean {
    return !!this.apiKey;
  }

  protected maxContinuations(): number {
    const configured = vscode.workspace
      .getConfiguration("aiCodingOS.defaults")
      .get<number>("maxContinuations", DEFAULT_MAX_CONTINUATIONS);
    return Math.max(0, Math.min(configured, 10));
  }

  /**
   * Issue `send`, and if the model stopped because it ran out of output
   * budget, ask it to continue until the answer is whole.
   *
   * `send` receives the text accumulated so far (undefined on the first
   * call) so each provider can echo it back in its own message format.
   */
  protected async runWithContinuation(
    label: string,
    send: (accumulated: string | undefined) => Promise<{ text: string; finishReason: FinishReason }>
  ): Promise<string> {
    const budget = this.maxContinuations();
    let accumulated = "";
    for (let attempt = 0; ; attempt++) {
      const { text, finishReason } = await send(attempt === 0 ? undefined : accumulated);
      // A continuation that returns nothing has nothing left to give;
      // looping again would only burn tokens.
      if (attempt > 0 && text.trim() === "") return accumulated;
      accumulated = attempt === 0 ? text : mergeContinuation(accumulated, text);

      if (!isTruncated(finishReason)) return accumulated;
      if (attempt >= budget) {
        console.warn(
          `[ai-coding-os] ${label} was still truncated after ${budget} continuation(s); the output is incomplete.`
        );
        return accumulated;
      }
      console.warn(`[ai-coding-os] ${label} hit the output token limit; requesting continuation ${attempt + 1}.`);
    }
  }

  /**
   * Tool loop for OpenAI-compatible `/chat/completions` endpoints.
   * Shared by the OpenAI and OpenRouter clients.
   */
  protected async openAiCompatibleToolLoop(
    endpoint: string,
    headers: Record<string, string>,
    provider: "openai" | "openrouter",
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    this.ensureKey();
    const messages: any[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: userPrompt });

    const tools = loop.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));

    let toolCalls = 0;
    let lastText = "";
    // Answer text accumulated across continuation rounds, and how many of
    // those rounds we have spent on the current answer.
    let pending = "";
    let continuations = 0;
    const continuationBudget = this.maxContinuations();

    for (let turn = 1; turn <= loop.maxTurns; turn++) {
      const isFinalTurn = turn === loop.maxTurns;
      const body: Record<string, any> = {
        model: opts.modelId,
        ...buildMaxTokensParams(provider, opts.modelId, opts.maxTokens),
        ...buildTemperatureParams(provider, opts.modelId, opts.temperature),
        messages,
      };
      // Withhold tools on the last turn so the model produces an answer.
      if (!isFinalTurn) body.tools = tools;

      const { signal, clear } = this.timeoutSignal(loop.signal);
      let json: any;
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) throw new Error(`${provider} error ${res.status}: ${await res.text()}`);
        json = await res.json();
      } finally {
        clear();
      }

      const message = json.choices?.[0]?.message ?? {};
      const text: string = message.content ?? "";
      const rawCalls: any[] = message.tool_calls ?? [];
      const calls: ToolCall[] = rawCalls.map((c) => ({
        id: c.id,
        name: c.function?.name ?? "",
        args: parseToolArgs(c.function?.arguments),
      }));

      loop.onTurn?.({ turn, text, calls });
      if (text) lastText = text;

      if (calls.length === 0) {
        pending = pending ? mergeContinuation(pending, text) : text;
        const truncated = isTruncated(normalizeFinishReason(json.choices?.[0]?.finish_reason));
        // A truncated answer is worse than an error: the caller parses it as
        // if whole and silently loses the tail. Ask for the rest.
        if (truncated && text.trim() !== "" && continuations < continuationBudget && !isFinalTurn) {
          continuations++;
          messages.push(message);
          messages.push({ role: "user", content: CONTINUE_INSTRUCTION });
          continue;
        }
        return { text: pending, turns: turn, toolCalls, exhausted: false };
      }

      toolCalls += calls.length;
      // Tool calls mean a fresh answer is still to come.
      pending = "";
      continuations = 0;
      const results = await runCalls(calls, loop);
      messages.push(message);
      for (const r of results) {
        messages.push({ role: "tool", tool_call_id: r.call.id, content: r.result });
      }
    }

    return { text: lastText, turns: loop.maxTurns, toolCalls, exhausted: true };
  }
}

/** Tool arguments arrive as a JSON string and can be malformed. */
function parseToolArgs(raw: unknown): Record<string, any> {
  if (raw && typeof raw === "object") return raw as Record<string, any>;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export class OpenAiLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig, _onProgress?: (c: string) => void, signal?: AbortSignal): Promise<string> {
    return this.completeWithSystem("", prompt, opts, signal);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig, runSignal?: AbortSignal): Promise<string> {
    this.ensureKey();
    const base: Array<{ role: string; content: string }> = [];
    if (systemPrompt) base.push({ role: "system", content: systemPrompt });
    base.push({ role: "user", content: userPrompt });

    return this.runWithContinuation("OpenAI request", async (accumulated) => {
      const messages =
        accumulated === undefined
          ? base
          : [...base, { role: "assistant", content: accumulated }, { role: "user", content: CONTINUE_INSTRUCTION }];
      // Build request body using the model's API contract.
      // GPT-5.6 reasoning models use max_completion_tokens instead of
      // max_tokens, and don't support temperature.
      const body: Record<string, any> = {
        model: opts.modelId,
        ...buildMaxTokensParams("openai", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("openai", opts.modelId, opts.temperature),
        messages,
      };
      const { signal, clear } = this.timeoutSignal(runSignal);
      try {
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
        return {
          text: json.choices?.[0]?.message?.content ?? "",
          finishReason: normalizeFinishReason(json.choices?.[0]?.finish_reason),
        };
      } finally {
        clear();
      }
    });
  }

  async completeWithTools(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    // Reasoning models (GPT-5.x, o-series) reject function tools on
    // /v1/chat/completions unless reasoning is switched off. Use the
    // Responses API instead so we keep both tools and reasoning.
    if (usesResponsesApiForTools("openai", opts.modelId)) {
      return this.responsesToolLoop(systemPrompt, userPrompt, loop, opts);
    }
    return this.openAiCompatibleToolLoop(
      "https://api.openai.com/v1/chat/completions",
      { Authorization: `Bearer ${this.apiKey}` },
      "openai",
      systemPrompt,
      userPrompt,
      loop,
      opts
    );
  }

  /**
   * Tool loop against OpenAI's `/v1/responses` endpoint.
   *
   * Differs from chat completions in three ways that matter:
   *  - tool definitions are flat (`{type, name, description, parameters}`)
   *    rather than nested under `function`
   *  - state is a running `input` item list, not a message list
   *  - every output item must be echoed back, including `reasoning` items —
   *    dropping them loses the model's chain of thought between tool calls
   */
  private async responsesToolLoop(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    this.ensureKey();
    const tools = loop.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));

    const input: any[] = [{ role: "user", content: userPrompt }];
    let toolCalls = 0;
    let lastText = "";
    let pending = "";
    let continuations = 0;
    const continuationBudget = this.maxContinuations();

    for (let turn = 1; turn <= loop.maxTurns; turn++) {
      const isFinalTurn = turn === loop.maxTurns;
      const body: Record<string, any> = {
        model: opts.modelId,
        input,
        max_output_tokens: clampMaxOutputTokens("openai", opts.modelId, opts.maxTokens),
        // Don't retain the user's source code on OpenAI's side. Reasoning
        // state is carried in the echoed items instead of server-side.
        store: false,
        include: ["reasoning.encrypted_content"],
      };
      if (systemPrompt) body.instructions = systemPrompt;
      // Withhold tools on the last turn so the model produces an answer.
      if (!isFinalTurn) body.tools = tools;

      const { signal, clear } = this.timeoutSignal(loop.signal);
      let json: any;
      try {
        const res = await fetch("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) throw new Error(`openai error ${res.status}: ${await res.text()}`);
        json = await res.json();
      } finally {
        clear();
      }

      const output: any[] = Array.isArray(json.output) ? json.output : [];
      const text = output
        .filter((o) => o.type === "message")
        .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
        .filter((c: any) => c?.type === "output_text")
        .map((c: any) => c.text ?? "")
        .join("");
      const calls: ToolCall[] = output
        .filter((o) => o.type === "function_call")
        .map((o) => ({ id: o.call_id, name: o.name, args: parseToolArgs(o.arguments) }));

      loop.onTurn?.({ turn, text, calls });
      if (text) lastText = text;

      if (calls.length === 0) {
        pending = pending ? mergeContinuation(pending, text) : text;
        // The Responses API reports truncation as an incomplete status
        // rather than a finish_reason on the message.
        const truncated = isTruncated(normalizeFinishReason(json.incomplete_details?.reason));
        if (truncated && text.trim() !== "" && continuations < continuationBudget && !isFinalTurn) {
          continuations++;
          input.push(...output);
          input.push({ role: "user", content: CONTINUE_INSTRUCTION });
          continue;
        }
        return { text: pending, turns: turn, toolCalls, exhausted: false };
      }

      toolCalls += calls.length;
      pending = "";
      continuations = 0;
      const results = await runCalls(calls, loop);
      input.push(...output);
      for (const r of results) {
        input.push({ type: "function_call_output", call_id: r.call.id, output: r.result });
      }
    }

    return { text: lastText, turns: loop.maxTurns, toolCalls, exhausted: true };
  }
}

export class AnthropicLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig, _onProgress?: (c: string) => void, signal?: AbortSignal): Promise<string> {
    return this.completeWithSystem("", prompt, opts, signal);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig, runSignal?: AbortSignal): Promise<string> {
    this.ensureKey();
    const base: any[] = [{ role: "user", content: userPrompt }];

    return this.runWithContinuation("Anthropic request", async (accumulated) => {
      const messages =
        accumulated === undefined
          ? base
          : [...base, { role: "assistant", content: accumulated }, { role: "user", content: CONTINUE_INSTRUCTION }];
      // Build request body using the model's API contract.
      // Anthropic uses max_tokens (required) and supports temperature.
      const body: any = {
        model: opts.modelId,
        ...buildMaxTokensParams("anthropic", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("anthropic", opts.modelId, opts.temperature),
        messages,
      };
      if (systemPrompt) body.system = systemPrompt;
      const { signal, clear } = this.timeoutSignal(runSignal);
      try {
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
        // Anthropic returns an array of content blocks; concatenate every
        // text block rather than trusting the first to be the whole answer.
        const text = (Array.isArray(json.content) ? json.content : [])
          .filter((b: any) => b?.type === "text")
          .map((b: any) => b.text ?? "")
          .join("");
        return { text, finishReason: normalizeFinishReason(json.stop_reason) };
      } finally {
        clear();
      }
    });
  }

  async completeWithTools(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    this.ensureKey();
    const messages: any[] = [{ role: "user", content: userPrompt }];
    const tools = loop.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

    let toolCalls = 0;
    let lastText = "";
    let pending = "";
    let continuations = 0;
    const continuationBudget = this.maxContinuations();

    for (let turn = 1; turn <= loop.maxTurns; turn++) {
      const isFinalTurn = turn === loop.maxTurns;
      const body: any = {
        model: opts.modelId,
        ...buildMaxTokensParams("anthropic", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("anthropic", opts.modelId, opts.temperature),
        messages,
      };
      if (systemPrompt) body.system = systemPrompt;
      // Withhold tools on the last turn so the model produces an answer.
      if (!isFinalTurn) body.tools = tools;

      const { signal, clear } = this.timeoutSignal(loop.signal);
      let json: any;
      try {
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
        json = await res.json();
      } finally {
        clear();
      }

      const blocks: any[] = Array.isArray(json.content) ? json.content : [];
      const text = blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      const calls: ToolCall[] = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, any> }));

      loop.onTurn?.({ turn, text, calls });
      if (text) lastText = text;

      if (calls.length === 0) {
        pending = pending ? mergeContinuation(pending, text) : text;
        const truncated = isTruncated(normalizeFinishReason(json.stop_reason));
        if (truncated && text.trim() !== "" && continuations < continuationBudget && !isFinalTurn) {
          continuations++;
          messages.push({ role: "assistant", content: blocks });
          messages.push({ role: "user", content: CONTINUE_INSTRUCTION });
          continue;
        }
        return { text: pending, turns: turn, toolCalls, exhausted: false };
      }

      toolCalls += calls.length;
      pending = "";
      continuations = 0;
      const results = await runCalls(calls, loop);
      messages.push({ role: "assistant", content: blocks });
      messages.push({
        role: "user",
        content: results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.call.id,
          content: r.result,
        })),
      });
    }

    return { text: lastText, turns: loop.maxTurns, toolCalls, exhausted: true };
  }
}

export class OpenRouterLlmClient extends HttpLlmClient {
  async complete(prompt: string, opts: ModelConfig, _onProgress?: (c: string) => void, signal?: AbortSignal): Promise<string> {
    return this.completeWithSystem("", prompt, opts, signal);
  }

  async completeWithSystem(systemPrompt: string, userPrompt: string, opts: ModelConfig, runSignal?: AbortSignal): Promise<string> {
    this.ensureKey();
    const base: Array<{ role: string; content: string }> = [];
    if (systemPrompt) base.push({ role: "system", content: systemPrompt });
    base.push({ role: "user", content: userPrompt });

    return this.runWithContinuation("OpenRouter request", async (accumulated) => {
      const messages =
        accumulated === undefined
          ? base
          : [...base, { role: "assistant", content: accumulated }, { role: "user", content: CONTINUE_INSTRUCTION }];
      // Build request body using the model's API contract.
      // OpenRouter accepts max_tokens for all models (it handles translation),
      // but we still clamp to the underlying model's limit.
      const body: Record<string, any> = {
        model: opts.modelId,
        ...buildMaxTokensParams("openrouter", opts.modelId, opts.maxTokens),
        ...buildTemperatureParams("openrouter", opts.modelId, opts.temperature),
        messages,
      };
      const { signal, clear } = this.timeoutSignal(runSignal);
      try {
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
        const choice = json.choices?.[0] ?? {};
        return {
          text: choice.message?.content ?? "",
          // OpenRouter passes the upstream reason through as finish_reason,
          // but also exposes the provider's own value as native_finish_reason.
          finishReason: normalizeFinishReason(choice.finish_reason ?? choice.native_finish_reason),
        };
      } finally {
        clear();
      }
    });
  }

  async completeWithTools(
    systemPrompt: string,
    userPrompt: string,
    loop: ToolLoopOptions,
    opts: ModelConfig
  ): Promise<ToolLoopResult> {
    return this.openAiCompatibleToolLoop(
      "https://openrouter.ai/api/v1/chat/completions",
      { Authorization: `Bearer ${this.apiKey}` },
      "openrouter",
      systemPrompt,
      userPrompt,
      loop,
      opts
    );
  }
}
