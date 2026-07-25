import * as vscode from "vscode";
import { AgentConfig, AgentId, AgentInstance, CatalogAgentId, DiffEntry, FileCreation, ModelConfig, TaskGraph } from "../shared/types";
import { ToolRouter } from "./toolRouter";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { AuditLog } from "./auditLog";
import { Guardrails } from "./guardrails";
import { AgentMessageBus } from "./agentMessageBus";
import { assembleContext } from "./contextAssembler";
import { AGENT_TOOLS, createToolExecutor, TOOL_USE_RULES } from "./agentTools";

/**
 * AgentRunContext — everything an agent needs to execute a single task.
 * Passed to Agent.run() by the AgentHost.
 */
export interface AgentRunContext {
  prompt: string;
  config: AgentConfig;
  tools: ToolRouter;
  llmFactory: LlmClientFactory;
  modelRouter: ModelRouter;
  guardrails: Guardrails;
  audit: AuditLog;
  modelOverride?: ModelConfig;
  onProgress?: (phase: string, message: string) => void;
  /** Other agents can be invoked as sub-tasks. */
  delegate?: (agentId: AgentId, prompt: string) => Promise<string>;
  /** Peer-to-peer message bus for agent collaboration. */
  bus: AgentMessageBus;
  /** This agent's id (for posting/reading messages). */
  selfId: AgentId;
  /**
   * Target directory for file creation (scaffold agent).
   * When set, file paths are resolved relative to this directory instead
   * of the workspace root. Set by the Scaffold agent after the user picks
   * a folder via the VS Code folder picker.
   */
  targetDir?: string;
  /** Public role that initiated this worker. */
  roleId?: CatalogAgentId;
  /** Runtime scoped identity for this task graph node. */
  instance?: AgentInstance;
  /**
   * Conversation history — previous user prompts and agent responses.
   * Used to give the agent context when the user refers to something
   * from a previous turn (e.g. "I'm still getting the same error").
   */
  conversationHistory?: ConversationTurn[];
}

/** A single turn in the conversation history. */
export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
  /** Which agent produced this response (for assistant turns). */
  agentId?: string;
  /** Timestamp of the turn. */
  timestamp?: number;
}

/**
 * AgentRunResult — what an agent returns.
 */
export interface AgentRunResult {
  text: string;
  diffs?: DiffEntry[];
  /** New files to create (used by the Scaffold agent). */
  files?: FileCreation[];
  taskGraph?: TaskGraph;
  /** Next agent to run, if the agent wants to hand off. */
  nextAgent?: AgentId;
  nextPrompt?: string;
}

/**
 * Agent — base class for all agents.
 *
 * Subclasses implement run() with their specific logic. The base provides
 * a helper for resolving the model and calling the LLM.
 */
export abstract class Agent {
  abstract readonly id: AgentId;

  abstract run(ctx: AgentRunContext): Promise<AgentRunResult>;

  /** Resolve the effective model and log which one was chosen. */
  private async resolveModel(ctx: AgentRunContext): Promise<ModelConfig> {
    const { config: modelConfig, source } = await ctx.modelRouter.resolve(
      ctx.config.modelConfig,
      ctx.modelOverride,
      { modelPinned: ctx.config.modelPinned }
    );
    // Log both configured and effective model when an override is active
    const configured = ctx.config.modelConfig;
    const isOverridden = configured.provider !== modelConfig.provider || configured.modelId !== modelConfig.modelId;
    if (isOverridden) {
      ctx.audit.log("model", `Using ${modelConfig.provider}/${modelConfig.modelId} for ${this.id} (configured: ${configured.provider}/${configured.modelId}, overridden by ${source})`);
    } else {
      ctx.audit.log("model", `Using ${modelConfig.provider}/${modelConfig.modelId} for ${this.id}`);
    }
    return modelConfig;
  }

