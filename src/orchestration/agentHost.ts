import * as vscode from "vscode";
import * as path from "path";
import { AgentConfig, AgentId, AgentInstance, AgentQuestion, CatalogAgentDefinition, CatalogAgentId, TaskGraph, TaskGraphNode, DiffEntry, FileCreation, ModelConfig, WorkerAgentId } from "../shared/types";
import { DEFAULT_AGENTS } from "../shared/defaultAgents";
import { listCatalogAgents } from "../shared/agentCatalog";
import { IndexService } from "../indexing/indexService";
import { ContextManager } from "../context/contextManager";
import { ModelRouter } from "../llm/modelRouter";
import { LlmClientFactory } from "../llm/llmClient";
import { Guardrails } from "./guardrails";
import { AuditLog } from "./auditLog";
import { TaskGraphExecutor } from "./taskGraphExecutor";
import { ToolRouter } from "./toolRouter";
import { AgentMessageBus } from "./agentMessageBus";
import { PermissionStore } from "./permissionStore";
import { Agent, AgentRunContext, AgentRunResult, ConversationTurn } from "./agent";
import { buildRecoveryGuidance } from "./recoveryGuidance";
import { collectDiagnostics } from "../execution/diagnosticsCollector";
import { buildDiagnosticsReport, buildRepairPrompt } from "../execution/diagnosticsReport";
import { shadowTypecheck, formatShadowDiagnostics, ShadowDiagnostic } from "../execution/shadowTypecheck";
import { projectDiffs, collectImportNeighbours, newDiagnostics, ProjectedFile } from "./stagedProjection";
import { SiblingScopes, classifyProposedPath, planWriteScopes } from "./scopePolicy";
import { buildSetupSteps, formatStepsMarkdown } from "./nextSteps";
import { ArchitectAgent } from "./agents/architectAgent";
import { RefactorAgent } from "./agents/refactorAgent";
import { TestAgent } from "./agents/testAgent";
import { DebuggerAgent } from "./agents/debuggerAgent";
import { StyleAgent } from "./agents/styleAgent";
import { NavigationAgent } from "./agents/navigationAgent";
import { InlineAgent } from "./agents/inlineAgent";
import { ScaffoldAgent } from "./agents/scaffoldAgent";
import { VerifierAgent } from "./agents/verifierAgent";
import { ReviewerAgent } from "./agents/reviewerAgent";
import { RunCancellation, childCancellation, isRunCancelledError } from "./cancellation";
import { resetForRetry } from "./taskGraphExecutor";
import { PersistedContinuation, PersistedRetryableRun } from "./runStatePersistence";
import { PromptIntent, classifyIntent } from "./intentRouter";
import { inferTargetDirFromPrompt } from "./targetResolver";
import { ProjectSetupPanel } from "../ui/projectSetupPanel";
import { QuestionBroker } from "./questionBroker";
import { formatDecisionsForPrompt, openDecisions } from "./projectDecisions";

interface PendingApprovalContinuation {
  runId: string;
  prompt: string;
  targetDir?: string;
  conversationHistory?: ConversationTurn[];
  originalResult: string;
  diffs?: DiffEntry[];
  files?: FileCreation[];
  taskGraph?: TaskGraph;
}

/**
 * AgentHost — owns agent configs, dispatches prompts to agents,
 * and coordinates the multi-agent execution flow.
 *
 * Pipeline:
 *   1. Architect agent decomposes the prompt into a TaskGraph
 *   2. TaskGraphExecutor schedules nodes (respecting dependsOn)
 *   3. Each node is dispatched to its target agent
 *   4. Diffs from Refactor/Test/Style agents are collected
 *   5. Guardrails validate the combined diff set
 *   6. User approves; changes applied; rollback snapshot created
 */
export class AgentHost implements vscode.Disposable {
  private agents = new Map<AgentId, AgentConfig>();
  private readonly agentImpls = new Map<AgentId, Agent>();
  private readonly executor = new TaskGraphExecutor();
  private readonly emitter = new vscode.EventEmitter<AgentConfig[]>();
  readonly onAgentsChange = this.emitter.event;

  /** Emitted when a task graph is produced (for the UI). */
  private readonly graphEmitter = new vscode.EventEmitter<{ runId: string; graph: TaskGraph }>();
  readonly onTaskGraph = this.graphEmitter.event;

  /** Emitted when a node's status changes (for the flow graph UI). */
  private readonly nodeUpdateEmitter = new vscode.EventEmitter<{ runId: string; node: TaskGraphNode }>();
  readonly onNodeUpdate = this.nodeUpdateEmitter.event;

  /** Emitted when a message bus is created for a run (for the UI to show agent conversation). */
  private readonly busEmitter = new vscode.EventEmitter<{ runId: string; bus: AgentMessageBus }>();
  readonly onMessageBus = this.busEmitter.event;

  /** Emitted when a run's stack-aware setup steps are derived (for the Flow Graph panel). */
  private readonly setupStepsEmitter = new vscode.EventEmitter<{ runId: string; steps: string[] }>();
  readonly onSetupSteps = this.setupStepsEmitter.event;

  /**
   * Outstanding follow-up questions. Parallel workers can ask at once, so
   * this is a collection the UI renders as stacked cards — never a modal,
   * which would hide one question behind another.
   */
  readonly questions = new QuestionBroker();
  private readonly questionsEmitter = new vscode.EventEmitter<AgentQuestion[]>();
  readonly onQuestionsChange = this.questionsEmitter.event;
  /**
   * Decision ids already answered on the setup form, per run. The Architect
   * consults this so a choice made on the form is never asked again — being
   * asked something you just answered is the fastest way to make the feature
   * feel broken.
   */
  private readonly settledDecisions = new Map<string, Set<string>>();

  /** The target directory from the last scaffold run (for approval flow). */
  private lastTargetDir: string | undefined;
  private readonly permissions = new PermissionStore();
  /** Run state retained between diff proposal and explicit user approval. */
  private pendingApprovalContinuation: PendingApprovalContinuation | undefined;
  /**
   * A generated project waiting to be offered to the user — deferred until
   * the run is COMPLETELY finished. The pipeline "completing" is not that
   * moment: approval, post-approval verification, and healing all happen
   * after it, and an open-project prompt racing a healing loop invites the
   * user to reload the window out from under a running repair.
   */
  private pendingProjectOffer: string | undefined;
  /** Active run signals, keyed by the client-supplied run id. */
  private readonly cancellations = new Map<string, RunCancellation>();
  /**
   * Finished pipeline runs that can be re-entered at a failed node.
   * Holds the graph (with per-node outputs) and enough request context to
   * rebuild worker prompts — retrying re-runs only the failed subtree.
   */
  private readonly retryableRuns = new Map<
    string,
    { prompt: string; conversationHistory?: ConversationTurn[]; targetDir?: string; taskGraph: TaskGraph }
  >();
  /**
   * Called whenever resumable state (paused approval, retryable runs)
   * changes, so the host can persist it across extension-host reloads.
   * Wired by extension activation; a no-op until then.
   */
  private persistHook: (() => void) | undefined;

  setPersistHook(hook: () => void): void {
    this.persistHook = hook;
  }

  /** Resumable state for persistence. */
  getPersistableState(): {
    pendingApprovalContinuation?: PersistedContinuation;
    retryableRuns: PersistedRetryableRun[];
    lastTargetDir?: string;
  } {
    return {
      pendingApprovalContinuation: this.pendingApprovalContinuation,
      retryableRuns: [...this.retryableRuns.entries()].map(([runId, s]) => ({ runId, ...s })),
      lastTargetDir: this.lastTargetDir,
    };
  }

  /** Restore resumable state after an extension-host reload. */
  restorePersistedState(state: {
    pendingApprovalContinuation?: PersistedContinuation;
    retryableRuns: PersistedRetryableRun[];
  }): void {
    if (state.pendingApprovalContinuation && !this.pendingApprovalContinuation) {
      this.pendingApprovalContinuation = state.pendingApprovalContinuation;
      this.audit.log("agent", `Restored a run paused for approval (${state.pendingApprovalContinuation.runId}) from before the reload`);
    }
    for (const run of state.retryableRuns) {
      if (!this.retryableRuns.has(run.runId)) {
        const { runId, ...rest } = run;
        this.retryableRuns.set(runId, rest);
      }
    }
    if (state.retryableRuns.length > 0) {
      this.audit.log("agent", `Restored ${state.retryableRuns.length} retryable run(s) from before the reload`);
    }
  }

  /** Whether a restored approval continuation is waiting to be resumed. */
  hasPendingApproval(): boolean {
    return !!this.pendingApprovalContinuation;
  }

  /** The diffs of the pending continuation (for re-presenting approval after a reload). */
  getPendingApprovalDiffs(): DiffEntry[] {
    return this.pendingApprovalContinuation?.diffs?.filter((d) => !d.approved) ?? [];
  }

  /** Drop a restored continuation the user chose not to resume. */
  discardPendingApproval(): void {
    this.pendingApprovalContinuation = undefined;
    this.persistHook?.();
  }

  /** Current task graph nodes (for live UI updates). */
  private currentNodes: TaskGraphNode[] = [];

  /** Get the current task graph nodes (for UI polling). */
  getCurrentNodes(): TaskGraphNode[] {
    return this.currentNodes;
  }

  /** Get the target directory from the last scaffold run. */
  getLastTargetDir(): string | undefined {
    return this.lastTargetDir;
  }

  /**
   * Build the `askUser` capability for one worker, or undefined when it may
   * not ask: questions disabled, or the run has spent its budget. An agent
   * that cannot ask proceeds on its own judgement, so the budget degrades
   * quality slightly rather than failing anything.
   *
   * `guard` is the node's pausable deadline — waiting for a human must not
   * count against the node's timeout, or asking would kill the asker.
   */
  private buildAskUser(
    runId: string,
    instance: AgentInstance | undefined,
    guard?: { pause: () => void; resume: () => void },
    onProgress?: (phase: string, message: string) => void
  ): AgentRunContext["askUser"] {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.agents");
    if (!cfg.get<boolean>("allowQuestions", true)) return undefined;
    const maxQuestions = Math.max(0, cfg.get<number>("maxQuestionsPerRun", 3));
    if (maxQuestions === 0) return undefined;
    const answerTimeoutMs = Math.max(0, cfg.get<number>("questionTimeoutMs", 300000));

    return async (request) => {
      // Budget is checked at ask time, not capability-build time: parallel
      // workers share one allowance.
      if (this.questions.askedCount(runId) >= maxQuestions) {
        this.audit.log(
          "agent",
          `Question budget spent (${maxQuestions}) — ${instance?.displayName ?? "worker"} proceeding with its default`
        );
        return { questionId: "", value: request.defaultAnswer, source: "default" };
      }
      const question: AgentQuestion = {
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        runId,
        nodeId: instance?.nodeId,
        askedBy: instance?.displayName ?? "AI Coding OS",
        question: request.question,
        detail: request.detail,
        choices: request.choices,
        allowFreeform: request.allowFreeform !== false,
        defaultAnswer: request.defaultAnswer,
        askedAt: Date.now(),
        expiresAt: answerTimeoutMs > 0 ? Date.now() + answerTimeoutMs : undefined,
      };
      // Show the node as waiting and stop its clock while the human thinks.
      const node = instance?.nodeId ? this.currentNodes.find((n) => n.id === instance.nodeId) : undefined;
      if (node) {
        node.status = "waiting";
        node.logs.push(`waiting for an answer: ${request.question}`);
        this.nodeUpdateEmitter.fire({ runId, node });
      }
      guard?.pause();
      onProgress?.("waiting", `${question.askedBy} needs a decision — answer in the AI Coding OS panel`);
      this.audit.log("agent", `${question.askedBy} asked: ${request.question}`);
      try {
        const answer = await this.questions.ask(question, { timeoutMs: answerTimeoutMs });
        this.audit.log("agent", `Answer (${answer.source}) for "${request.question}": ${answer.value.slice(0, 200)}`);
        return answer;
      } finally {
        guard?.resume();
        if (node && node.status === "waiting") {
          node.status = "running";
          this.nodeUpdateEmitter.fire({ runId, node });
        }
      }
    };
  }

  /** Deliver a user's answer to a waiting agent. */
  answerQuestion(questionId: string, value: string): boolean {
    return this.questions.answer(questionId, value, "user");
  }

  /** The user asked the agent to decide for itself. */
  deferQuestion(questionId: string): boolean {
    return this.questions.useDefault(questionId);
  }

  /** Every unanswered question, for the UI. */
  pendingQuestions(): AgentQuestion[] {
    return this.questions.list();
  }

  /** Whether a finished run retains enough state to retry a failed node. */
  canRetry(runId: string, nodeId: string): boolean {
    const state = this.retryableRuns.get(runId);
    const node = state?.taskGraph.nodes.find((n) => n.id === nodeId);
    return !!node && (node.status === "failed" || node.status === "skipped");
  }

