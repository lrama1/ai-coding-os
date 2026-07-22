import { AgentConfig, AgentId, AgentInstance, CatalogAgentId, DiffEntry, FileCreation, ModelConfig, TaskGraph } from "../shared/types";
import { ToolRouter } from "./toolRouter";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { AuditLog } from "./auditLog";
import { Guardrails } from "./guardrails";
import { AgentMessageBus } from "./agentMessageBus";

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

  /** Resolve the model config and call the LLM with a system+user prompt. */
  protected async complete(
    ctx: AgentRunContext,
    systemPrompt: string,
    userPrompt: string
  ): Promise<string> {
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