  /** Resolve the model config and call the LLM with a system+user prompt. */
  protected async complete(
    ctx: AgentRunContext,
    systemPrompt: string,
    userPrompt: string
  ): Promise<string> {
    const modelConfig = await this.resolveModel(ctx);
    const client = await ctx.llmFactory.getClient(modelConfig);
    ctx.onProgress?.("llm", `Calling ${modelConfig.provider}/${modelConfig.modelId}…`);
    // Prepend conversation history to the user prompt so the agent has
    // context from previous turns (e.g. "I'm still getting the same error")
    const fullUserPrompt = this.buildPromptWithHistory(ctx, userPrompt);
    try {
      // Use completeWithSystem when available so the system prompt is sent
      // as a separate system message (better instruction following)
      const result = client.completeWithSystem
        ? await client.completeWithSystem(systemPrompt, fullUserPrompt, modelConfig)
        : await client.complete(`${systemPrompt}\n\n---\n\n${fullUserPrompt}`, modelConfig);
      ctx.audit.log("model", `LLM call succeeded for ${this.id} (${result.length} chars)`);
      return result;
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      ctx.audit.log("model", `LLM call FAILED for ${this.id}: ${msg}`);
      throw new Error(`LLM call failed for agent "${this.id}": ${msg}`);
    }
  }

  /**
   * Call the LLM with workspace tools available.
   *
   * The model can read files, list directories, and search the index
   * mid-generation instead of working only from the context it was handed.
   * That is the difference between guessing at existing code and looking at
   * it — and a SEARCH block built from a guess gets rejected.
   *
   * Falls back to a plain completion when the provider or host has no tool
   * support, so behaviour degrades rather than breaking.
   */
  protected async completeWithTools(
    ctx: AgentRunContext,
    systemPrompt: string,
    userPrompt: string
  ): Promise<string> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.tools");
    if (!cfg.get<boolean>("enabled", true)) {
      return this.complete(ctx, systemPrompt, userPrompt);
    }

    const modelConfig = await this.resolveModel(ctx);
    const client = await ctx.llmFactory.getClient(modelConfig);
    if (!client.completeWithTools || client.supportsTools?.() === false) {
      ctx.audit.log("model", `Tool loop unavailable for ${modelConfig.provider}; using single-shot completion`);
      return this.complete(ctx, systemPrompt, userPrompt);
    }

    const maxTurns = Math.max(2, Math.min(cfg.get<number>("maxTurns", 25), 50));
    const root = ctx.targetDir ?? this.workspaceRoot();
    const execute = createToolExecutor(
      {
        readFile: (f) => ctx.tools.readFile(f),
        listFiles: (d) => ctx.tools.listFiles(d),
        searchSemantic: (q, k) => ctx.tools.searchSemantic(q, k),
        searchSymbols: (n, l) => ctx.tools.searchSymbols(n, l),
      },
      root,
      (name, detail) => ctx.onProgress?.("tool", `${name}: ${detail}`)
    );

    const fullUserPrompt = this.buildPromptWithHistory(ctx, userPrompt);
    ctx.onProgress?.("llm", `Calling ${modelConfig.provider}/${modelConfig.modelId}…`);