  /**
   * Re-run a failed node (and its failed/skipped descendants) without
   * re-paying for the nodes that already succeeded. Completed nodes keep
   * their outputs, which are replayed into downstream prompts exactly as
   * they were on the first pass.
   */
  async retryFromNode(
    runId: string,
    nodeId: string,
    onProgress?: (phase: string, message: string) => void
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    const state = this.retryableRuns.get(runId);
    if (!state) throw new Error("This run can no longer be retried — its state is not retained.");
    const graph = state.taskGraph;
    const resetIds = resetForRetry(graph, nodeId);
    if (resetIds.length === 0) {
      throw new Error(`Node ${nodeId} is not in a retryable state (only failed or skipped nodes can be retried).`);
    }
    this.audit.log("agent", `Retrying run ${runId} from node ${nodeId} (${resetIds.length} node(s) reset)`);
    for (const node of graph.nodes) {
      if (resetIds.includes(node.id)) this.nodeUpdateEmitter.fire({ runId, node });
    }

    const cancellation = new RunCancellation();
    this.cancellations.set(runId, cancellation);
    const bus = new AgentMessageBus(this.audit);
    this.busEmitter.fire({ runId, bus });
    try {
      return await this.executeGraphAndSummarize(
        {
          runId,
          prompt: state.prompt,
          onProgress,
          conversationHistory: state.conversationHistory,
          targetDir: state.targetDir,
          cancellation,
        },
        graph,
        bus
      );
    } catch (error: any) {
      if (isRunCancelledError(error)) {
        return { result: "Run cancelled by user.", taskGraph: graph };
      }
      throw error;
    } finally {
      this.cancellations.delete(runId);
      bus.dispose();
    }
  }

  /** Request a safe, cooperative stop for a specific prompt run. */
  cancelRun(runId: string): boolean {
    const cancellation = this.cancellations.get(runId);
    if (!cancellation || cancellation.cancelled) return false;
    cancellation.cancel();
    // Outstanding questions must be settled, not abandoned: an agent awaiting
    // an answer would otherwise hang on a promise nobody will ever resolve.
    this.questions.cancelRun(runId);
    this.settledDecisions.delete(runId);
    if (this.pendingApprovalContinuation?.runId === runId) {
      this.pendingApprovalContinuation = undefined;
      this.persistHook?.();
    }
    this.pendingProjectOffer = undefined;
    this.audit.log("agent", `Run ${runId} cancelled by user.`);
    return true;
  }

  constructor(
    private ctx: vscode.ExtensionContext,
    private indexService: IndexService,
    private contextManager: ContextManager,
    private modelRouter: ModelRouter,
    private llmFactory: LlmClientFactory,
    private guardrails: Guardrails,
    private audit: AuditLog
  ) {
    this.executor.setAuditLog(audit);
    // Republish broker changes as a VS Code event so the UI layers stay
    // free of the broker's internals.
    this.questions.onChange((questions) => this.questionsEmitter.fire(questions));
    this.lastTargetDir = this.ctx.workspaceState.get<string>("aiCodingOS.lastTargetDir");
    for (const [id, cfg] of Object.entries(DEFAULT_AGENTS)) {
      this.agents.set(id as AgentId, cfg);
    }
    // Register agent implementations
    this.registerAgent(new ArchitectAgent());
    this.registerAgent(new RefactorAgent());
    this.registerAgent(new TestAgent());
    this.registerAgent(new DebuggerAgent());
    this.registerAgent(new StyleAgent());
    this.registerAgent(new NavigationAgent());
    this.registerAgent(new InlineAgent());
    this.registerAgent(new ScaffoldAgent());
    this.registerAgent(new VerifierAgent());
    this.registerAgent(new ReviewerAgent());
    this.load();
  }

  private registerAgent(impl: Agent): void {
    this.agentImpls.set(impl.id, impl);
  }

  list(): AgentConfig[] {
    return Array.from(this.agents.values());
  }

  listRoles(): CatalogAgentDefinition[] {
    return listCatalogAgents();
  }

  get(id: AgentId): AgentConfig | undefined {
    return this.agents.get(id);
  }

  save(agent: AgentConfig): void {
    this.agents.set(agent.id as AgentId, agent);
    this.persist();
    this.emitter.fire(this.list());
  }

