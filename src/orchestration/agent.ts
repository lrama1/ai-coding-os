import * as vscode from "vscode";
import { AgentConfig, AgentId, AgentInstance, AgentQuestion, CatalogAgentId, DiffEntry, FileCreation, ModelConfig, QuestionAnswer, QuestionChoice, TaskGraph } from "../shared/types";
import { formatAnswerForPrompt } from "./questionBroker";
import { ToolRouter } from "./toolRouter";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { AuditLog } from "./auditLog";
import { Guardrails } from "./guardrails";
import { AgentMessageBus } from "./agentMessageBus";
import { assembleContext } from "./contextAssembler";
import { loadConventions } from "./conventions";
import { buildFormatCorrection, diagnoseEditBlocks, summarizeEditBlocks } from "./editBlocks";
import { buildHistoryBlock } from "./historyBudget";
import { AGENT_TOOLS, createToolExecutor, TOOL_USE_RULES } from "./agentTools";
import { editorStateBoost, formatEditorState, hasEditorSignal } from "../context/editorState";
import { collectEditorState } from "../context/editorStateCollector";
import { RunCancellation, isRunCancelledError, raceWithCancellation } from "./cancellation";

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
  /** Shared run-level stop signal. Cancellation is cooperative and prevents retries. */
  cancellation?: RunCancellation;
  /**
   * Ask the user a clarifying question. Resolves with their answer, with
   * the agent's default if they defer or do not answer in time, and never
   * rejects — an unanswered question must not fail the node.
   *
   * Absent when questions are disabled, the run is over budget, or the
   * caller has no UI to ask through: agents MUST handle undefined by
   * proceeding with their own best judgement.
   */
  askUser?: (request: AskUserRequest) => Promise<QuestionAnswer>;
  /**
   * Ids of project decisions the user already settled on the setup form.
   * Agents must not re-ask these — the answers are already in the prompt.
   */
  settledDecisions?: Set<string>;
  /**
   * Conversation history — previous user prompts and agent responses.
   * Used to give the agent context when the user refers to something
   * from a previous turn (e.g. "I'm still getting the same error").
   */
  conversationHistory?: ConversationTurn[];
}