    try {
      const result = await client.completeWithTools(
        `${systemPrompt}\n\n${TOOL_USE_RULES}`,
        fullUserPrompt,
        {
          tools: AGENT_TOOLS,
          execute,
          maxTurns,
          onTurn: ({ turn, calls }) => {
            if (calls.length > 0) {
              ctx.audit.log(
                "agent",
                `${this.id} turn ${turn}: ${calls.map((c) => c.name).join(", ")}`
              );
            }
          },
        },
        modelConfig
      );

      ctx.audit.log(
        "model",
        `LLM call succeeded for ${this.id} (${result.text.length} chars, ${result.turns} turn(s), ` +
          `${result.toolCalls} tool call(s)${result.exhausted ? ", turn limit reached" : ""})`
      );
      if (result.exhausted) {
        ctx.audit.log(
          "guardrail",
          `${this.id} hit the ${maxTurns}-turn tool limit; the answer may be incomplete`
        );
      }
      return result.text;
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      // A provider rejecting the tool schema should not cost the user a whole
      // run. Retry once without tools; if that also fails, the error is real.
      ctx.audit.log("model", `Tool loop FAILED for ${this.id}: ${msg} — retrying without tools`);
      ctx.onProgress?.("llm", "Tool calling unavailable for this model; retrying without tools…");
      return this.complete(ctx, systemPrompt, userPrompt);
    }
  }

  /**
   * Build the user prompt with conversation history prepended.
   * Only includes the last 6 turns to avoid exceeding context limits.
   */
  private buildPromptWithHistory(ctx: AgentRunContext, userPrompt: string): string {
    const history = ctx.conversationHistory;
    if (!history || history.length === 0) return userPrompt;
    // Take the last 6 turns (3 user + 3 assistant typically)
    const recent = history.slice(-6);
    const historyText = recent
      .map((turn) => {
        const role = turn.role === "user" ? "User" : (turn.agentId ?? "Assistant");
        // Truncate long responses to keep the prompt manageable
        const content = turn.content.length > 2000
          ? turn.content.slice(0, 2000) + "…(truncated)"
          : turn.content;
        return `[${role}]: ${content}`;
      })
      .join("\n\n");
    return `## Conversation history (previous turns)\n\n${historyText}\n\n---\n\n## Current request\n\n${userPrompt}`;
  }

  // ─── Peer-to-peer communication helpers ───

  /**
   * Gather relevant file context for this agent.
   *
   * Ranks files by semantic relevance to the prompt and fills a token budget
   * with whole files. Replaces the old "first N files, truncated at 2 KB"
   * approach, which selected files in directory order and cut most of them
   * mid-function.
   */
  protected async gatherRelevantContext(
    ctx: AgentRunContext,
    opts?: { boost?: (filePath: string) => number }
  ): Promise<string> {
    const root = ctx.targetDir ?? this.workspaceRoot();
    if (!root) return "(No workspace or target directory is available.)";

    const budgetTokens = Math.max(
      2000,
      vscode.workspace.getConfiguration("aiCodingOS.context").get<number>("maxTokens", 48000)
    );

    const result = await assembleContext({
      prompt: ctx.prompt,
      root,
      budgetTokens,
      boost: opts?.boost,
      source: {
        listFiles: (r) => ctx.tools.listFiles(r),
        readFile: (f) => ctx.tools.readFile(f),
        searchSemantic: (q, k) => ctx.tools.searchSemantic(q, k),
        searchSymbols: (n, l) => ctx.tools.searchSymbols(n, l),
      },
    });

    ctx.audit.log(
      "context",
      `${this.id}: ${result.includedFiles.length} file(s) in full (~${result.estimatedTokens} tokens), ` +
        `${result.omittedFiles.length} omitted`
    );
    return result.text;
  }

  /** First workspace folder path, if a workspace is open. */
  protected workspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  /** Broadcast a message to all agents. */
  protected broadcast(ctx: AgentRunContext, kind: import("./agentMessageBus").AgentMessage["kind"], text: string, opts?: { nodeId?: string; filePath?: string; line?: number }): void {
    ctx.bus.post(ctx.selfId, "all", kind, text, { ...opts, fromInstanceId: ctx.instance?.instanceId });
  }

  /** Send a message to a specific agent. */
  protected tell(ctx: AgentRunContext, to: AgentId, kind: import("./agentMessageBus").AgentMessage["kind"], text: string, opts?: { nodeId?: string; filePath?: string; line?: number }): void {
    ctx.bus.post(ctx.selfId, to, kind, text, { ...opts, fromInstanceId: ctx.instance?.instanceId });
  }

  /**
   * Ask another agent a question and wait for their answer.
   * Uses the delegate mechanism to invoke the target agent, then posts
   * the answer back to the bus so other agents can see it.
   */
  protected async ask(ctx: AgentRunContext, to: AgentId, question: string, opts?: { nodeId?: string }): Promise<string> {
    ctx.bus.post(ctx.selfId, to, "question", question, opts);
    if (!ctx.delegate) return "";
    const answer = await ctx.delegate(to, question);
    ctx.bus.post(to, ctx.selfId, "answer", answer, opts);
    return answer;
  }

  /** Read messages addressed to this agent (or "all") since a timestamp. */
  protected readMessages(ctx: AgentRunContext, since?: number): import("./agentMessageBus").AgentMessage[] {
    return ctx.instance
      ? ctx.bus.getMessagesForInstance(ctx.instance.instanceId, ctx.selfId, since)
      : ctx.bus.getMessages(ctx.selfId, since);
  }

  /**
   * Build a summary of peer messages to inject into the LLM prompt.
   * This lets the agent see what its teammates have said/done.
   */
  protected formatPeerMessages(ctx: AgentRunContext, since?: number): string {
    const msgs = this.readMessages(ctx, since).filter(
      (m) => m.from !== ctx.selfId || m.fromInstanceId !== ctx.instance?.instanceId
    );
    if (msgs.length === 0) return "";
    const lines = msgs.map((m) => `[${m.fromInstanceId ?? m.from} → ${m.toInstanceId ?? m.to}] ${m.kind}: ${m.text}`);
    return `## Peer agent messages\n${lines.join("\n")}\n\n---\n\n`;
  }
}
