import * as vscode from "vscode";
import { ModelRouter } from "../llm/modelRouter";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelConfig } from "../shared/types";
import {
  buildCompletionPrompt,
  extractCompletion,
  shouldSkipCompletion,
  truncateAroundCursor,
} from "./completionPrompt";

/**
 * Inline "ghost text" completion provider — the Tier 1 autocomplete.
 *
 * Flow: VS Code asks for completions as the user types → we debounce, gather
 * the text around the cursor, resolve a model through the same ModelRouter
 * the agents use (so env-key/provider routing behaves identically), and ask
 * the chat model for a fill-in-the-middle completion. Each new keystroke
 * aborts the in-flight request via AbortController, and VS Code's own
 * CancellationToken covers explicit dismissal (Esc, cursor move).
 *
 * Deliberately minimal: no caching, no multi-line heuristics, no telemetry.
 * Those are Tier 2/3 concerns; correctness and responsiveness come first.
 */
export class AutocompleteProvider implements vscode.InlineCompletionItemProvider, vscode.Disposable {
  private debounceTimer: NodeJS.Timeout | undefined;
  private inFlight: AbortController | undefined;
  /** Cache resolved config briefly — model resolution hits settings + storage. */
  private configCache: { config: ModelConfig; at: number } | undefined;

  constructor(
    private modelRouter: ModelRouter,
    private llmFactory: LlmClientFactory,
    private log: (msg: string) => void = () => {}
  ) {}

  dispose(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.inFlight?.abort();
  }

  private settings() {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.autocomplete");
    return {
      enabled: cfg.get<boolean>("enabled", false),
      debounceMs: cfg.get<number>("debounceMs", 300),
      timeoutMs: cfg.get<number>("timeoutMs", 8000),
      maxTokens: cfg.get<number>("maxTokens", 256),
      modelOverride: cfg.get<string>("model", ""),
    };
  }

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionItem[] | undefined> {
    const settings = this.settings();
    if (!settings.enabled) return undefined;
    if (document.uri.scheme !== "file") return undefined;

    const fullPrefix = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
    const fullSuffix = document.getText(
      new vscode.Range(position, document.lineAt(document.lineCount - 1).range.end)
    );
    if (shouldSkipCompletion(fullPrefix, fullSuffix)) return undefined;

    // A newer keystroke makes this request stale — abort whatever is running.
    this.inFlight?.abort();
    const abort = new AbortController();
    this.inFlight = abort;
    token.onCancellationRequested(() => abort.abort());

    // Debounce: wait for a pause in typing before spending a model call.
    await this.delay(settings.debounceMs, abort.signal);
    if (abort.signal.aborted) return undefined;

    const { prefix, suffix } = truncateAroundCursor(fullPrefix, fullSuffix);
    const { system, user } = buildCompletionPrompt({
      filePath: vscode.workspace.asRelativePath(document.uri),
      languageId: document.languageId,
      prefix,
      suffix,
    });

    try {
      const config = await this.resolveConfig(settings);
      const client = await this.llmFactory.getClient(config);
      const complete = client.completeWithSystem?.bind(client);
      if (!complete) return undefined;

      const raw = await this.withTimeout(
        complete(system, user, { ...config, maxTokens: settings.maxTokens, temperature: 0.1 }, abort.signal),
        settings.timeoutMs,
        abort
      );
      if (abort.signal.aborted) return undefined;

      const text = extractCompletion(raw ?? "", fullPrefix);
      if (!text) return undefined;
      return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))];
    } catch (e: any) {
      if (!abort.signal.aborted) {
        this.log(`Autocomplete failed: ${e?.message ?? e}`);
      }
      return undefined;
    }
  }

  /** Use the dedicated autocomplete model when configured, else the extension default. */
  private async resolveConfig(settings: { modelOverride: string }): Promise<ModelConfig> {
    if (settings.modelOverride) {
      const colon = settings.modelOverride.indexOf(":");
      if (colon > 0) {
        return {
          provider: settings.modelOverride.slice(0, colon) as ModelConfig["provider"],
          modelId: settings.modelOverride.slice(colon + 1),
          temperature: 0.1,
          maxTokens: 256,
          costTier: "cheap",
        };
      }
    }
    if (this.configCache && Date.now() - this.configCache.at < 30_000) {
      return this.configCache.config;
    }
    const { config } = await this.modelRouter.resolveDefault();
    this.configCache = { config, at: Date.now() };
    return config;
  }

  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      this.debounceTimer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
    });
  }

  /** Reject (and abort the request) if the model outlives the autocomplete budget. */
  private withTimeout<T>(work: Promise<T>, ms: number, abort: AbortController): Promise<T> {
    let timer: NodeJS.Timeout;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`Autocomplete timed out after ${ms}ms`));
      }, ms);
    });
    return Promise.race([work, guard]).finally(() => clearTimeout(timer));
  }
}