/** What an agent needs to supply to ask the user something. */
export interface AskUserRequest {
  question: string;
  /** Why the answer matters — shown under the question. */
  detail?: string;
  choices: QuestionChoice[];
  /** Accept a typed answer as well as the choices. Default true. */
  allowFreeform?: boolean;
  /**
   * What to assume when the user defers or does not answer. Required: a
   * question with no default can stall a run, which is never acceptable.
   */
  defaultAnswer: string;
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
    userPrompt: string,
    opts: { noHistory?: boolean } = {}
  ): Promise<string> {
    ctx.cancellation?.throwIfCancelled();
    const modelConfig = await this.resolveModel(ctx);
    const client = await ctx.llmFactory.getClient(modelConfig);
    ctx.onProgress?.("llm", `Calling ${modelConfig.provider}/${modelConfig.modelId}…`);
    // Prepend conversation history to the user prompt so the agent has
    // context from previous turns (e.g. "I'm still getting the same error").
    // Callers that are self-contained opt out: see `noHistory`.
    const fullUserPrompt = opts.noHistory ? userPrompt : this.buildPromptWithHistory(ctx, userPrompt);
    const fullSystemPrompt = await this.withProjectConventions(ctx, systemPrompt);
    try {
      // Use completeWithSystem when available so the system prompt is sent
      // as a separate system message (better instruction following)
      const signal = ctx.cancellation?.signal;
      const completion = client.completeWithSystem
        ? client.completeWithSystem(fullSystemPrompt, fullUserPrompt, modelConfig, signal)
        : client.complete(`${fullSystemPrompt}\n\n---\n\n${fullUserPrompt}`, modelConfig, undefined, signal);
      const result = await raceWithCancellation(completion, ctx.cancellation);
      ctx.audit.log("model", `LLM call succeeded for ${this.id} (${result.length} chars)`);
      return result;
    } catch (e: any) {
      if (isRunCancelledError(e)) throw e;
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
    ctx.cancellation?.throwIfCancelled();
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
        findUsages: (n, l) => ctx.tools.findUsages(n, l),
      },
      root,
      (name, detail) => ctx.onProgress?.("tool", `${name}: ${detail}`)
    );

    const fullUserPrompt = this.buildPromptWithHistory(ctx, userPrompt);
    // Conventions go last so their "the format required above" caveat covers
    // the tool rules as well as the agent's own instructions.
    const fullSystemPrompt = await this.withProjectConventions(
      ctx,
      `${systemPrompt}\n\n${TOOL_USE_RULES}`
    );
    ctx.onProgress?.("llm", `Calling ${modelConfig.provider}/${modelConfig.modelId}…`);

    try {
      const result = await raceWithCancellation(client.completeWithTools(
        fullSystemPrompt,
        fullUserPrompt,
        {
          tools: AGENT_TOOLS,
          execute,
          maxTurns,
          signal: ctx.cancellation?.signal,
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
      ), ctx.cancellation);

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
      if (isRunCancelledError(e)) throw e;
      // A provider rejecting the tool schema should not cost the user a whole
      // run. Retry once without tools; if that also fails, the error is real.
      ctx.audit.log("model", `Tool loop FAILED for ${this.id}: ${msg} — retrying without tools`);
      ctx.onProgress?.("llm", "Tool calling unavailable for this model; retrying without tools…");
      return this.complete(ctx, systemPrompt, userPrompt);
    }
  }

  /**
   * Call the LLM and parse edits out of the answer, retrying once with
   * format feedback if nothing could be parsed.
   *
   * A response that parses to zero edits currently bubbles up as "worker
   * proposed no file changes", which AgentHost treats as a failed *approach*
   * and re-runs with "identify two viable alternatives". That is the wrong
   * correction: the model usually understood the task perfectly and simply
   * wrapped its answer in a code fence or dropped a marker. Telling it what
   * it got wrong recovers the work for one cheap round-trip.
   */
  protected async completeExpectingEdits<T>(
    ctx: AgentRunContext,
    systemPrompt: string,
    userPrompt: string,
    parse: (text: string) => T[],
    opts: { useTools?: boolean; noHistory?: boolean } = {}
  ): Promise<{ text: string; parsed: T[] }> {
    const run = (prompt: string) =>
      opts.useTools === false
        ? this.complete(ctx, systemPrompt, prompt, { noHistory: opts.noHistory })
        : this.completeWithTools(ctx, systemPrompt, prompt);

    const text = await run(userPrompt);
    const parsed = parse(text);
    if (parsed.length > 0) return { text, parsed };

    const retryEnabled = vscode.workspace
      .getConfiguration("aiCodingOS.agents")
      .get<boolean>("retryOnFormatFailure", true);
    // An empty answer is a different failure — there is no format to correct.
    if (!retryEnabled || text.trim() === "") return { text, parsed };

    const problems = diagnoseEditBlocks(text);
    ctx.audit.log(
      "agent",
      `${this.id}: 0 edits parsed from ${text.length} chars (${problems.join("; ")}); retrying with format feedback`
    );
    ctx.onProgress?.("retrying", "Response was not in the expected edit format; asking again…");

    const retryText = await run(`${userPrompt}\n\n---\n\n${buildFormatCorrection(problems)}`);
    const retryParsed = parse(retryText);
    if (retryParsed.length > 0) {
      ctx.audit.log("agent", `${this.id}: format retry recovered ${retryParsed.length} edit(s)`);
      return { text: retryText, parsed: retryParsed };
    }

    ctx.audit.log(
      "agent",
      `${this.id}: format retry still produced 0 edits (${diagnoseEditBlocks(retryText).join("; ")})`
    );
    // Keep the original answer — it is the more informative of the two when
    // this surfaces to the user as a failure.
    return { text, parsed };
  }

  /**
   * Build the user prompt with conversation history prepended.
   *
   * History competes with file context for the same budget, so it gets its
   * own explicit allowance rather than an arbitrary turn count.
   */
  private buildPromptWithHistory(ctx: AgentRunContext, userPrompt: string): string {
    const history = ctx.conversationHistory;
    if (!history || history.length === 0) return userPrompt;

    const maxTokens = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.context").get<number>("historyMaxTokens", 6000)
    );
    const built = buildHistoryBlock(history, {
      maxTokens,
      // Earlier edit blocks describe files as they were before the edit was
      // applied. Replaying them invites the model to reuse stale SEARCH text.
      condense: (turn) => (turn.role === "assistant" ? summarizeEditBlocks(turn.content) : turn.content),
    });

    if (!built.text) return userPrompt;
    ctx.audit.log(
      "agent",
      `${this.id}: history ${built.includedTurns} turn(s) included, ${built.omittedTurns} omitted` +
        (built.truncatedTurns > 0 ? `, ${built.truncatedTurns} shortened` : "")
    );
    return `${built.text}\n\n---\n\n## Current request\n\n${userPrompt}`;
  }

  /**
   * Append the repository's own instruction file to the system prompt.
   *
   * A repo that ships AGENTS.md, CLAUDE.md or .cursorrules has already
   * written down its house rules. Not reading them is why generated code can
   * compile, pass review on its own terms, and still look nothing like the
   * surrounding codebase — wrong test framework, wrong error handling, wrong
   * folder. Cheap to read, and it applies to every agent.
   */
  private async withProjectConventions(ctx: AgentRunContext, systemPrompt: string): Promise<string> {
    const root = ctx.targetDir ?? this.workspaceRoot();
    if (!root) return systemPrompt;

    const maxTokens = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.context").get<number>("conventionsMaxTokens", 3000)
    );
    if (maxTokens === 0) return systemPrompt;

    try {
      const loaded = await loadConventions(
        root,
        {
          // Read directly rather than through ToolRouter: these are our own
          // metadata files, not an agent-requested read, and probing six
          // paths per call would bury the audit log in misses.
          readFile: async (absPath) => {
            try {
              const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(absPath));
              return Buffer.from(bytes).toString("utf8");
            } catch {
              return undefined;
            }
          },
        },
        { maxTokens }
      );
      if (!loaded.text) return systemPrompt;

      ctx.audit.log(
        "context",
        `${this.id}: applying project conventions from ${loaded.files
          .map((f) => f.path + (f.truncated ? " (shortened)" : ""))
          .join(", ")}`
      );
      return `${systemPrompt}\n\n---\n\n${loaded.text}`;
    } catch (e: any) {
      // Never let a convention file stop a run.
      ctx.audit.log("context", `${this.id}: could not read project conventions: ${e?.message ?? e}`);
      return systemPrompt;
    }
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

    // What the user is looking at is the strongest relevance signal there
    // is: "fix this" means the active file, not the semantically nearest
    // one. Feeds ranking as a boost and the prompt as an evidence section.
    // Scaffold runs into a separate targetDir get nothing — the open
    // editors belong to a different project there.
    const editorSignals = vscode.workspace
      .getConfiguration("aiCodingOS.context")
      .get<boolean>("editorSignals", true);
    const useEditorState = editorSignals && (!ctx.targetDir || ctx.targetDir === this.workspaceRoot());
    const editorState = useEditorState ? collectEditorState() : undefined;
    const editorBoost = editorState && hasEditorSignal(editorState) ? editorStateBoost(editorState) : undefined;

    const combinedBoost =
      opts?.boost && editorBoost
        ? (p: string) => opts.boost!(p) + editorBoost(p)
        : opts?.boost ?? editorBoost;

    const result = await assembleContext({
      prompt: ctx.prompt,
      root,
      budgetTokens,
      boost: combinedBoost,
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
        `${result.omittedFiles.length} omitted` +
        (editorBoost ? `; editor state included (active: ${editorState?.activeFile ?? "none"})` : "")
    );

    const editorSection = editorState && hasEditorSignal(editorState) ? formatEditorState(editorState) : "";
    return editorSection ? `${editorSection}\n\n---\n\n${result.text}` : result.text;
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

  /**
   * Ask the user a clarifying question and get prompt-ready text back.
   *
   * Returns "" when questions are unavailable (disabled, over budget, or no
   * UI), so the caller can always inline the result unconditionally and
   * proceed on its own judgement when nothing came back.
   *
   * The returned text LABELS a defaulted or timed-out answer as an
   * assumption rather than presenting it as the user's decision — an agent
   * must never report a choice the user did not make.
   */
  protected async askUserForPromptText(ctx: AgentRunContext, request: AskUserRequest): Promise<string> {
    if (!ctx.askUser) return "";
    try {
      const answer = await ctx.askUser(request);
      const question: AgentQuestion = {
        id: answer.questionId,
        runId: "",
        askedBy: ctx.instance?.displayName ?? ctx.selfId,
        question: request.question,
        choices: request.choices,
        allowFreeform: request.allowFreeform !== false,
        defaultAnswer: request.defaultAnswer,
        askedAt: Date.now(),
      };
      return `${formatAnswerForPrompt(question, answer)}\n\n`;
    } catch (e: any) {
      // Asking must never fail a node.
      ctx.audit.log("agent", `Question failed for ${this.id} (${e?.message ?? e}); proceeding without an answer`);
      return "";
    }
  }
}