  /**
   * Run a prompt through the multi-agent pipeline.
   */
  async runPrompt(opts: {
    runId?: string;
    prompt: string;
    agentId?: CatalogAgentId;
    modelOverride?: ModelConfig;
    onProgress?: (phase: string, message: string) => void;
    conversationHistory?: ConversationTurn[];
  }): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    const runId = opts.runId ?? `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const cancellation = new RunCancellation();
    this.cancellations.set(runId, cancellation);
    const roleId = opts.agentId ?? "auto";
    const initialGraph = this.createPromptGraph(runId, opts.prompt, roleId);
    this.currentNodes = initialGraph.nodes;
    this.graphEmitter.fire({ runId, graph: initialGraph });
    let result: { result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string };
    try {
      cancellation.throwIfCancelled();
      // What kind of work is this? The regex fast path answers the obvious
      // cases for free; one small model call answers the rest. A question
      // must not get a task graph and a verifier, and a pasted stack trace
      // deserves the debugger, not a generic plan.
      let intent: PromptIntent | undefined;
      if (roleId === "auto" || roleId === "software-engineer") {
        intent = await this.classifyPromptIntent(opts, cancellation);
      }
      cancellation.throwIfCancelled();
      let targetDir: string | undefined;
      // The regex is a FALLBACK for when classification is disabled or
      // failed — never an override. A pasted pip/npm error mentioning the
      // original request ("the app you built…", "Failed to build …
      // packages") matches the regex easily, and OR-ing it in used to send
      // a debug prompt to the new-project folder picker.
      const wantsNewProject =
        intent === "new-project" || (intent === undefined && this.isExplicitNewProjectRequest(opts.prompt));
      if ((roleId === "auto" || roleId === "software-engineer") && wantsNewProject) {
        const setup = await this.promptForNewProjectTarget(opts.prompt);
        cancellation.throwIfCancelled();
        if (!setup) {
          this.finishPromptGraph(runId, initialGraph, "skipped", "New project creation cancelled.");
          this.cancellations.delete(runId);
          return { result: "New project creation cancelled — no target folder was selected.", taskGraph: initialGraph };
        }
        targetDir = setup.targetDir;
        // Requirements typed into the setup form are part of the request:
        // fold them in before planning so the architect and every worker
        // sees them, rather than discovering them in a later remediation.
        if (setup.additionalRequirements) {
          opts = {
            ...opts,
            prompt: `${opts.prompt}\n\n## Additional requirements\n${setup.additionalRequirements}`,
          };
          this.audit.log("agent", `Setup form added ${setup.additionalRequirements.length} chars of extra requirements`);
        }
        // Decisions chosen on the form are prepended as settled fact, and
        // recorded so the Architect does not ask about them again mid-run.
        const decisionText = formatDecisionsForPrompt(setup.decisions ?? {});
        if (decisionText) {
          opts = { ...opts, prompt: `${decisionText}${opts.prompt}` };
          this.settledDecisions.set(runId, new Set(Object.keys(setup.decisions ?? {})));
          this.audit.log(
            "agent",
            `Setup form settled: ${Object.entries(setup.decisions ?? {}).map(([k, v]) => `${k}=${v}`).join(", ")}`
          );
        }
        this.rememberTargetDir(targetDir);
        this.audit.log("agent", `New project target selected before planning: ${targetDir}`);
      } else if (
        (roleId === "auto" || roleId === "software-engineer") &&
        this.lastTargetDir &&
        require("fs").existsSync(this.lastTargetDir) &&
        opts.conversationHistory?.some((turn) => turn.content.includes(this.lastTargetDir!))
      ) {
        targetDir = this.lastTargetDir;
        this.audit.log("agent", `Using last generated project as follow-up target: ${targetDir}`);
      } else if (roleId === "auto" || roleId === "software-engineer") {
        // A pasted error trace names its files with absolute paths — the
        // strongest available signal for WHICH project the user means.
        // Without this, a fresh conversation about a generated project
        // resolved no target and agents answered from the open workspace
        // ("the accessible workspace is X, not Y").
        const fs = require("fs") as typeof import("fs");
        const inferred = inferTargetDirFromPrompt(
          opts.prompt,
          {
            exists: (p) => fs.existsSync(p),
            isDirectory: (p) => {
              try {
                return fs.statSync(p).isDirectory();
              } catch {
                return false;
              }
            },
            // Lets a .NET root be recognised by *.csproj, whose name varies.
            listDir: (p) => {
              try {
                return fs.readdirSync(p);
              } catch {
                return [];
              }
            },
          },
          {
            preferredRoot: this.lastTargetDir,
            workspaceRoots: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
          }
        );
        if (inferred) {
          targetDir = inferred;
          this.rememberTargetDir(inferred);
          this.audit.log("agent", `Target project inferred from paths in the prompt: ${inferred}`);
          opts.onProgress?.("routing", `Working against ${inferred}`);
        }
      }
      switch (roleId) {
        case "auto":
          if (intent === "question") {
            // Read-only answer: no task graph, no workers, no verifier.
            result = await this.runSingleAgent("navigation", { ...opts, roleId: "architect", targetDir, cancellation });
          } else if (intent === "debug") {
            // Diagnose, then FIX. The debugger produces analysis text only;
            // a user pasting an error expects a proposed change, not an
            // essay ending in "open line 38 yourself". The refactor step
            // turns the diagnosis into diffs that flow through the normal
            // approval gate.
            // runId enables askUser: a pasted error is exactly where "is the
            // code wrong or is the test wrong?" comes up.
            const diagnosis = await this.runSingleAgent("debugger", { ...opts, roleId: "debugger", targetDir, cancellation, runId });
            opts.onProgress?.("remediating", "Diagnosis complete — proposing a fix…");
            try {
              const fix = await this.runSingleAgent("refactor", {
                ...opts,
                roleId: "software-engineer",
                targetDir,
                cancellation,
                prompt:
                  `Apply the smallest reliable fix for the diagnosed problem below. ` +
                  `Output SEARCH/REPLACE diffs; do not merely describe the change.\n\n` +
                  `## User's report\n${opts.prompt}\n\n## Diagnosis\n${diagnosis.result.slice(0, 8000)}`,
              });
              result = {
                result: `${diagnosis.result}\n\n---\n\n## Proposed fix\n${fix.result}`,
                diffs: fix.diffs,
                files: fix.files,
                targetDir,
              };
            } catch (fixError: any) {
              if (isRunCancelledError(fixError)) throw fixError;
              // The diagnosis alone is still valuable — deliver it with the
              // failure noted instead of losing both.
              this.audit.log("agent", `Debug fix pass failed (${fixError?.message ?? fixError}); returning diagnosis only`);
              result = {
                result: `${diagnosis.result}\n\n---\n\n> A fix could not be proposed automatically: ${fixError?.message ?? fixError}`,
                targetDir,
              };
            }
          } else {
            result = await this.runArchitectPipeline({ ...opts, runId, roleId, targetDir, cancellation });
          }
          break;
        case "architect":
          result = await this.runSingleAgent("architect", { ...opts, roleId, cancellation });
          break;
        case "software-engineer":
          result = await this.runSoftwareEngineer({ ...opts, targetDir, cancellation });
          break;
        case "debugger":
          result = await this.runSingleAgent("debugger", { ...opts, roleId, cancellation, runId });
          break;
        case "qa-engineer":
          result = await this.runQaEngineer({ ...opts, cancellation });
          break;
        case "code-reviewer":
          result = await this.runSingleAgent("reviewer", { ...opts, roleId, cancellation });
          break;
        default:
          throw new Error(`Unknown catalog role: ${roleId}`);
      }
    } catch (error: any) {
      if (isRunCancelledError(error)) {
        this.finishPromptGraph(runId, initialGraph, "skipped", "Cancelled by user.");
        this.cancellations.delete(runId);
        return { result: "Run cancelled by user.", taskGraph: initialGraph };
      }
      this.finishPromptGraph(runId, initialGraph, "failed", error?.message ?? String(error));
      this.cancellations.delete(runId);
      throw error;
    }
    if (cancellation.cancelled) {
      this.finishPromptGraph(runId, initialGraph, "skipped", "Cancelled by user.");
      this.cancellations.delete(runId);
      return { result: "Run cancelled by user.", taskGraph: initialGraph };
    }
    if (!result.taskGraph) {
      this.finishPromptGraph(runId, initialGraph, "done", "Prompt completed.", result.result);
      result.taskGraph = initialGraph;
    }
    if (result.diffs?.some((diff) => !diff.approved)) {
      // Verify before asking. The user should be approving a change that is
      // already known to compile, not discovering after the click that it
      // does not — every error found post-approval costs a whole extra
      // approve→verify→fix cycle.
      try {
        result.diffs = await this.preApprovalTypecheck(
          result.diffs,
          result.targetDir ?? this.lastTargetDir,
          { prompt: opts.prompt, conversationHistory: opts.conversationHistory, onProgress: opts.onProgress }
        );
      } catch (e: any) {
        this.audit.log("agent", `Pre-approval typecheck failed (${e?.message ?? e}); proceeding to approval unchecked`);
      }
      this.pendingApprovalContinuation = {
        runId,
        prompt: opts.prompt,
        targetDir: result.targetDir ?? this.lastTargetDir,
        conversationHistory: opts.conversationHistory,
        originalResult: result.result,
        diffs: result.diffs,
        files: result.files,
        taskGraph: result.taskGraph,
      };
      this.markRunPausedForApproval(
        runId,
        result.taskGraph,
        "Changes proposed — awaiting approval; verification and any further fixes continue after approval."
      );
      this.audit.log("agent", "Run paused for diff approval; verification will resume after approved changes are applied");
    } else {
      this.pendingApprovalContinuation = undefined;
      // Nothing awaits approval, so the run is truly over — now is the
      // right moment to offer the generated project.
      this.maybeOfferGeneratedProject();
    }
    this.persistHook?.();
    this.cancellations.delete(runId);
    this.settledDecisions.delete(runId);
    this.questions.finishRun(runId);
    return result;
  }

  /**
   * Offer the freshly generated project once the run is idle.
   *
   * Modal by design: finishing a whole project generation is a milestone,
   * and the earlier corner toast was dismissed by accident or missed
   * entirely. Modal is only safe BECAUSE this fires when nothing is running
   * — the check below refuses to show it while an approval (and therefore
   * more verification) is still pending.
   */
  private maybeOfferGeneratedProject(): void {
    const targetDir = this.pendingProjectOffer;
    if (!targetDir) return;
    if (this.pendingApprovalContinuation) return; // run not actually over
    this.pendingProjectOffer = undefined;

    const OPEN_NEW = "Open in New Window";
    const OPEN_HERE = "Open Here (reloads this window)";
    void vscode.window
      .showInformationMessage(
        "AI Coding OS — your project is ready",
        {
          modal: true,
          detail:
            `Generated at:\n${targetDir}\n\n` +
            `“${OPEN_NEW}” keeps this window and this run's results untouched.\n` +
            `“${OPEN_HERE}” reloads this window and ends the current AI Coding OS session.\n\n` +
            `You can also open it later with the command “AI Coding OS: Open Generated Project”.`,
        },
        OPEN_NEW,
        OPEN_HERE
      )
      .then((choice) => {
        if (choice === OPEN_NEW) {
          void vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(targetDir), { forceNewWindow: true });
        } else if (choice === OPEN_HERE) {
          void vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(targetDir), { forceNewWindow: false });
        }
        // Esc/Cancel: the command palette fallback still knows the path.
      });
  }

  /**
   * Typecheck the staged diffs before the user is asked to approve them.
   *
   * Projects the diffs onto in-memory copies of the current files (through
   * the same reconciler the real apply uses), shadow-compiles the outcome
   * together with one hop of imported neighbours, and — when the edits
   * introduce NEW errors — gives the implementation worker one chance to fix
   * them. Repair diffs are appended after the originals, so at apply time
   * they see exactly the projected content their SEARCH blocks were written
   * against.
   *
   * Also surfaces, before the approval dialog, any diff that the apply step
   * would reject as ambiguous — previously the user approved 68 files and
   * found out afterwards that 2 of them never landed.
   *
   * Returns the (possibly extended) diff list. Never throws in a way that
   * blocks approval: this is a net under the run, not a new gate.
   */
  private async preApprovalTypecheck(
    diffs: DiffEntry[],
    targetDir: string | undefined,
    opts: {
      prompt: string;
      conversationHistory?: ConversationTurn[];
      onProgress?: (phase: string, message: string) => void;
    }
  ): Promise<DiffEntry[]> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.approval");
    if (!cfg.get<boolean>("preApprovalTypecheck", true)) return diffs;

    // Scaffold entries are already on disk and were already checked (layer
    // typecheck + verifier); only genuinely staged edits need projecting.
    const staged = diffs.filter((d) => !d.approved && !d.writtenToDisk);
    if (staged.length === 0) return diffs;
    // Only TypeScript outcomes can be shadow-checked today.
    if (!staged.some((d) => /\.(ts|tsx)$/.test(d.filePath))) return diffs;

    const root = targetDir ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const readFile = async (p: string): Promise<string | undefined> => {
      const abs = path.isAbsolute(p) ? p : root ? path.join(root, p) : p;
      try {
        return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(abs))).toString("utf8");
      } catch {
        return undefined;
      }
    };

    opts.onProgress?.("verifying", "Typechecking the proposed changes before approval…");

    const projection = await projectDiffs(staged, readFile);
    for (const r of projection.rejected) {
      // Found now instead of at apply time. The run still pauses for
      // approval; the difference is the user hears about it up front.
      this.audit.log("diff", `Pre-approval: diff for ${r.path} would be rejected at apply time — ${r.error}`);
    }
    if (projection.projected.length === 0) return diffs;

    // Baseline vs outcome, both with the same one-hop neighbours: an error
    // that exists before the edits is not the edits' fault, and a repair
    // agent sent after pre-existing debt will rewrite code nobody asked
    // about.
    const have = new Set(projection.projected.map((f) => f.path));
    const neighbours = await collectImportNeighbours(projection.projected, have, readFile);
    const baselineFiles: ProjectedFile[] = [...projection.originals, ...neighbours];
    const outcomeFiles: ProjectedFile[] = [...projection.projected, ...neighbours];

    let introduced: ShadowDiagnostic[];
    try {
      const baseline = shadowTypecheck(baselineFiles);
      const outcome = shadowTypecheck(outcomeFiles);
      introduced = newDiagnostics(baseline.diagnostics, outcome.diagnostics);
    } catch (e: any) {
      this.audit.log("agent", `Pre-approval shadow typecheck unavailable (${e?.message ?? e})`);
      return diffs;
    }

    if (introduced.length === 0) {
      this.audit.log("agent", `Pre-approval typecheck: ${projection.projected.length} projected file(s) introduce no new errors`);
      return diffs;
    }

    this.audit.log(
      "agent",
      `Pre-approval typecheck: the staged edits introduce ${introduced.length} error(s); requesting a repair before approval`
    );
    opts.onProgress?.(
      "remediating",
      `Proposed changes introduce ${introduced.length} compile error(s); repairing before asking for approval…`
    );

    const affected = new Set(introduced.map((d) => d.filePath));
    const projectedByPath = new Map(projection.projected.map((f) => [f.path, f]));
    const contentSections = [...affected]
      .map((p) => projectedByPath.get(p))
      .filter((f): f is ProjectedFile => !!f)
      .map((f) => `#### ${f.path} (content AFTER the proposed edits)\n\n\`\`\`\n${f.content}\n\`\`\``);

    const stamp = Date.now();
    const repairInstance: AgentInstance = {
      instanceId: `pre-approval-repair-${stamp}`,
      workerId: "refactor",
      roleId: "software-engineer",
      nodeId: `pre-approval-repair-${stamp}`,
      displayName: "Pre-approval Typecheck Repair",
      domain: "integration",
      readScopes: ["**"],
      writeScopes: ["**"],
    };

    let repair: { diffs?: DiffEntry[] };
    try {
      repair = await this.runSingleAgent("refactor", {
        prompt: [
          "Changes you are helping with have been drafted but NOT applied yet.",
          "A typecheck of the drafted outcome found new compile errors that the draft introduces.",
          "Propose the smallest SEARCH/REPLACE fixes for these errors.",
          "",
          "IMPORTANT: your SEARCH blocks must match the drafted content shown below",
          "(the state AFTER the pending edits), not the file as it exists on disk.",
          "",
          `## New compile errors\n\n${formatShadowDiagnostics(introduced)}`,
          "",
          `## Drafted content\n\n${contentSections.join("\n\n")}`,
          "",
          `## Original request\n\n${opts.prompt}`,
        ].join("\n"),
        targetDir,
        roleId: "software-engineer",
        conversationHistory: opts.conversationHistory,
        onProgress: opts.onProgress,
        instance: repairInstance,
      });
    } catch (e: any) {
      this.audit.log("agent", `Pre-approval repair pass failed (${e?.message ?? e}); proceeding with the original diffs`);
      return diffs;
    }

    const repairDiffs = (repair.diffs ?? []).map((d) => ({ ...d, approved: false }));
    if (repairDiffs.length === 0) return diffs;

    // Validate the repairs the same way the apply will: project everything
    // together and re-check. A repair that does not reconcile or that makes
    // things worse is dropped, not shipped.
    const combined = [...staged, ...repairDiffs];
    const reProjection = await projectDiffs(combined, readFile);
    const rejectedRepairPaths = new Set(
      reProjection.rejected.map((r) => r.path).filter((p) => repairDiffs.some((d) => d.filePath === p))
    );
    const keptRepairs = repairDiffs.filter((d) => !rejectedRepairPaths.has(d.filePath));
    if (keptRepairs.length === 0) {
      this.audit.log("agent", "Pre-approval repair: no repair diff reconciled against the drafted content; keeping originals");
      return diffs;
    }

    try {
      const reOutcome = shadowTypecheck([
        ...reProjection.projected,
        ...(await collectImportNeighbours(
          reProjection.projected,
          new Set(reProjection.projected.map((f) => f.path)),
          readFile
        )),
      ]);
      const baseline = shadowTypecheck(baselineFiles);
      const remaining = newDiagnostics(baseline.diagnostics, reOutcome.diagnostics);
      if (remaining.length >= introduced.length) {
        this.audit.log(
          "agent",
          `Pre-approval repair did not reduce the error count (${introduced.length} → ${remaining.length}); keeping originals`
        );
        return diffs;
      }
      this.audit.log(
        "agent",
        `Pre-approval repair reduced new errors ${introduced.length} → ${remaining.length}; ` +
          `${keptRepairs.length} repair diff(s) appended to the approval set`
      );
    } catch {
      // If the re-check itself breaks, the validated projection is still
      // better evidence than nothing — keep the repairs.
    }

    return [...diffs, ...keptRepairs];
  }

  /** Create a visible graph immediately for every top-level prompt. */
  private createPromptGraph(runId: string, prompt: string, roleId: CatalogAgentId): TaskGraph {
    const workerByRole: Record<CatalogAgentId, WorkerAgentId> = {
      auto: "architect",
      architect: "architect",
      "software-engineer": "refactor",
      debugger: "debugger",
      "qa-engineer": "test",
      "code-reviewer": "reviewer",
    };
    const workerId = workerByRole[roleId];
    return {
      id: runId,
      createdAt: Date.now(),
      nodes: [{
        id: `${runId}-entry`,
        type: roleId === "auto" ? "plan" : "task",
        agentId: workerId,
        instanceId: `${workerId}-${runId}`,
        roleId,
        domain: "general",
        displayName: roleId === "auto" ? "Planning Workflow" : listCatalogAgents().find((role) => role.id === roleId)?.displayName ?? roleId,
        inputs: { prompt },
        status: "running",
        logs: ["Prompt received; preparing execution."],
        dependsOn: [],
      }],
    };
  }

  /** Complete the synthetic graph used by direct and graphless prompts. */
  private finishPromptGraph(
    runId: string,
    graph: TaskGraph,
    status: TaskGraphNode["status"],
    log: string,
    output?: string
  ): void {
    const node = graph.nodes[0];
    node.status = status;
    node.logs.push(log);
    // Mirror the final result into both keys: `result` is the host contract,
    // `text` is what the Flow Graph's NodeInspector renders, so the run's
    // outcome (root cause + fix) is visible on the graph, not only in chat.
    if (output !== undefined) node.outputs = { result: output, text: output };
    this.currentNodes = graph.nodes;
    this.nodeUpdateEmitter.fire({ runId, node });
  }

  /**
   * Mark a run as paused rather than finished.
   *
   * A run with a pending approval continuation is not done — verification,
   * and possibly several fix→approve→verify rounds, still follow. Stamping
   * the entry node "done" here made the Flow Graph declare "Workflow
   * completed" while candidate fixes were still being tried in the chat.
   */
  private markRunPausedForApproval(runId: string, graph: TaskGraph | undefined, log: string): void {
    const node = graph?.nodes[0];
    if (!node) return;
    node.status = "waiting";
    node.logs.push(log);
    this.nodeUpdateEmitter.fire({ runId, node });
  }

  /**
   * Track post-approval remediation work as a real graph node.
   *
   * The remediation engineer already runs with an AgentInstance, but nothing
   * on the graph represented it, so its fix→approve→verify cycle was
   * invisible outside the chat. The node starts "running", moves to
   * "waiting" while its diffs await approval, and finishes on the next
   * resume (or stays interrupted after a reload, like any live node).
   */
  private addContinuationNode(
    runId: string,
    graph: TaskGraph | undefined,
    instance: AgentInstance,
    dependsOnId: string | undefined
  ): TaskGraphNode | undefined {
    if (!graph) return undefined;
    if (graph.nodes.some((n) => n.id === instance.nodeId)) return undefined;
    const node: TaskGraphNode = {
      id: instance.nodeId,
      type: "task",
      agentId: instance.workerId,
      instanceId: instance.instanceId,
      roleId: instance.roleId,
      domain: instance.domain,
      displayName: instance.displayName,
      inputs: {},
      status: "running",
      logs: ["Post-approval remediation started."],
      dependsOn: dependsOnId ? [dependsOnId] : [],
    };
    graph.nodes.push(node);
    this.currentNodes = graph.nodes;
    this.nodeUpdateEmitter.fire({ runId, node });
    return node;
  }

  /**
   * Continue a paused run after its proposed diffs were successfully applied.
   * The verifier sees the real post-approval filesystem and may invoke its
   * bounded self-healing loop if tests expose an implementation issue.
   */
  async resumeAfterApproval(onProgress?: (phase: string, message: string) => void): Promise<{
    result: string;
    diffs?: DiffEntry[];
    files?: FileCreation[];
    taskGraph?: TaskGraph;
  }> {
    const continuation = this.pendingApprovalContinuation;
    if (!continuation) {
      throw new Error("No paused agent run is waiting for approval.");
    }
    this.pendingApprovalContinuation = undefined;
    this.persistHook?.();
    const cancellation = this.cancellations.get(continuation.runId);
    if (cancellation?.cancelled) {
      throw new Error("Run cancelled by user.");
    }
    onProgress?.("resuming", "Changes approved; resuming verification…");
    this.audit.log("agent", "Approval received; resuming paused run with Verifier");

    // Finish the remediation node whose diffs were just approved (if any),
    // and wake the entry node the pause put to sleep.
    const graph = continuation.taskGraph;
    if (graph) {
      const remediationNode = graph.nodes.find(
        (node) => node.status === "waiting" && node.id !== `${continuation.runId}-entry`
      );
      if (remediationNode) {
        remediationNode.status = "done";
        remediationNode.logs.push("Proposed remediation approved and applied.");
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
      }
      const entryNode = graph.nodes[0];
      if (entryNode.status === "waiting") {
        entryNode.status = "running";
        entryNode.logs.push("Changes approved; verification resumed.");
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: entryNode });
      }
    }

    const verifierNode = graph?.nodes.find((node) => node.agentId === "verifier");
    if (verifierNode) {
      verifierNode.status = "running";
      verifierNode.logs.push("resumed after diff approval");
      this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: verifierNode });
    }

    // Cheapest possible verification first: the language servers already
    // know whether the applied edits compile. Ask them before spending a
    // model call or asking the user to approve running commands.
    const diagnosticsRemediation = await this.proposeDiagnosticsRemediation(continuation, onProgress);
    cancellation?.throwIfCancelled();
    if (diagnosticsRemediation) {
      if (verifierNode) {
        verifierNode.status = "failed";
        verifierNode.logs.push("compiler errors found in the applied changes");
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: verifierNode });
      }
      return diagnosticsRemediation;
    }

    try {
      const verification = await this.runSingleAgent("verifier", {
        prompt: `The user approved and applied changes for this request. Resume the task by verifying the actual project state, running applicable tests/build checks, and reporting the result.\n\nOriginal request:\n${continuation.prompt}`,
        targetDir: continuation.targetDir,
        roleId: "qa-engineer",
        conversationHistory: continuation.conversationHistory,
        onProgress,
        instance: verifierNode ? this.toAgentInstance(verifierNode) : undefined,
        cancellation,
      });
      const appliedOriginal = this.markOriginalResultApplied(continuation.originalResult);
      // Verification is done and no remediation was proposed — the run is
      // now genuinely over, so the deferred project offer (if any) can show.
      this.maybeOfferGeneratedProject();
      this.cancellations.delete(continuation.runId);
      return {
        result: `${appliedOriginal}\n\n---\n\n## Post-approval continuation\n${verification.result}`,
        diffs: continuation.diffs?.map((diff) => ({ ...diff, approved: true })),
        files: continuation.files,
        taskGraph: continuation.taskGraph,
      };
    } catch (error: any) {
      if (isRunCancelledError(error) || /cancelled by user/i.test(String(error?.message ?? error))) {
        if (verifierNode) {
          verifierNode.status = "skipped";
          verifierNode.logs.push("Cancelled by user.");
          this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: verifierNode });
        }
        this.cancellations.delete(continuation.runId);
        return { result: "Run cancelled by user.", taskGraph: continuation.taskGraph };
      }
      if (verifierNode) {
        verifierNode.status = "failed";
        verifierNode.logs.push(String(error?.message ?? error));
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: verifierNode });
      }
      // The verifier's runtime checks failed — hand the failure to a
      // remediation engineer (tracked as its own node) and pause again.
      return this.proposeRuntimeRemediation(continuation, String(error?.message ?? error), onProgress);
    } finally {
      // Terminal statuses are written only once the run is genuinely over:
      // while a new approval continuation is pending, the nodes stay in
      // their live states ("running", "waiting") so the Flow Graph never
      // declares the workflow complete mid-repair.
      if (!this.pendingApprovalContinuation && graph) {
        for (const node of graph.nodes) {
          if (node.status !== "running" && node.status !== "waiting") continue;
          node.status = cancellation?.cancelled ? "skipped" : "done";
          node.logs.push("Run completed.");
          this.nodeUpdateEmitter.fire({ runId: continuation.runId, node });
        }
      }
    }
  }

  /**
   * Check whether the applied edits compile, and if not, ask an engineer to
   * fix them. Returns undefined when the code is clean (or when diagnostics
   * are unavailable), in which case the caller proceeds to normal verification.
   *
   * The fix is *proposed*, not applied: it goes back through the same approval
   * gate as any other change, matching `proposeRuntimeRemediation`.
   */
  private async proposeDiagnosticsRemediation(
    continuation: PendingApprovalContinuation,
    onProgress?: (phase: string, message: string) => void
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph } | undefined> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.diagnostics");
    if (!cfg.get<boolean>("repairAfterApply", true)) return undefined;

    const touched = this.touchedFilePaths(continuation);
    if (touched.length === 0) return undefined;

    let report;
    try {
      onProgress?.("diagnostics", "Checking the applied changes for compiler errors…");
      const diagnostics = await collectDiagnostics(touched, {
        timeoutMs: Math.max(1000, cfg.get<number>("waitMs", 8000)),
      });
      report = buildDiagnosticsReport(diagnostics);
    } catch (e: any) {
      // Diagnostics are an enhancement; never fail a run over them.
      this.audit.log("agent", `Diagnostics collection failed: ${e?.message ?? e}`);
      return undefined;
    }

    if (report.missingDependencies.length > 0) {
      this.audit.log(
        "agent",
        `Diagnostics: ignoring unresolved imports for uninstalled packages: ${report.missingDependencies.join(", ")}`
      );
    }
    if (report.totalErrors === 0) {
      this.audit.log("agent", `Diagnostics: ${touched.length} touched file(s) compile cleanly`);
      return undefined;
    }

    this.audit.log("agent", `Diagnostics: ${report.totalErrors} error(s) in the applied changes; requesting a repair pass`);
    onProgress?.("remediating", `${report.totalErrors} compiler error(s) found; asking a Software Engineer to fix them…`);

    const stamp = Date.now();
    const remediationInstance: AgentInstance = {
      instanceId: `diagnostics-remediation-${stamp}`,
      workerId: "refactor",
      roleId: "software-engineer",
      nodeId: `diagnostics-remediation-${stamp}`,
      displayName: "Compiler Error Remediation Engineer",
      domain: "integration",
      readScopes: ["**"],
      writeScopes: ["**"],
    };
    const remediationNode = this.addContinuationNode(continuation.runId, continuation.taskGraph, remediationInstance, undefined);

    let remediation;
    try {
      remediation = await this.runSingleAgent("refactor", {
        prompt: buildRepairPrompt(report, continuation.prompt),
        targetDir: continuation.targetDir,
        roleId: "software-engineer",
        conversationHistory: continuation.conversationHistory,
        onProgress,
        instance: remediationInstance,
      });
    } catch (e: any) {
      // A failed repair pass must not discard the changes the user approved.
      this.audit.log("agent", `Diagnostics repair pass failed: ${e?.message ?? e}`);
      if (remediationNode) {
        remediationNode.status = "failed";
        remediationNode.logs.push(String(e?.message ?? e));
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
      }
      return undefined;
    }

    const remediationDiffs = remediation.diffs ?? [];
    if (remediationDiffs.length === 0) {
      this.audit.log("agent", "Diagnostics repair pass proposed no changes; continuing to runtime verification");
      if (remediationNode) {
        remediationNode.status = "done";
        remediationNode.logs.push("No changes were necessary.");
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
      }
      return undefined;
    }

    const appliedOriginal = this.markOriginalResultApplied(continuation.originalResult);
    const result = `${appliedOriginal}\n\n---\n\n${report.text}\n\n## Proposed fixes (${remediationDiffs.length} file${
      remediationDiffs.length === 1 ? "" : "s"
    } — awaiting approval)\nA Software Engineer proposed a focused fix for the errors above. Approve it to resume verification.`;

    this.pendingApprovalContinuation = {
      runId: continuation.runId,
      prompt: continuation.prompt,
      targetDir: continuation.targetDir,
      conversationHistory: continuation.conversationHistory,
      originalResult: result,
      diffs: remediationDiffs,
      files: remediation.files,
      taskGraph: continuation.taskGraph,
    };
    if (remediationNode) {
      remediationNode.status = "waiting";
      remediationNode.logs.push(`Proposed ${remediationDiffs.length} file change(s) — awaiting approval.`);
      this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
    }
    this.persistHook?.();

    return {
      result,
      diffs: remediationDiffs,
      files: remediation.files,
      taskGraph: continuation.taskGraph,
    };
  }

  /** Absolute paths of every file the approved changes wrote to. */
  private touchedFilePaths(continuation: PendingApprovalContinuation): string[] {
    const root = continuation.targetDir ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const raw = [
      ...(continuation.diffs ?? []).map((d) => d.filePath),
      ...(continuation.files ?? []).map((f) => f.path),
    ];
    const resolved = raw
      .filter(Boolean)
      .map((p) => (path.isAbsolute(p) ? p : root ? path.join(root, p) : undefined))
      .filter((p): p is string => !!p);
    return [...new Set(resolved)];
  }

  private markOriginalResultApplied(originalResult: string): string {
    return originalResult
      .replace(/## Proposed changes \((\d+) files — awaiting approval\)/, "## Applied changes ($1 files — written to disk)")
      .replace(
        "Approve or reject the proposed changes in the VS Code confirmation dialog.",
        "Changes were approved and applied; use the commands below to continue with the project."
      );
  }

  /**
   * A verifier diagnoses runtime failures but cannot edit code. Hand the
   * failure to an implementation worker, then pause again for approval.
   */
  private async proposeRuntimeRemediation(
    continuation: PendingApprovalContinuation,
    failure: string,
    onProgress?: (phase: string, message: string) => void
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph }> {
    onProgress?.("remediating", "Runtime verification failed; asking a Software Engineer to propose a fix…");
    const stamp = Date.now();
    const remediationInstance: AgentInstance = {
      instanceId: `runtime-remediation-${stamp}`,
      workerId: "refactor",
      roleId: "software-engineer",
      nodeId: `runtime-remediation-${stamp}`,
      displayName: "Runtime Failure Remediation Engineer",
      domain: "integration",
      readScopes: ["**"],
      writeScopes: ["**"],
    };
    const verifierNode = continuation.taskGraph?.nodes.find((node) => node.agentId === "verifier");
    const remediationNode = this.addContinuationNode(
      continuation.runId,
      continuation.taskGraph,
      remediationInstance,
      verifierNode?.id
    );
    const remediation = await this.runSingleAgent("refactor", {
      prompt: `A post-approval runtime verification failed. Diagnose the concrete failure and propose the smallest reliable code or configuration fix. Do not merely describe it; output diffs that resolve it.\n\nOriginal request:\n${continuation.prompt}\n\nRuntime failure:\n${failure.slice(0, 6000)}`,
      targetDir: continuation.targetDir,
      roleId: "software-engineer",
      conversationHistory: continuation.conversationHistory,
      onProgress,
      instance: remediationInstance,
    });
    const remediationDiffs = remediation.diffs ?? [];
    if (remediationDiffs.length === 0) {
      if (remediationNode) {
        remediationNode.status = "failed";
        remediationNode.logs.push("Proposed no changes.");
        this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
      }
      throw new Error(`Runtime verification failed and the remediation worker proposed no changes.\n${failure}`);
    }
    const appliedOriginal = this.markOriginalResultApplied(continuation.originalResult);
    const remediationResult = `${appliedOriginal}\n\n---\n\n## Runtime verification failure\n${failure}\n\n## Proposed remediation changes (${remediationDiffs.length} files — awaiting approval)\nA Software Engineer proposed a focused fix. Approve it to resume runtime verification.`;
    this.pendingApprovalContinuation = {
      runId: continuation.runId,
      prompt: continuation.prompt,
      targetDir: continuation.targetDir,
      conversationHistory: continuation.conversationHistory,
      originalResult: remediationResult,
      diffs: remediationDiffs,
      files: remediation.files,
      taskGraph: continuation.taskGraph,
    };
    if (remediationNode) {
      remediationNode.status = "waiting";
      remediationNode.logs.push(`Proposed ${remediationDiffs.length} file change(s) — awaiting approval.`);
      this.nodeUpdateEmitter.fire({ runId: continuation.runId, node: remediationNode });
    }
    this.persistHook?.();
    this.audit.log("agent", `Runtime remediation proposed ${remediationDiffs.length} file change(s); awaiting approval`);
    return {
      result: remediationResult,
      diffs: remediationDiffs,
      files: remediation.files,
      taskGraph: continuation.taskGraph,
    };
  }

  /** Internal capability entry point for commands such as semantic navigation. */
  async runWorkerPrompt(opts: {
    prompt: string;
    workerId: WorkerAgentId;
    onProgress?: (phase: string, message: string) => void;
    modelOverride?: ModelConfig;
  }) {
    return this.runSingleAgent(opts.workerId, {
      prompt: opts.prompt,
      onProgress: opts.onProgress,
      modelOverride: opts.modelOverride,
      roleId: opts.workerId === "debugger" ? "debugger" : "architect",
    });
  }

  private async runSoftwareEngineer(opts: {
    prompt: string;
    modelOverride?: ModelConfig;
    onProgress?: (phase: string, message: string) => void;
    conversationHistory?: ConversationTurn[];
    targetDir?: string;
    cancellation?: RunCancellation;
  }) {
    const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    const explicitlyNew = this.isExplicitNewProjectRequest(opts.prompt);
    const workerId: WorkerAgentId = !hasWorkspace || explicitlyNew ? "scaffold" : "refactor";
    return this.runSingleAgent(workerId, { ...opts, roleId: "software-engineer" });
  }

  private async runQaEngineer(opts: {
    prompt: string;
    modelOverride?: ModelConfig;
    onProgress?: (phase: string, message: string) => void;
    conversationHistory?: ConversationTurn[];
    cancellation?: RunCancellation;
  }) {
    const testResult = await this.runSingleAgent("test", { ...opts, roleId: "qa-engineer" });
    const verifyPrompt = `Verify the project for this QA request:\n${opts.prompt}`;
    const verifierResult = await this.runSingleAgent("verifier", {
      ...opts,
      prompt: verifyPrompt,
      roleId: "qa-engineer",
    });
    return {
      result: `${testResult.result}\n\n---\n\n## Verification\n${verifierResult.result}`,
      diffs: testResult.diffs,
      files: testResult.files,
    };
  }

  /** Run a single agent (no task graph). Used for direct invocations. */
  private async runSingleAgent(
    agentId: AgentId,
    opts: {
      prompt: string;
      modelOverride?: ModelConfig;
      onProgress?: (phase: string, message: string) => void;
      bus?: AgentMessageBus;
      targetDir?: string;
      conversationHistory?: ConversationTurn[];
      roleId?: CatalogAgentId;
      instance?: AgentInstance;
      cancellation?: RunCancellation;
      runId?: string;
      nodeGuard?: { pause: () => void; resume: () => void };
    }
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    const maxRecoveryAttempts = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.agents").get<number>("maxRecoveryAttempts", 3)
    );
    let attemptPrompt = opts.prompt;
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRecoveryAttempts; attempt++) {
      try {
        opts.cancellation?.throwIfCancelled();
        return await this.runSingleAgentAttempt(agentId, { ...opts, prompt: attemptPrompt });
      } catch (error: any) {
        lastError = error;
        const message = error?.message ?? String(error);
        if (!this.isRecoverableWorkerFailure(message)) break;
        if (attempt >= maxRecoveryAttempts) break;
        const nextAttempt = attempt + 1;
        this.audit.log("agent", `Worker ${opts.instance?.instanceId ?? agentId} failed attempt ${attempt + 1}/${maxRecoveryAttempts + 1}; requesting alternative solution`, {
          error: message,
        });
        opts.onProgress?.("recovering", `${opts.instance?.displayName ?? agentId}: exploring alternative ${nextAttempt}/${maxRecoveryAttempts}…`);
        attemptPrompt = this.buildRecoveryPrompt(opts.prompt, message, nextAttempt, maxRecoveryAttempts);
      }
    }
    throw lastError;
  }

  /**
   * Ask a worker to revisit a failed approach. The original task remains
   * intact, while the failure context makes the next LLM completion reason
   * explicitly about alternatives rather than blindly repeating itself.
   */
  private buildRecoveryPrompt(originalPrompt: string, failure: string, attempt: number, maxAttempts: number): string {
    return `${originalPrompt}

---

## Recovery attempt ${attempt}/${maxAttempts}

The previous approach failed with this error:



${failure.slice(0, 4000)}

${buildRecoveryGuidance(failure)}`;
  }

  /** LLM request-contract/auth errors cannot be improved by another prompt. */
  private isRecoverableWorkerFailure(message: string): boolean {
    if (/LLM call failed.*\b(OpenAI|Anthropic|OpenRouter) error 4\d\d/i.test(message)) return false;
    if (/Unsupported parameter|Missing API key|No Copilot models available|cancelled by user|Runtime verification failed/i.test(message)) return false;
    return true;
  }

  /** Execute exactly one worker attempt. Recovery policy lives in runSingleAgent(). */
  private async runSingleAgentAttempt(
    agentId: AgentId,
    opts: {
      prompt: string;
      modelOverride?: ModelConfig;
      onProgress?: (phase: string, message: string) => void;
      bus?: AgentMessageBus;
      targetDir?: string;
      conversationHistory?: ConversationTurn[];
      roleId?: CatalogAgentId;
      instance?: AgentInstance;
      cancellation?: RunCancellation;
      runId?: string;
      nodeGuard?: { pause: () => void; resume: () => void };
    }
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    const config = this.agents.get(agentId);
    if (!config) throw new Error(`Unknown agent: ${agentId}`);
    const impl = this.agentImpls.get(agentId);
    if (!impl) throw new Error(`Agent ${agentId} not implemented`);

    const tools = new ToolRouter(
      agentId,
      this.contextManager,
      this.indexService,
      this.audit,
      this.permissions,
      config.tools,
      opts.instance,
      opts.targetDir,
      opts.cancellation
    );
    const bus = opts.bus ?? new AgentMessageBus(this.audit);
    const ctx: AgentRunContext = {
      prompt: opts.prompt,
      config,
      tools,
      llmFactory: this.llmFactory,
      modelRouter: this.modelRouter,
      guardrails: this.guardrails,
      audit: this.audit,
      modelOverride: opts.modelOverride,
      onProgress: opts.onProgress,
      bus,
      selfId: agentId,
      targetDir: opts.targetDir,
      conversationHistory: opts.conversationHistory,
      roleId: opts.roleId,
      instance: opts.instance,
      cancellation: opts.cancellation,
      askUser: opts.runId
        ? this.buildAskUser(opts.runId, opts.instance, opts.nodeGuard, opts.onProgress)
        : undefined,
      settledDecisions: opts.runId ? this.settledDecisions.get(opts.runId) : undefined,
      delegate: (targetId, targetPrompt) =>
        this.runSingleAgent(targetId, { prompt: targetPrompt, onProgress: opts.onProgress, bus, cancellation: opts.cancellation })
          .then((r) => r.result),
    };

    const res: AgentRunResult = await impl.run(ctx);
    const diffs = this.normalizeTargetDiffPaths(res.diffs ?? [], opts.targetDir);
    const files = this.normalizeTargetFilePaths(res.files ?? [], opts.targetDir);
    if (agentId === "scaffold" && /scaffold cancelled/i.test(res.text)) {
      throw new Error("Scaffold cancelled by user.");
    }
    // Log if scaffold produced text but no files (likely JSON parse failure)
    if (agentId === "scaffold" && files.length === 0 && res.text.length > 100) {
      this.audit.log("agent", `Scaffold: produced ${res.text.length} chars of text but 0 files were parsed. Check log for parse errors.`);
    }
    // Convert file creations to diffs for unified guardrail validation
    // (a "create" is just a diff where before="" and after=content)
    const fileDiffs: DiffEntry[] = files.map((f) => ({
      filePath: f.path,
      before: "",
      after: f.content,
      approved: false,
    }));
    const allDiffs = [...diffs, ...fileDiffs];
    if (this.workerMustProduceChanges(agentId) && allDiffs.length === 0) {
      throw new Error(`Worker ${opts.instance?.instanceId ?? agentId} proposed no file changes for an implementation task.`);
    }
    if (opts.instance) this.assertDiffScopes(allDiffs, opts.instance, ctx.targetDir);
    this.audit.log("agent", `Agent ${agentId}: ${diffs.length} diffs + ${fileDiffs.length} fileDiffs = ${allDiffs.length} total`);
    if (allDiffs.length > 0) {
      try {
        const validation = await this.guardrails.validate(allDiffs, agentId);
        if (!validation.allowed) {
          throw new Error(`Guardrails blocked the proposed changes: ${validation.reason ?? "policy violation"}`);
        }
        if (validation.warning) {
          this.audit.log("guardrail", `Agent ${agentId}: ${validation.warning}`);
          opts.onProgress?.("guardrail", validation.warning);
        }
      } catch (e: any) {
        this.audit.log("agent", `Agent ${agentId}: guardrail validation error: ${e?.message ?? e}`);
        throw e;
      }
    }
    // For the Scaffold agent: write files to disk immediately so downstream
    // agents (refactor/test/style) can read them. The user can rollback
    // via the RollbackManager if they don't like the result.
    if (files.length > 0 && agentId === "scaffold") {
      const written = await this.guardrails.applyApproved(
        files.map((f) => ({
          filePath: f.path,
          before: "",
          after: f.content,
          approved: true,
        })),
        ctx.targetDir
      );
      // applyApproved preserves input order, so a successful write maps back
      // to the entry that produced it. Marking them keeps the approval step
      // from re-writing the original content over any repair made later in
      // the run (the verifier and the build-healing loop both edit these
      // files before the user ever sees the approval dialog).
      written.forEach((result, i) => {
        if (result.ok && fileDiffs[i]) fileDiffs[i].writtenToDisk = true;
      });
      const failed = written.filter((w) => !w.ok);
      if (failed.length > 0) {
        this.audit.log("agent", `Scaffold: ${failed.length} file(s) failed to write`, {
          errors: failed.map((f) => ({ filePath: f.filePath, error: f.error })),
        });
      } else {
        this.audit.log("agent", `Scaffold: wrote ${written.length} files to disk`);
      }
      // Auto-add the generated project folder to the VS Code workspace.
      // NOTE: We DO NOT call updateWorkspaceFolders here because adding the
      // first workspace folder triggers an extension host restart, which
      // would kill the running pipeline. The folder is added after the
      // pipeline completes in runArchitectPipeline().
      if (ctx.targetDir) {
        this.audit.log("agent", `Scaffold: files written to ${ctx.targetDir} (will be added to workspace after pipeline completes)`);
      }
    }
    this.audit.log("agent", `Agent ${agentId} completed`, {
      resultLength: res.text.length,
      diffs: diffs.length,
      files: files.length,
    });
    // For scaffold runs, append the project location to the result text
    const projectLocation = ctx.targetDir ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const resultText = files.length > 0 && agentId === "scaffold"
      ? `${res.text}\n\n---\n\n## Project location\nFiles were written to: \`${projectLocation ?? "(unknown)"}\``
      : res.text;
    return { result: resultText, diffs: allDiffs, files, taskGraph: res.taskGraph, targetDir: ctx.targetDir };
  }

  private assertDiffScopes(diffs: DiffEntry[], instance: AgentInstance, targetDir?: string): void {
    if (diffs.length === 0) return;
    if (instance.writeScopes.length === 0) {
      throw new Error(`Read-only worker ${instance.instanceId} proposed file changes`);
    }
    // Greenfield workers operate inside the scaffold target before that
    // folder is added to VS Code's workspace. Prefer it over the current
    // workspace root so absolute generated-project paths become client/**
    // or server/** rather than remaining absolute paths.
    const root = targetDir ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
    // Scopes exist to keep CONCURRENT workers off each other's files. A path
    // outside this worker's scopes is therefore only a violation when a
    // worker that can run at the same time claims it; a path nobody claims
    // is planner under-declaration (the same disease dependsOn has), and
    // rejecting it kills a run that guardrails + approval would have caught
    // anyway if it were actually wrong.
    const siblings = this.concurrentSiblingScopes(instance);
    for (const diff of diffs) {
      const relative = root && path.isAbsolute(diff.filePath)
        ? path.relative(root, diff.filePath).replace(/\\/g, "/")
        : diff.filePath.replace(/\\/g, "/");
      const verdict = classifyProposedPath(relative, instance.writeScopes, siblings);
      if (verdict.verdict === "claimed") {
        throw new Error(
          `Worker ${instance.instanceId} proposed ${diff.filePath}, which belongs to concurrent worker ` +
            `${verdict.claimedBy}. Coordinate through the plan: depend on that worker or leave the file to it.`
        );
      }
      if (verdict.verdict === "unclaimed") {
        this.audit.log(
          "agent",
          `Worker ${instance.instanceId} wrote ${relative} outside its declared scopes ` +
            `(${instance.writeScopes.join(", ")}) — allowed: no concurrent worker claims it`
        );
      }
    }
  }

  /** Write scopes of workers that may run concurrently with this instance. */
  private concurrentSiblingScopes(instance: AgentInstance): SiblingScopes[] {
    const nodes = this.currentNodes;
    const self = nodes.find((n) => n.id === instance.nodeId);
    if (!self) return [];
    const graph: TaskGraph = { id: "", createdAt: 0, nodes };
    return nodes
      .filter(
        (n) =>
          n.id !== self.id &&
          (n.writeScopes?.length ?? 0) > 0 &&
          n.agentId !== "scaffold" &&
          // Ordered nodes never run concurrently; their files are handed
          // over deliberately (integration workers edit both sides).
          !this.nodeDependsOn(graph, n.id, self.id) &&
          !this.nodeDependsOn(graph, self.id, n.id)
      )
      .map((n) => ({
        label: n.instanceId ?? n.id,
        writeScopes: (n.writeScopes ?? []).filter((s) => s !== "**"),
      }));
  }

  /**
   * Models sometimes repeat the selected project folder in an otherwise
   * relative path (for example "full-stack-02/client/App.tsx"). Since the
   * host already resolves relative paths under targetDir, strip that duplicate
   * first segment before scope validation and writes.
   */
  private normalizeTargetDiffPaths(diffs: DiffEntry[], targetDir?: string): DiffEntry[] {
    return diffs.map((diff) => ({ ...diff, filePath: this.normalizeTargetPath(diff.filePath, targetDir) }));
  }

  private normalizeTargetFilePaths(files: FileCreation[], targetDir?: string): FileCreation[] {
    return files.map((file) => ({ ...file, path: this.normalizeTargetPath(file.path, targetDir) }));
  }

  private normalizeTargetPath(filePath: string, targetDir?: string): string {
    if (!targetDir) return filePath;
    if (path.isAbsolute(filePath)) {
      const relative = path.relative(targetDir, filePath).replace(/\\/g, "/");
      // Keep outside-target absolute paths intact so scope validation rejects
      // them; safely normalize paths that are already under the target.
      if (relative && !relative.startsWith("../") && !path.isAbsolute(relative)) {
        return this.normalizeTargetPath(relative, targetDir);
      }
      return filePath;
    }
    const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const targetName = path.basename(targetDir).toLowerCase();
    const parts = normalized.split("/");
    if (parts[0]?.toLowerCase() === targetName && parts.length > 1) {
      const rewritten = parts.slice(1).join("/");
      this.audit.log("agent", `Removed duplicated target folder from generated path: ${filePath} → ${rewritten}`);
      return rewritten;
    }
    return filePath;
  }

  /** Workers whose primary responsibility is an edit must not silently succeed with no diff. */
  private workerMustProduceChanges(agentId: AgentId): boolean {
    return agentId === "refactor" || agentId === "style" || agentId === "inline" || agentId === "scaffold";
  }

  private isExplicitNewProjectRequest(prompt: string): boolean {
    return /\b(create|build|generate|scaffold|start)\b[\s\S]{0,80}\b(app|application|project|service|api|package|library|website|site)\b/i.test(prompt);
  }

  /**
   * Classify the prompt's intent: heuristics first, one small model call
   * for the ambiguous rest. Failures return undefined and the caller keeps
   * the historical routing — classification is an optimization, not a gate.
   */
  private async classifyPromptIntent(
    opts: { prompt: string; onProgress?: (phase: string, message: string) => void; conversationHistory?: ConversationTurn[] },
    cancellation: RunCancellation
  ): Promise<PromptIntent | undefined> {
    const enabled = vscode.workspace.getConfiguration("aiCodingOS.agents").get<boolean>("intentRouting", true);
    if (!enabled) return undefined;
    try {
      const followUp = !!(
        this.lastTargetDir && opts.conversationHistory?.some((turn) => turn.content.includes(this.lastTargetDir!))
      );
      const decision = await classifyIntent(
        opts.prompt,
        {
          hasWorkspace: (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
          followUpToGeneratedProject: followUp,
        },
        async (system, user) => {
          cancellation.throwIfCancelled();
          const { config } = await this.modelRouter.resolveDefault();
          const client = await this.llmFactory.getClient(config);
          const call = client.completeWithSystem
            ? client.completeWithSystem(system, user, { ...config, maxTokens: 8, temperature: 0 }, cancellation.signal)
            : client.complete(`${system}\n\n---\n\n${user}`, { ...config, maxTokens: 8, temperature: 0 }, undefined, cancellation.signal);
          return call;
        }
      );
      this.audit.log("agent", `Intent: ${decision.intent} (${decision.source})`);
      if (decision.source !== "heuristic") {
        opts.onProgress?.("routing", `Request classified as ${decision.intent}`);
      }
      return decision.intent;
    } catch (e: any) {
      if (isRunCancelledError(e)) throw e;
      this.audit.log("agent", `Intent classification failed (${e?.message ?? e}); using default routing`);
      return undefined;
    }
  }

  private rememberTargetDir(targetDir: string): void {
    this.lastTargetDir = targetDir;
    void this.ctx.workspaceState.update("aiCodingOS.lastTargetDir", targetDir);
  }

  /**
   * Collect the new project's location, name, and any extra requirements.
   *
   * A proper form in the editor area rather than two stacked quick inputs:
   * those appear at the top of the window away from where the user is
   * reading, showed no resulting path, and never warned about generating
   * into a folder that already had files in it.
   */
  private async promptForNewProjectTarget(
    prompt: string
  ): Promise<{ targetDir: string; additionalRequirements?: string; decisions?: Record<string, string> } | undefined> {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const defaultParent = workspaceRoot ? path.dirname(workspaceRoot) : require("os").homedir();
    // Choices the request left open are settled here rather than as separate
    // mid-run questions: one screen instead of one interruption per decision.
    const askOnForm = vscode.workspace.getConfiguration("aiCodingOS.agents").get<boolean>("allowQuestions", true);
    return ProjectSetupPanel.show({
      name: this.inferProjectName(prompt) ?? "new-project",
      parentDir: defaultParent,
      prompt,
      decisions: askOnForm ? openDecisions(prompt) : [],
    });
  }

  private inferProjectName(prompt: string): string | undefined {
    const named = prompt.match(/(?:called|named)\s+["']?([a-zA-Z0-9-_]+)/i);
    if (named) return named[1].toLowerCase();
    const app = prompt.match(/([a-zA-Z0-9-_]+)\s+(?:app|project|application)/i);
    return app?.[1]?.toLowerCase();
  }

  /** Full Architect → TaskGraph → multi-agent pipeline. */
  private async runArchitectPipeline(opts: {
    runId: string;
    prompt: string;
    modelOverride?: ModelConfig;
    onProgress?: (phase: string, message: string) => void;
    conversationHistory?: ConversationTurn[];
    roleId?: CatalogAgentId;
    targetDir?: string;
    cancellation: RunCancellation;
  }): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    // Create a shared message bus for this run — all agents communicate through it
    const bus = new AgentMessageBus(this.audit);
    this.busEmitter.fire({ runId: opts.runId, bus });

    // 1. Architect builds the graph (with access to the bus).
    //    The architect gets askUser: plan time is the cheapest moment to
    //    settle a design question — one batch beats six interruptions
    //    spread across a ten-minute run.
    let architectResult;
    try {
      architectResult = await this.runSingleAgent("architect", { ...opts, bus, cancellation: opts.cancellation, runId: opts.runId });
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      this.audit.log("agent", `Architect pipeline FAILED: ${msg}`);
      bus.dispose();
      throw new Error(`Architect agent failed: ${msg}`);
    }
    const taskGraph = architectResult.taskGraph;
    if (!taskGraph || taskGraph.nodes.length === 0) {
      if (this.isExplicitNewProjectRequest(opts.prompt) && opts.targetDir) {
        bus.dispose();
        return this.runSingleAgent("scaffold", { ...opts, roleId: "software-engineer" });
      }
      // No graph produced — return the architect's text directly
      bus.dispose();
      return { result: architectResult.result, diffs: architectResult.diffs };
    }
    // Note: graphEmitter.fire and executor callback are wired in step 1.7
    // (after all graph manipulation is complete).

    // Defend against planner variance: an explicit new-project request must
    // always enter the Scaffold flow, even if a model focused on the current
    // workspace and emitted only refactor nodes. Gated on targetDir: the
    // folder picker only ran when this run was actually classified as a
    // new project, so a regex match alone (a follow-up quoting the original
    // request, a pasted build error) must not inject a scaffold here.
    if (opts.targetDir && this.isExplicitNewProjectRequest(opts.prompt) && !taskGraph.nodes.some((node) => node.agentId === "scaffold")) {
      const scaffoldId = `node-scaffold-${Date.now()}`;
      taskGraph.nodes.unshift({
        id: scaffoldId,
        type: "scaffold",
        agentId: "scaffold",
        instanceId: `scaffold-${Date.now()}`,
        roleId: "software-engineer",
        domain: "general",
        displayName: "Scaffold New Project",
        readScopes: ["**"],
        writeScopes: ["**"],
        inputs: { prompt: opts.prompt },
        outputs: undefined,
        status: "pending",
        logs: ["Inserted by host because the user explicitly requested a new project."],
        dependsOn: [],
      });
      this.audit.log("agent", "Inserted Scaffold node for explicit new-project request");
    }

    // 1.5. If there are multiple scaffold nodes, merge them into one.
    //      The Architect sometimes produces several scaffold nodes for
    //      different parts of the project (e.g. "scaffold frontend" +
    //      "scaffold backend"). We merge their prompts into a single
    //      scaffold node so the user is only prompted for a folder once.
    const scaffoldNodes = taskGraph.nodes.filter((n) => n.agentId === "scaffold");
    if (scaffoldNodes.length > 1) {
      const mergedPrompt = scaffoldNodes
        .map((n) => typeof n.inputs?.prompt === "string" ? n.inputs.prompt : "")
        .filter(Boolean)
        .join("\n\n---\n\n");
      const firstScaffold = scaffoldNodes[0];
      firstScaffold.inputs = { prompt: mergedPrompt };
      const removeIds = new Set(scaffoldNodes.slice(1).map((n) => n.id));
      taskGraph.nodes = taskGraph.nodes.filter((n) => !removeIds.has(n.id));
      // Update dependsOn references
      for (const node of taskGraph.nodes) {
        if (node.dependsOn) {
          node.dependsOn = node.dependsOn.filter((id) => !removeIds.has(id));
        }
      }
      this.audit.log("agent", `Merged ${scaffoldNodes.length} scaffold nodes into one`);
    }

    // 1.6. If there's a scaffold node, make only root worker nodes depend
    //      on it so files exist before work begins. Downstream nodes already
    //      wait for those roots, so adding a direct scaffold edge to every
    //      node creates redundant and confusing graph edges.
    //      Also add a verifier node at the end to check the project works.
    const scaffoldNodeIds = taskGraph.nodes
      .filter((n) => n.agentId === "scaffold")
      .map((n) => n.id);
    if (scaffoldNodeIds.length > 0) {
      for (const node of taskGraph.nodes) {
        if (node.agentId === "scaffold") continue;
        if ((node.dependsOn?.length ?? 0) > 0) continue;
        node.dependsOn = [];
        for (const sid of scaffoldNodeIds) {
          node.dependsOn.push(sid);
        }
      }
      // Add a verifier node that depends on all other nodes
      const hasVerifier = taskGraph.nodes.some((n) => n.agentId === "verifier");
      if (!hasVerifier) {
        const allOtherIds = taskGraph.nodes.map((n) => n.id);
        taskGraph.nodes.push({
          id: `node-verify-${Date.now()}`,
          type: "verify",
          agentId: "verifier" as const,
          instanceId: `verifier-${Date.now()}`,
          roleId: "qa-engineer",
          domain: "general",
          displayName: "Verifier",
          readScopes: ["**"],
          writeScopes: [],
          inputs: { prompt: "Verify the generated project works: install dependencies, build, and run tests." },
          outputs: undefined,
          status: "pending" as const,
          logs: [],
          dependsOn: allOtherIds,
        });
        this.audit.log("agent", `Added verifier node to task graph`);
      }
      this.removeRedundantDependencies(taskGraph);
    }

    // Normalize model-provided scopes before the graph is rendered so the
    // Flow Graph reflects the actual execution plan from its first update.
    this.normalizeParallelWorkerScopes(taskGraph, opts.targetDir);
    this.removeRedundantDependencies(taskGraph);

    try {
      return await this.executeGraphAndSummarize(opts, taskGraph, bus);
    } finally {
      bus.dispose();
    }
  }

  /**
   * Execute a prepared task graph and build the run summary.
   *
   * Shared by the first pass (runArchitectPipeline) and retryFromNode: on a
   * retry the graph arrives with its successful nodes still "done", the
   * executor skips them, and their retained outputs are replayed into the
   * prompts of the re-run subtree exactly as on the first pass.
   */
  private async executeGraphAndSummarize(
    opts: {
      runId: string;
      prompt: string;
      onProgress?: (phase: string, message: string) => void;
      conversationHistory?: ConversationTurn[];
      targetDir?: string;
      cancellation: RunCancellation;
    },
    taskGraph: TaskGraph,
    bus: AgentMessageBus
  ): Promise<{ result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph; targetDir?: string }> {
    // Fire the task graph event AFTER all graph manipulation is complete,
    // so the flow graph shows the final graph (not the raw Architect output).
    taskGraph.id = opts.runId;
    this.graphEmitter.fire({ runId: opts.runId, graph: taskGraph });
    this.currentNodes = taskGraph.nodes;
    // Wire the executor's node update callback to fire our event
    this.executor.setNodeUpdateCallback((node) => {
      this.nodeUpdateEmitter.fire({ runId: opts.runId, node });
    });
    const pendingCount = taskGraph.nodes.filter((n) => n.status === "pending").length;
    opts.onProgress?.("executing", `Executing ${pendingCount} task graph node(s)…`);

    // Execute each node via the TaskGraphExecutor.
    // All nodes share the same bus, so agents can talk to each other.
    const allDiffs: DiffEntry[] = [];
    const allFiles: FileCreation[] = [];
    const outputs = new Map<string, string>();
    const logs: string[] = [];
    let scaffoldTargetDir: string | undefined = opts.targetDir;
    // On a retry, completed nodes carry their first-pass outputs — replay
    // them so downstream prompts see the same upstream results as before.
    for (const node of taskGraph.nodes) {
      if (node.status === "done" && typeof node.outputs?.text === "string") {
        outputs.set(node.id, node.outputs.text);
      }
    }

    // A single wedged worker must not stall the whole run: each node gets
    // its own deadline chained to the run's cancellation. A timeout fails
    // ONE node (its dependents are skipped, and it can be retried); it is
    // deliberately not a run cancellation.
    const nodeTimeoutMs = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.agents").get<number>("nodeTimeoutMs", 600000)
    );

    this.validateTaskGraph(taskGraph);

    await this.executor.execute(taskGraph, async (node) => {
      opts.cancellation.throwIfCancelled();
      const nodeAgentId = node.agentId as AgentId;
      const instance = this.toAgentInstance(node);
      const nodePrompt = typeof node.inputs?.prompt === "string" ? node.inputs.prompt : "";
      // Inject upstream outputs into the prompt
      let prompt = nodePrompt;
      if (node.dependsOn && node.dependsOn.length > 0) {
        const upstream = node.dependsOn
          .map((id) => outputs.get(id))
          .filter(Boolean)
          .join("\n\n---\n\n");
        if (upstream) prompt = `Upstream results:\n${upstream}\n\n---\n\nTask:\n${prompt}`;
      }
      opts.onProgress?.("executing", `Running ${instance.displayName}…`);
      const nodeGuard = childCancellation(opts.cancellation, nodeTimeoutMs);
      let res;
      try {
        res = await this.runSingleAgent(nodeAgentId, {
          prompt,
          onProgress: opts.onProgress,
          bus,
          targetDir: scaffoldTargetDir,
          roleId: instance.roleId,
          instance,
          conversationHistory: opts.conversationHistory,
          cancellation: nodeGuard.cancellation,
          // Enables askUser for this worker, and lets a question pause the
          // node's deadline instead of racing it.
          runId: opts.runId,
          nodeGuard,
        });
      } catch (error: any) {
        // A node-level timeout must fail this node, not cancel the run —
        // rethrowing the cancellation error would abort every sibling.
        if (nodeGuard.timedOut() && !opts.cancellation.cancelled) {
          const seconds = Math.round(nodeTimeoutMs / 1000);
          this.audit.log("agent", `Node ${node.id} (${instance.displayName}) timed out after ${seconds}s`);
          throw new Error(`Timed out after ${seconds}s (aiCodingOS.agents.nodeTimeoutMs). Use "Retry from here" in the Flow Graph to run it again.`);
        }
        throw error;
      } finally {
        nodeGuard.dispose();
      }
      outputs.set(node.id, res.result);
      if (res.targetDir) {
        scaffoldTargetDir = res.targetDir;
        this.rememberTargetDir(res.targetDir);
        // A model may have emitted absolute scope patterns before the folder
        // picker completed. Rebase remaining worker scopes onto the selected
        // target before they begin execution.
        this.normalizeParallelWorkerScopes(taskGraph, scaffoldTargetDir);
        this.removeRedundantDependencies(taskGraph);
      }
      logs.push(`[${node.id}] ${instance.displayName} (${nodeAgentId}): ${res.result.slice(0, 200)}`);
      if (res.diffs) allDiffs.push(...res.diffs);
      if (res.files) allFiles.push(...res.files);
      node.outputs = { text: res.result };
      node.logs.push(`completed: ${res.result.length} chars`);
      // Workers that must edit already throw when they produce nothing, but
      // agents like Test may legitimately return prose. Say so on the node
      // so "done" is not mistaken for "wrote something".
      if ((res.diffs?.length ?? 0) === 0 && (res.files?.length ?? 0) === 0) {
        node.logs.push("no file changes produced");
      }
    }, opts.cancellation);

    // 3. Guardrails validate the combined diff set
    //    Skip if any scaffold node exists (scaffold already wrote files
    //    and individual agents already passed guardrails). Only validate
    //    the combined set for non-scaffold pipelines.
    const hasScaffoldNode = taskGraph.nodes.some((n) => n.agentId === "scaffold");
    this.audit.log("agent", `Pipeline summary: allDiffs=${allDiffs.length}, allFiles=${allFiles.length}, hasScaffold=${hasScaffoldNode}`);
    let guardrailWarning: string | undefined;
    let forceApproval = false;
    if (allDiffs.length > 0 && !hasScaffoldNode) {
      const validation = await this.guardrails.validate(allDiffs, "architect");
      if (!validation.allowed) {
        throw new Error(`Guardrails blocked the combined changes: ${validation.reason ?? "policy violation"}`);
      }
      guardrailWarning = validation.warning;
      if (validation.requiresExplicitApproval) forceApproval = true;
      if (guardrailWarning) {
        this.audit.log("guardrail", guardrailWarning);
        opts.onProgress?.("guardrail", guardrailWarning);
      }
    } else if (allDiffs.length > 0 && hasScaffoldNode) {
      // For scaffold pipelines, just log the combined count without blocking
      this.audit.log("guardrail", `Combined pipeline produced ${allDiffs.length} diffs (scaffold pipeline — skipping combined validation)`, {
        files: allFiles.length,
      });
    }

    // 3.5. Apply non-scaffold diffs to disk.
    //      For non-scaffold pipelines (e.g. refactor adding a README),
    //      the diffs passed guardrails but were never written to disk.
    //      We apply them now so the user sees the changes immediately.
    //      If requireApproval is true, we mark diffs as approved=false
    //      and send them to the webview for user approval instead.
    if (allDiffs.length > 0 && !hasScaffoldNode) {
      const requireApproval = vscode.workspace
        .getConfiguration("aiCodingOS.guardrails")
        .get<boolean>("requireApproval", true);
      const autoApproveLowRisk = vscode.workspace
        .getConfiguration("aiCodingOS.guardrails")
        .get<boolean>("autoApproveLowRisk", false);
      const risk = this.guardrails.assessRisk(allDiffs);
      // An over-limit change must never slip through on the low-risk rule —
      // the whole point of surfacing it is that a human looks at it.
      const shouldAutoApply = !forceApproval && (!requireApproval || (autoApproveLowRisk && risk.level === "low"));
      if (shouldAutoApply) {
        const approved = allDiffs.map((d) => ({ ...d, approved: true }));
        const results = await this.guardrails.applyApproved(approved);
        const okCount = results.filter((r) => r.ok).length;
        const failCount = results.filter((r) => !r.ok).length;
        this.audit.log("agent", `Applied ${okCount} diff(s) to disk${failCount ? `, ${failCount} failed` : ""}`);
        // Mark diffs as applied so the summary reflects it
        for (const d of allDiffs) d.approved = true;
      } else {
        this.audit.log("agent", `${allDiffs.length} diff(s) awaiting user approval (open Task Graph view to approve)`);
      }
    }

    // 4. Summarize — include the agent conversation log
    const conversation = bus.getAll();
    const unsuccessfulNodes = taskGraph.nodes.filter((n) => n.status === "failed" || n.status === "skipped");
    const developerNextSteps = this.buildDeveloperNextSteps(allDiffs, taskGraph, outputs);
    // The Flow Graph's "Next steps" panel shows the same handoff, rendered
    // with commands as code, so the answer to "how do I run this?" lives
    // where the user watches the run finish.
    this.setupStepsEmitter.fire({ runId: opts.runId, steps: developerNextSteps });
    const summary = [
      ...(guardrailWarning ? [`> ⚠️ ${guardrailWarning}`, ""] : []),
      "## Execution plan",
      ...taskGraph.nodes.map((node) => `- ${node.displayName ?? node.id}: ${node.status}`),
      "",
      "## Task graph execution",
      ...logs.map((l) => `- ${l}`),
      ...(unsuccessfulNodes.length > 0
        ? [
            "",
        "## Unsuccessful nodes",
        ...unsuccessfulNodes.map((n) =>
              `- ${n.id} (${n.agentId}): ${n.logs.slice(-2).join(" | ")}`
            ),
          ]
        : []),
      "",
      ...(conversation.length > 0
        ? [
            "## Agent conversation",
            ...conversation.map(
              (m) => `- [${m.from} → ${m.to}] ${m.kind}: ${m.text}`
            ),
            "",
          ]
        : []),
      allDiffs.length > 0
        ? (allDiffs.every((d) => d.approved)
            ? `## Applied changes (${allDiffs.length} files — written to disk)`
            : `## Proposed changes (${allDiffs.length} files — awaiting approval)`)
        : "## No file changes proposed",
      "",
      "## Developer next steps",
      // Steps can be multi-line (a fenced command block under the
      // instruction). Indent continuation lines so the markdown list holds
      // together and the sidebar's re-parse can find the step boundaries.
      ...developerNextSteps.map((step) => `- ${step.split("\n").join("\n  ")}`),
      "",
      ...(allFiles.length > 0 || hasScaffoldNode
        ? [
            `## Project location`,
            `Files were written to: \`${scaffoldTargetDir ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "(unknown)"}\``,
          ]
        : []),
    ].join("\n");

    this.audit.log("agent", `Architect pipeline completed`, {
      nodes: taskGraph.nodes.length,
      diffs: allDiffs.length,
      files: allFiles.length,
      messages: conversation.length,
    });

    // 5. Surface the scaffolded project folder.
    //    With a workspace already open, adding the folder is cheap and
    //    restart-free, so do it now. In an EMPTY window it must wait:
    //    approval, post-approval verification, and healing all run after
    //    this point, and the open-project offer (which can reload the
    //    window) must not race them — runPrompt/resumeAfterApproval fire it
    //    once nothing is pending.
    if (scaffoldTargetDir) {
      if ((vscode.workspace.workspaceFolders?.length ?? 0) > 0) {
        await this.addFolderToWorkspace(scaffoldTargetDir);
      } else {
        this.pendingProjectOffer = scaffoldTargetDir;
        this.audit.log("agent", `Scaffold: project offer for ${scaffoldTargetDir} deferred until the run completes`);
      }
    }

    // Retain what a retry needs. Node outputs live on the graph nodes, so a
    // failed node can be re-run against its siblings' real first-pass work.
    if (taskGraph.nodes.some((n) => n.status === "failed" || n.status === "skipped")) {
      this.retryableRuns.set(opts.runId, {
        prompt: opts.prompt,
        conversationHistory: opts.conversationHistory,
        targetDir: scaffoldTargetDir,
        taskGraph,
      });
      this.pruneRetryableRuns();
    } else {
      this.retryableRuns.delete(opts.runId);
    }
    this.persistHook?.();

    return { result: summary, diffs: allDiffs, files: allFiles, taskGraph, targetDir: scaffoldTargetDir };
  }

  /** Keep only the most recent retryable runs; this is session state, not a database. */
  private pruneRetryableRuns(): void {
    const MAX = 5;
    while (this.retryableRuns.size > MAX) {
      const oldest = this.retryableRuns.keys().next().value;
      if (oldest === undefined) break;
      this.retryableRuns.delete(oldest);
    }
  }

  /** Create a concise, actionable developer handoff from worker output and changed manifests. */
  private buildDeveloperNextSteps(diffs: DiffEntry[], taskGraph: TaskGraph, _outputs: Map<string, string>): string[] {
    const steps: string[] = [];
    const pending = diffs.filter((diff) => !diff.approved);
    if (pending.length > 0) {
      steps.push("Approve or reject the proposed changes in the VS Code confirmation dialog.");
    }

    // Stack-aware setup: derived from the files that exist, not from command
    // names spotted in prose. Answers venv/install/run for every package the
    // run produced, with commands as fenced markdown the UI renders as code.
    try {
      const generated = diffs
        .filter((diff) => diff.after !== "")
        .map((diff) => ({ path: diff.filePath.replace(/\\/g, "/"), content: diff.after }));
      steps.push(...formatStepsMarkdown(buildSetupSteps(generated)));
    } catch (e: any) {
      this.audit.log("agent", `Setup-step derivation failed (${e?.message ?? e})`);
    }

    // Non-obvious scripts a manifest declares (db init/seed/migrate).
    const commands = new Set<string>();
    for (const diff of diffs) {
      if (!/package\.json$/i.test(diff.filePath)) continue;
      try {
        const pkg = JSON.parse(diff.after);
        for (const script of Object.keys(pkg.scripts ?? {})) {
          if (/(?:init|seed|migrate).*(?:db|database)|(?:db|database).*(?:init|seed|migrate)/i.test(script)) {
            const directory = path.dirname(diff.filePath).replace(/\\/g, "/");
            commands.add(`${directory === "." ? "" : `(in \`${directory}\`) `}\`npm run ${script}\``);
          }
        }
      } catch {
        // A malformed manifest is reported by runtime verification instead.
      }
    }
    for (const command of Array.from(commands).slice(0, 5)) {
      steps.push(`Run ${command}.`);
    }

    if (taskGraph.nodes.some((node) => node.agentId === "verifier" && node.status === "done")) {
      steps.push("Local build and verification checks completed; review the verifier output for stack-specific details.");
    }
    if (diffs.some((diff) => /README\.md$/i.test(diff.filePath))) {
      steps.push("Review the updated README for project-specific setup and usage instructions.");
    }
    if (steps.length === 0) {
      steps.push("Review the completed worker outputs and verifier report before taking further action.");
    }
    return steps;
  }

  /**
   * Let every worker read the whole project.
   *
   * Write scopes are what keep parallel workers from colliding. Read scopes
   * only decide what a worker is allowed to look at, and narrowing them is
   * actively harmful: a frontend worker scoped to `client/**` cannot open the
   * shared API contract it was told to implement against, so it invents the
   * interface instead and the build fails on a symbol that was never
   * exported. Planners emit these narrow read scopes by default, so repair
   * them here rather than relying on the prompt.
   */
  private widenReadScope(node: TaskGraphNode): void {
    const declared = node.readScopes ?? [];
    if (declared.some((scope) => scope === "**")) return;
    node.readScopes = ["**"];
    if (declared.length > 0) {
      node.logs.push(`Read scope widened to ** (was ${declared.join(", ")}) so shared contracts stay readable`);
    }
  }

  private toAgentInstance(node: TaskGraphNode): AgentInstance {
    return {
      instanceId: node.instanceId ?? `${node.agentId}-${node.id}`,
      workerId: node.agentId,
      roleId: node.roleId ?? "auto",
      nodeId: node.id,
      displayName: node.displayName ?? node.agentId,
      domain: node.domain ?? "general",
      // An empty array is not "no restriction", it is "nothing is readable" —
      // assertScope throws on every path. Treat it as unset.
      readScopes: node.readScopes?.length ? node.readScopes : ["**"],
      writeScopes: node.writeScopes ?? [],
    };
  }

  /**
   * Remove direct dependencies already implied by another dependency.
   * Example: when backend and frontend both depend on scaffold, integration
   * should depend on backend/frontend, not also directly on scaffold.
   */
  private removeRedundantDependencies(taskGraph: TaskGraph): void {
    const byId = new Map(taskGraph.nodes.map((node) => [node.id, node]));
    const dependsOnTransitively = (nodeId: string, ancestorId: string, seen = new Set<string>()): boolean => {
      if (nodeId === ancestorId || seen.has(nodeId)) return nodeId === ancestorId;
      seen.add(nodeId);
      const node = byId.get(nodeId);
      return (node?.dependsOn ?? []).some((dependency) => dependsOnTransitively(dependency, ancestorId, seen));
    };
    for (const node of taskGraph.nodes) {
      const dependencies = node.dependsOn ?? [];
      node.dependsOn = dependencies.filter(
        (dependency) => !dependencies.some(
          (other) => other !== dependency && dependsOnTransitively(other, dependency)
        )
      );
    }
  }

  /** Validate dependencies, unique instances, and parallel write ownership. */
  private validateTaskGraph(taskGraph: TaskGraph): void {
    const nodeIds = new Set(taskGraph.nodes.map((node) => node.id));
    const instances = new Set<string>();
    for (const node of taskGraph.nodes) {
      const instance = this.toAgentInstance(node);
      if (instances.has(instance.instanceId)) {
        throw new Error(`Duplicate worker instance ID: ${instance.instanceId}`);
      }
      instances.add(instance.instanceId);
      for (const dependency of node.dependsOn ?? []) {
        if (!nodeIds.has(dependency)) throw new Error(`Unknown dependency ${dependency} on node ${node.id}`);
      }
    }
    // Scope conflicts should already have been normalized or serialized.
    // Keep this final check as a guard against malformed future graph input.
    for (let i = 0; i < taskGraph.nodes.length; i++) {
      for (let j = i + 1; j < taskGraph.nodes.length; j++) {
        const left = taskGraph.nodes[i];
        const right = taskGraph.nodes[j];
        const serialized = this.nodeDependsOn(taskGraph, left.id, right.id) || this.nodeDependsOn(taskGraph, right.id, left.id);
        if (serialized) continue;
        const overlap = this.scopesOverlap(left.writeScopes ?? [], right.writeScopes ?? []);
        if (overlap && left.domain !== "integration" && right.domain !== "integration" && left.agentId !== "scaffold" && right.agentId !== "scaffold") {
          throw new Error(`Parallel worker scopes overlap: ${left.instanceId} and ${right.instanceId}`);
        }
      }
    }
  }

  /**
   * Repair model-emitted broad scopes before scheduling. Models vary in how
   * strictly they follow the scope schema; a valid full-stack request should
   * not fail merely because a planner emitted `**` for both domain workers.
   *
   * The one rule that must survive every future edit here: **a specific
   * scope is the plan's intent — repair only what is broad, empty, or
   * mis-rooted, never replace specifics with domain defaults.** An earlier
   * version unioned canonical scopes into every domain worker and then
   * "resolved" the guaranteed overlap by resetting BOTH workers to
   * canonical, which destroyed a renderer-library worker's
   * `packages/questionnaire-renderer/**` and killed the whole run when the
   * worker then did exactly what its prompt said.
   */
  private normalizeParallelWorkerScopes(taskGraph: TaskGraph, targetDir?: string): void {
    for (const node of taskGraph.nodes) {
      if (targetDir) {
        node.readScopes = this.normalizeScopePatterns(node.readScopes ?? ["**"], targetDir);
        node.writeScopes = this.normalizeScopePatterns(node.writeScopes ?? [], targetDir);
      }
      this.widenReadScope(node);
      if (node.agentId === "scaffold") {
        // Scaffold owns the selected target directory. Model-provided scopes
        // such as "full-stack-03/**" are redundant and become incorrect once
        // the host strips the duplicated target-folder path prefix.
        const current = node.writeScopes ?? [];
        if (current.join("|") !== "**") {
          node.writeScopes = ["**"];
          node.logs.push("Write scope normalized to entire selected target (**)");
        }
        continue;
      }
      const plan = planWriteScopes(node.writeScopes ?? [], this.canonicalDomainWriteScopes(node));
      if (plan.changed) {
        node.writeScopes = plan.scopes;
        node.logs.push(`Write scope normalized to ${plan.scopes.join(", ")} (${plan.reason})`);
      }
    }

    for (let i = 0; i < taskGraph.nodes.length; i++) {
      for (let j = i + 1; j < taskGraph.nodes.length; j++) {
        const left = taskGraph.nodes[i];
        const right = taskGraph.nodes[j];
        if (this.nodeDependsOn(taskGraph, left.id, right.id) || this.nodeDependsOn(taskGraph, right.id, left.id)) continue;
        if (!this.scopesOverlap(left.writeScopes ?? [], right.writeScopes ?? [])) continue;

        // Two workers genuinely claim the same paths. Serializing preserves
        // both workers' intent at the cost of parallelism; rewriting their
        // scopes preserves parallelism at the cost of correctness. Intent
        // wins — a serialized run finishes, a mis-scoped one dies.
        right.dependsOn = right.dependsOn ?? [];
        if (!right.dependsOn.includes(left.id)) {
          right.dependsOn.push(left.id);
          right.logs.push(`Serialized after ${left.displayName ?? left.id} because write scopes overlap`);
          this.audit.log("agent", `Serialized conflicting workers: ${left.instanceId} → ${right.instanceId}`);
        }
      }
    }
  }

  private canonicalDomainWriteScopes(node: TaskGraphNode): string[] | undefined {
    if (node.agentId === "scaffold") return ["**"];
    // A frontend worker may own the root workspace manifest when no separate
    // integration worker has claimed it. If another worker also claims it,
    // normalizeParallelWorkerScopes serializes the conflicting work.
    if (node.domain === "frontend") return ["client/**", "frontend/**", "package.json"];
    if (node.domain === "backend") return ["server/**", "backend/**"];
    if (node.domain === "data") return ["data/**", "db/**", "migrations/**"];
    return undefined;
  }

  /** Convert model-provided absolute or duplicated-target scope patterns to target-relative globs. */
  private normalizeScopePatterns(scopes: string[], targetDir: string): string[] {
    return Array.from(new Set(scopes.map((scope) => this.normalizeScopePattern(scope, targetDir))));
  }

  private normalizeScopePattern(scope: string, targetDir: string): string {
    if (!scope || scope === "**") return scope;
    const normalized = scope.replace(/\\/g, "/").replace(/^\.\//, "");
    const suffixMatch = normalized.match(/(\/\*\*|\/\*)$/);
    const suffix = suffixMatch?.[1] ?? "";
    const base = suffix ? normalized.slice(0, -suffix.length) : normalized;
    let relativeBase = base;
    if (path.isAbsolute(base)) {
      const relative = path.relative(targetDir, base).replace(/\\/g, "/");
      if (relative && !relative.startsWith("../") && !path.isAbsolute(relative)) {
        relativeBase = relative;
      } else {
        return scope;
      }
    }
    const targetName = path.basename(targetDir).toLowerCase();
    const parts = relativeBase.split("/");
    if (parts[0]?.toLowerCase() === targetName && parts.length > 1) {
      relativeBase = parts.slice(1).join("/");
    }
    return `${relativeBase}${suffix}`;
  }

  private scopesOverlap(left: string[], right: string[]): boolean {
    return left.some((leftScope) => right.some((rightScope) => {
      if (leftScope === "**" || rightScope === "**") return true;
      if (leftScope === rightScope) return true;
      const leftRoot = leftScope.replace(/\*+$/, "").replace(/\/$/, "");
      const rightRoot = rightScope.replace(/\*+$/, "").replace(/\/$/, "");
      return Boolean(leftRoot && rightRoot && (leftRoot.startsWith(rightRoot) || rightRoot.startsWith(leftRoot)));
    }));
  }

  private nodeDependsOn(taskGraph: TaskGraph, nodeId: string, dependencyId: string, seen = new Set<string>()): boolean {
    if (nodeId === dependencyId || seen.has(nodeId)) return nodeId === dependencyId;
    seen.add(nodeId);
    const node = taskGraph.nodes.find((candidate) => candidate.id === nodeId);
    return (node?.dependsOn ?? []).some((dependency) => this.nodeDependsOn(taskGraph, dependency, dependencyId, seen));
  }

  /**
   * Add a folder to the VS Code workspace and reveal it in the Explorer.
   * If this is the first workspace folder (no existing workspace), VS Code
   * will restart the extension host — this is safe to do after the pipeline
   * completes, but would be fatal mid-pipeline.
   */
  private async addFolderToWorkspace(targetDir: string): Promise<void> {
    const folderUri = vscode.Uri.file(targetDir);
    const alreadyInWorkspace = vscode.workspace.workspaceFolders?.some(
      (f) => f.uri.fsPath === targetDir
    );
    if (alreadyInWorkspace) {
      this.audit.log("agent", `Scaffold: ${targetDir} already in workspace`);
      return;
    }
    // Adding the FIRST workspace folder restarts the extension host — which
    // wipes the Output channel, drops any pending approval continuation, and
    // loses the in-memory generation context. In an empty window the project
    // is never auto-added: defer to the end-of-run modal offer instead
    // (maybeOfferGeneratedProject), which fires only when nothing is pending.
    if ((vscode.workspace.workspaceFolders?.length ?? 0) === 0) {
      this.audit.log(
        "agent",
        `Scaffold: ${targetDir} not auto-added — no workspace is open; deferring the open-project offer to run completion`
      );
      this.pendingProjectOffer = targetDir;
      return;
    }
    const added = vscode.workspace.updateWorkspaceFolders(
      vscode.workspace.workspaceFolders?.length ?? 0,
      0,
      { uri: folderUri, name: path.basename(targetDir) }
    );
    if (added) {
      this.audit.log("agent", `Scaffold: added ${targetDir} to workspace`);
      // Reveal the new folder in the Explorer so the user sees it.
      // NOTE: We intentionally do NOT open any generated file in the editor
      // here. Opening a file steals focus from whatever view the user is
      // currently on (e.g. the Flow Graph), which gives the false
      // impression that the job is done. The Explorer reveal is enough to
      // surface the new project without disrupting the user's context.
      try {
        await vscode.commands.executeCommand("revealInExplorer", folderUri);
      } catch {
        // revealInExplorer may fail if the Explorer view isn't ready yet
      }
    } else {
      this.audit.log("agent", `Scaffold: failed to add ${targetDir} to workspace`);
    }
  }

  private load(): void {
    try {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const fs = require("fs");
      const workspaceConfigs: unknown[] = [];
      if (root) {
        const agentsDir = require("path").join(root, ".ai-coding", "agents");
        if (fs.existsSync(agentsDir)) {
          for (const f of fs.readdirSync(agentsDir)) {
            if (!f.endsWith(".json")) continue;
            workspaceConfigs.push(JSON.parse(fs.readFileSync(require("path").join(agentsDir, f), "utf8")));
          }
        }
      }
      // Workspace files remain supported, then global preferences win so a
      // user-selected model follows them across reopened/multi-root sessions.
      for (const config of workspaceConfigs) this.applyPersistedAgentConfig(config);
      const globalConfigs = this.ctx.globalState.get<unknown[]>("aiCodingOS.agentConfigs", []);
      for (const config of globalConfigs) this.applyPersistedAgentConfig(config);
    } catch {
      // ignore
    }
  }

  private applyPersistedAgentConfig(value: unknown): void {
    const config = value as Partial<AgentConfig>;
    if (!config?.id || !Object.prototype.hasOwnProperty.call(DEFAULT_AGENTS, config.id)) {
      if (config?.id) this.audit.log("agent", `Ignored unknown persisted worker config: ${config.id}`);
      return;
    }
    const workerId = config.id as WorkerAgentId;
    const defaultConfig = DEFAULT_AGENTS[workerId];
    const modelDiffersFromDefault = Boolean(
      config.modelConfig &&
      (config.modelConfig.provider !== defaultConfig.modelConfig.provider || config.modelConfig.modelId !== defaultConfig.modelConfig.modelId)
    );
    this.agents.set(workerId, {
      ...defaultConfig,
      ...config,
      modelConfig: { ...defaultConfig.modelConfig, ...config.modelConfig },
      // Migrate older persisted custom model choices to pinned selections.
      modelPinned: config.modelPinned ?? modelDiffersFromDefault,
    });
  }

  private persist(): void {
    void this.ctx.globalState.update("aiCodingOS.agentConfigs", Array.from(this.agents.values()));
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return;
    const fs = require("fs");
    const path = require("path");
    const dir = path.join(root, ".ai-coding", "agents");
    fs.mkdirSync(dir, { recursive: true });
    for (const agent of this.agents.values()) {
      fs.writeFileSync(path.join(dir, `${agent.id}.json`), JSON.stringify(agent, null, 2));
    }
  }

  dispose(): void {
    this.emitter.dispose();
    this.graphEmitter.dispose();
    this.busEmitter.dispose();
    this.setupStepsEmitter.dispose();
  }
}
