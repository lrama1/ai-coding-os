import * as vscode from "vscode";
import { IndexService } from "../indexing/indexService";
import { ContextManager } from "../context/contextManager";
import { ModelRouter } from "../llm/modelRouter";
import { AgentHost } from "../orchestration/agentHost";
import { Guardrails } from "../orchestration/guardrails";
import { AuditLog } from "../orchestration/auditLog";
import { LogChannel } from "./logChannel";
import { FlowGraphViewProvider } from "./flowGraphViewProvider";
import { HostMessage, WebviewMessage, Provider, ChatSession, SidebarSection } from "../shared/types";
import { MSG } from "../shared/constants";
import { decideAutoApprove } from "../orchestration/remediationApproval";
import { ChatSessionStore } from "./chatSessionStore";
import { listContextEntries, toggleContextPath } from "./contextTreeData";
import { readSettings, saveSettings } from "./settingsData";

interface Deps {
  indexService: IndexService;
  contextManager: ContextManager;
  modelRouter: ModelRouter;
  agentHost: AgentHost;
  guardrails: Guardrails;
  audit: AuditLog;
  logChannel: LogChannel;
  flowGraphView: FlowGraphViewProvider;
  sessionStore: ChatSessionStore;
}

/**
 * PromptSidebarProvider — registers the main prompt UI as a sidebar
 * WebviewView (Copilot-style), plus secondary panels for context picker,
 * agent config, key management, and task graph.
 *
 * The sidebar view is registered via package.json `views` with `type: "webview"`.
 */
export class PromptSidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private contextPickerPanel: vscode.WebviewPanel | undefined;
  private agentConfigPanel: vscode.WebviewPanel | undefined;
  private keyMgmtPanel: vscode.WebviewPanel | undefined;
  private taskGraphPanel: vscode.WebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  /**
   * The file paths the user approved in the current approval session, and
   * how many remediation rounds may still be fast-tracked against them.
   * Reset on every explicit (modal) approval; consumed by auto-approvals.
   */
  private approvedFilePaths: string[] = [];
  private autoApproveRoundsLeft = 0;
  /** Questions already nudged about, so one question yields one toast. */
  private readonly nudgedQuestionIds = new Set<string>();

  constructor(private ctx: vscode.ExtensionContext, private deps: Deps) {
    // Push status updates to the active sidebar view
    this.deps.indexService.onStatusChange((status) => this.broadcast({ type: "index-status", status }));
    this.deps.contextManager.onProfilesChange((profiles) => {
      this.broadcast({ type: "context-profiles", profiles, activeId: this.deps.contextManager.getActive()?.id });
      // A profile edit changes checked states anywhere in the Context tree.
      this.broadcast({ type: "context-tree-changed" });
    });
    this.deps.agentHost.onAgentsChange(() => this.broadcastAgents());
    // Forward audit log entries to the webview for the log panel AND
    // to the VS Code Output channel so logs appear in the standard
    // Output panel (alongside Problems, Terminal, etc.).
    this.deps.audit.onEntry((entry) => {
      this.broadcast({ type: "audit-entry", category: entry.category, message: entry.message });
      this.deps.logChannel.appendAudit(entry);
    });
    // Follow-up questions are answered in the panel as stacked cards —
    // parallel workers can ask at once, which a modal cannot represent.
    this.deps.agentHost.onQuestionsChange((questions) => {
      this.broadcast({ type: "pending-questions", questions });
      this.nudgeIfHidden(questions);
    });
  }

  /**
   * When a question arrives and the panel is not visible, route the user to
   * it with ONE non-modal notification. The question itself stays in the
   * panel: a modal would steal focus, could not stack with a second
   * question, and would lose the answer if dismissed.
   */
  private nudgeIfHidden(questions: import("../shared/types").AgentQuestion[]): void {
    if (questions.length === 0) return;
    if (this.view?.visible) return;
    const newest = questions[questions.length - 1];
    if (this.nudgedQuestionIds.has(newest.id)) return;
    this.nudgedQuestionIds.add(newest.id);
    void vscode.window
      .showInformationMessage(`${newest.askedBy} needs a decision: ${newest.question}`, "Open Panel")
      .then((choice) => {
        if (choice === "Open Panel") void vscode.commands.executeCommand("aiCodingOS.prompt.focus");
      });
  }

  /** Called by VS Code when the sidebar webview view is first shown. */
  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.ctx.extensionUri],
    };
    view.webview.html = this.getHtml(view.webview, "sidebar");
    view.webview.onDidReceiveMessage(
      (msg: WebviewMessage) => this.onMessage(msg, view),
      null,
      this.ctx.subscriptions
    );
    view.onDidDispose(() => {
      this.view = undefined;
    });
    await this.sendInitialState(view);
  }

  /** Reveal the sidebar view (used by the "Open Prompt Panel" command). */
  async openOrReveal(): Promise<vscode.WebviewView | undefined> {
    if (this.view) {
      this.view.show(true);
      return this.view;
    }
    await vscode.commands.executeCommand("aiCodingOS.prompt.focus");
    return this.view;
  }

  /**
   * Reveal the sidebar and expand one accordion section (Chat, Context,
   * Index, Agents or Settings). Used by commands that used to focus the
   * dedicated native views.
   */
  async revealSection(section: SidebarSection): Promise<void> {
    await this.openOrReveal();
    this.broadcast({ type: "expand-section", section });
  }

  /** Refresh the Context section (e.g. after a workspace folder change). */
  refreshContextViews(): void {
    this.broadcast({ type: "context-profiles", profiles: this.deps.contextManager.list(), activeId: this.deps.contextManager.getActive()?.id });
    this.broadcast({ type: "context-tree-changed" });
  }

  /** Re-send the agents list (e.g. after env-key provider detection changes effective models). */
  refreshAgents(): void {
    void this.broadcastAgents();
  }

  /** Broadcast the latest detected API keys to all open webviews (Settings BYOK, Key Management). */
  broadcastDetectedKeys(): void {
    this.broadcast({ type: "detected-keys", keys: this.deps.modelRouter.getDetectedKeys() });
  }

  openContextPicker(): void {
    if (this.contextPickerPanel) {
      this.contextPickerPanel.reveal();
      return;
    }
    this.contextPickerPanel = this.createPanel("Context Picker — AI Coding OS", "context");
    this.contextPickerPanel.onDidDispose(
      () => (this.contextPickerPanel = undefined),
      null,
      this.ctx.subscriptions
    );
  }

  openAgentConfig(): void {
    if (this.agentConfigPanel) {
      this.agentConfigPanel.reveal();
      return;
    }
    this.agentConfigPanel = this.createPanel("Agent Config — AI Coding OS", "agents");
    this.agentConfigPanel.onDidDispose(
      () => (this.agentConfigPanel = undefined),
      null,
      this.ctx.subscriptions
    );
  }

  openKeyManagement(): void {
    if (this.keyMgmtPanel) {
      this.keyMgmtPanel.reveal();
      return;
    }
    this.keyMgmtPanel = this.createPanel("Key Management — AI Coding OS", "keys");
    this.keyMgmtPanel.onDidDispose(
      () => (this.keyMgmtPanel = undefined),
      null,
      this.ctx.subscriptions
    );
  }

  openTaskGraph(): void {
    if (this.taskGraphPanel) {
      this.taskGraphPanel.reveal();
      return;
    }
    this.taskGraphPanel = this.createPanel("Task Graph — AI Coding OS", "taskgraph");
    this.taskGraphPanel.onDidDispose(
      () => (this.taskGraphPanel = undefined),
      null,
      this.ctx.subscriptions
    );
  }

  private createPanel(title: string, view: string): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      "aiCodingOS." + view,
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.ctx.extensionUri],
      }
    );
    panel.webview.html = this.getHtml(panel.webview, view);
    panel.webview.onDidReceiveMessage(
      (msg: WebviewMessage) => this.onMessage(msg, panel),
      null,
      this.ctx.subscriptions
    );
    this.sendInitialState(panel);
    return panel;
  }

  /**
   * Build a map of agentId → effective model config (after env-key
   * provider override). This lets the webview show the actual
   * provider/model that will be used at runtime, not the raw
   * configured default.
   */
  private async buildEffectiveModels(): Promise<Record<string, { provider: Provider; modelId: string; source: string }>> {
    const agents = this.deps.agentHost.list();
    const out: Record<string, { provider: Provider; modelId: string; source: string }> = {};
    for (const a of agents) {
      try {
        const { config, source } = await this.deps.modelRouter.resolveForDisplay(a.modelConfig, { modelPinned: a.modelPinned });
        out[a.id] = { provider: config.provider, modelId: config.modelId, source };
      } catch {
        // ignore — fall back to raw config
      }
    }
    return out;
  }

  /** Broadcast agents list with effective models to all open webviews. */
  private async broadcastAgents(): Promise<void> {
    const agents = this.deps.agentHost.list();
    const effectiveModels = await this.buildEffectiveModels();
    this.broadcast({ type: "agents", agents, effectiveModels });
  }

  /** Send agents list with effective models to a specific webview. */
  private async sendAgents(target: vscode.WebviewView | vscode.WebviewPanel): Promise<void> {
    const agents = this.deps.agentHost.list();
    const effectiveModels = await this.buildEffectiveModels();
    this.post(target, { type: "agents", agents, effectiveModels });
  }

  private async sendInitialState(target: vscode.WebviewView | vscode.WebviewPanel): Promise<void> {
    this.post(target, { type: "index-status", status: this.deps.indexService.getStatus() });
    this.post(target, { type: "context-profiles", profiles: this.deps.contextManager.list(), activeId: this.deps.contextManager.getActive()?.id });
    await this.sendAgents(target);
    this.post(target, { type: "roles", roles: this.deps.agentHost.listRoles() });
    this.post(target, { type: "detected-keys", keys: this.deps.modelRouter.getDetectedKeys() });
    // Restore the conversation. Without this, a reload (or the extension-host
    // restart from opening a generated project) left the panel blank and
    // stripped every follow-up of its multi-turn context.
    this.sendSessions(target);
    const recent = this.deps.sessionStore.mostRecent(this.workspaceKey());
    if (recent) this.post(target, { type: "session-restored", session: recent });
    // A question asked while the panel was closed must be visible the moment
    // it opens — an agent could be waiting on it right now.
    const pending = this.deps.agentHost.pendingQuestions();
    if (pending.length > 0) this.post(target, { type: "pending-questions", questions: pending });
  }

  /** Stable identity for the current workspace, for tagging sessions. */
  private workspaceKey(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;
    return folders
      .map((f) => f.uri.fsPath.replace(/\\/g, "/").toLowerCase())
      .sort()
      .join("|");
  }

  private sendSessions(target: vscode.WebviewView | vscode.WebviewPanel): void {
    const key = this.workspaceKey();
    this.post(target, {
      type: "sessions",
      sessions: this.deps.sessionStore.listForWorkspace(key).map((s) => ({
        id: s.id,
        title: s.title,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        workspaceKey: s.workspaceKey,
        turnCount: s.turns.length,
      })),
    });
  }

  private async onMessage(
    msg: WebviewMessage,
    target: vscode.WebviewView | vscode.WebviewPanel
  ): Promise<void> {
    switch (msg.type) {
      case MSG.WEBVIEW_READY:
        await this.sendInitialState(target);
        break;
      case MSG.REQUEST_INDEX_STATUS:
        this.post(target, { type: "index-status", status: this.deps.indexService.getStatus() });
        break;
      case MSG.REQUEST_CONTEXT_PROFILES:
        this.post(target, { type: "context-profiles", profiles: this.deps.contextManager.list(), activeId: this.deps.contextManager.getActive()?.id });
        break;
      case MSG.REQUEST_CONTEXT_TREE:
        this.post(target, {
          type: "context-tree",
          parentPath: msg.parentPath,
          entries: await listContextEntries(this.deps.contextManager, msg.parentPath),
        });
        break;
      case MSG.CONTEXT_TOGGLE:
        // save() inside fires onProfilesChange, which broadcasts both the
        // updated profiles and context-tree-changed to every webview.
        toggleContextPath(this.deps.contextManager, msg.fsPath, msg.checked);
        break;
      case MSG.SET_ACTIVE_PROFILE:
        this.deps.contextManager.setActive(msg.profileId);
        // setActive does not emit — refresh the tree views explicitly.
        this.broadcast({ type: "context-profiles", profiles: this.deps.contextManager.list(), activeId: msg.profileId });
        this.broadcast({ type: "context-tree-changed" });
        break;
      case MSG.OPEN_CONTEXT_PICKER:
        this.openContextPicker();
        break;
      case MSG.OPEN_AGENT_CONFIG:
        this.openAgentConfig();
        break;
      case MSG.REQUEST_SETTINGS:
        this.post(target, { type: "settings", settings: readSettings() });
        break;
      case MSG.SAVE_SETTINGS:
        await saveSettings(msg.settings);
        this.post(target, { type: "info", message: "Settings saved." });
        break;
      case MSG.REQUEST_AGENTS:
        await this.sendAgents(target);
        break;
      case MSG.REQUEST_ROLES:
        this.post(target, { type: "roles", roles: this.deps.agentHost.listRoles() });
        break;
      case MSG.REQUEST_DETECTED_KEYS:
        this.post(target, { type: "detected-keys", keys: this.deps.modelRouter.getDetectedKeys() });
        break;
      case MSG.REQUEST_AVAILABLE_MODELS:
        try {
          const models = await this.deps.modelRouter.listAvailableModels();
          this.post(target, { type: "available-models", models });
        } catch (e: any) {
          this.post(target, { type: "error", message: `Failed to list models: ${e?.message ?? e}` });
        }
        break;
      case MSG.SAVE_CONTEXT_PROFILE:
        this.deps.contextManager.save(msg.profile);
        break;
      case MSG.SAVE_AGENT:
        this.deps.agentHost.save(msg.agent);
        break;
      case MSG.STORE_KEY:
        await this.deps.modelRouter.storeKey(msg.provider, msg.key);
        // refreshDetectedKeys() recomputes the SecretStorage flags without
        // requiring a fresh consent-gated env scan — posting the stale
        // getDetectedKeys() snapshot here left the UI out of date.
        this.post(target, { type: "detected-keys", keys: this.deps.modelRouter.refreshDetectedKeys() });
        break;
      case MSG.REMOVE_KEY:
        await this.deps.modelRouter.removeKey(msg.provider);
        this.post(target, { type: "detected-keys", keys: this.deps.modelRouter.refreshDetectedKeys() });
        break;
      case MSG.VALIDATE_KEY: {
        const problem = await this.deps.modelRouter.validateKey(msg.provider, msg.key);
        this.post(target, {
          type: "validate-key-result",
          provider: msg.provider,
          ok: !problem,
          message: problem || "Key is valid.",
        });
        break;
      }
      case MSG.OPEN_KEY_MANAGEMENT:
        this.openKeyManagement();
        break;
      case MSG.RUN_PROMPT:
        await this.handleRunPrompt(msg, target);
        break;
      case MSG.CANCEL_RUN:
        if (this.deps.agentHost.cancelRun(msg.runId)) {
          this.post(target, { type: "prompt-progress", runId: msg.runId, phase: "cancelled", message: "Stopping the active agents and commands…" });
        } else {
          this.post(target, { type: "info", message: "That run has already finished." });
        }
        break;
      case MSG.SAVE_SESSION: {
        // The webview owns the transcript and sends it whole after every
        // change — one source of truth beats reconciling per-turn deltas
        // against React state.
        const session: ChatSession = { ...msg.session, workspaceKey: msg.session.workspaceKey ?? this.workspaceKey() };
        this.deps.sessionStore.save(session);
        this.sendSessions(target);
        break;
      }
      case MSG.ANSWER_QUESTION:
        if (!this.deps.agentHost.answerQuestion(msg.questionId, msg.value)) {
          this.post(target, { type: "info", message: "That question was already answered or the run ended." });
        }
        break;
      case MSG.DEFER_QUESTION:
        this.deps.agentHost.deferQuestion(msg.questionId);
        break;
      case MSG.REQUEST_SESSIONS:
        this.sendSessions(target);
        break;
      case MSG.LOAD_SESSION: {
        const session = this.deps.sessionStore.get(msg.sessionId);
        if (session) this.post(target, { type: "session-restored", session });
        else this.post(target, { type: "error", message: "That conversation is no longer available." });
        break;
      }
      case MSG.DELETE_SESSION:
        this.deps.sessionStore.delete(msg.sessionId);
        this.sendSessions(target);
        break;
      case MSG.APPROVE_DIFFS:
        if (msg.approved) {
          const targetDir = this.deps.agentHost.getLastTargetDir();
          this.beginApprovalSession(msg.diffs);
          const results = await this.deps.guardrails.applyApproved(msg.diffs, targetDir);
          if (this.reportApplyResults(target, results, targetDir)) {
            await this.resumeAfterApproval(target);
          }
        } else {
          this.post(target, { type: "info", message: "Changes rejected." });
        }
        break;
      case MSG.REINDEX:
        await this.deps.indexService.reindexWorkspace();
        break;
      case MSG.SHOW_LOG:
        // Reveal the Output panel focused on our channel. preserveFocus
        // keeps the user's current editor/view active unless they
        // explicitly want to switch (the button click implies intent).
        this.deps.logChannel.show(false);
        break;
      case MSG.LOG_LINE:
        // Webview-originated log lines (e.g. "Running prompt with agent
        // X") are forwarded to the Output channel so all logs live in
        // one place alongside Problems/Terminal/etc.
        this.deps.logChannel.appendLine(msg.line);
        break;
      case MSG.OPEN_FLOW_GRAPH:
        if (this.deps.flowGraphView.hasGraph(msg.runId)) {
          this.deps.flowGraphView.openOrReveal(msg.runId);
        } else {
          this.post(target, { type: "error", runId: msg.runId, message: "The Flow Graph for this conversation is no longer available." });
        }
        break;
    }
  }

  private async handleRunPrompt(
    msg: Extract<WebviewMessage, { type: "run-prompt" }>,
    target: vscode.WebviewView | vscode.WebviewPanel
  ): Promise<void> {
    try {
      // The context dropdown must affect the run, not only the tree view.
      // A blank selection preserves a profile activated through commands.
      if (msg.contextProfileId) this.deps.contextManager.setActive(msg.contextProfileId);
      const result = await this.deps.agentHost.runPrompt({
        runId: msg.runId,
        prompt: msg.prompt,
        agentId: msg.agentId,
        modelOverride: msg.modelOverride,
        conversationHistory: msg.conversationHistory,
        onProgress: (phase, message) =>
          this.post(target, { type: "prompt-progress", runId: msg.runId, phase, message }),
      });
      this.post(target, {
        type: "prompt-result",
        runId: msg.runId,
        result: result.result,
        diffs: result.diffs,
        files: result.files,
        taskGraph: result.taskGraph,
      });

      // If there are pending diffs that need approval, show a modal dialog
      // in the center of the IDE that blocks until the user responds.
      const pendingDiffs = result.diffs?.filter((d) => !d.approved) ?? [];
      if (pendingDiffs.length > 0) {
        const fileNames = pendingDiffs.map((d) => {
          const parts = d.filePath.replace(/\\/g, "/").split("/");
          return parts[parts.length - 1];
        });
        const fileList = fileNames.length <= 5
          ? fileNames.join("\n  • ")
          : `${fileNames.slice(0, 5).join("\n  • ")}\n  • …and ${fileNames.length - 5} more`;
        const targetDir = this.deps.agentHost.getLastTargetDir();
        // Use a modal dialog — this creates a centered, blocking dialog
        // that the user must interact with before continuing.
        const choice = await vscode.window.showInformationMessage(
          `AI Coding OS — ${pendingDiffs.length} file change(s) awaiting approval\n\nThe following files will be modified:\n  • ${fileList}`,
          { modal: true, detail: "Review the changes in the prompt panel's history section before approving. Click 'Approve & Apply' to write the files to disk, or 'Reject' to discard them." },
          "Approve & Apply",
          "Reject",
        );
        if (choice === "Approve & Apply") {
          const approved = pendingDiffs.map((d) => ({ ...d, approved: true }));
          this.beginApprovalSession(approved);
          const results = await this.deps.guardrails.applyApproved(approved, targetDir);
          if (this.reportApplyResults(target, results, targetDir)) {
            await this.resumeAfterApproval(target);
          }
          // NOTE: We intentionally do NOT reveal changed files in the
          // Explorer or open them in the editor here. Doing so steals
          // focus from the user's current view (e.g. the Flow Graph),
          // which gives the false impression that the job is done. The
          // applied files are visible in the Source Control / Explorer
          // panels without forcing a view switch.
        } else if (choice === "Reject") {
          this.post(target, { type: "info", message: "Changes rejected." });
        }
        // Closing the modal (Esc) leaves the diffs in the webview's
        // history for inline review via the expand/collapse buttons.
      }
    } catch (e: any) {
      this.post(target, { type: "error", runId: msg.runId, message: String(e?.message ?? e) });
    }
  }

  /** Continue the host-retained run after an approval applies its diffs. */
  private async resumeAfterApproval(target: vscode.WebviewView | vscode.WebviewPanel): Promise<void> {
    try {
      this.post(target, { type: "info", message: "Resuming the task with post-approval verification…" });
      const continuation = await this.deps.agentHost.resumeAfterApproval((phase, message) => {
        this.post(target, { type: "prompt-progress", phase, message });
      });
      this.post(target, {
        type: "prompt-result",
        result: continuation.result,
        diffs: continuation.diffs,
        files: continuation.files,
        taskGraph: continuation.taskGraph,
      });
      const remediationDiffs = continuation.diffs?.filter((diff) => !diff.approved) ?? [];
      if (remediationDiffs.length > 0) {
        this.post(target, { type: "info", message: "Runtime remediation is ready for approval." });
        await this.presentContinuationApproval(remediationDiffs, target);
        return;
      }
      this.post(target, { type: "info", message: "✓ Post-approval continuation completed." });
    } catch (e: any) {
      this.post(target, {
        type: "error",
        message: `Changes were applied, but post-approval continuation failed: ${e?.message ?? e}`,
      });
    }
  }

  /**
   * Start a new approval session: remember what the user said yes to, and
   * arm the auto-approve budget for remediation rounds that stay inside it.
   */
  private beginApprovalSession(approvedDiffs: import("../shared/types").DiffEntry[]): void {
    this.approvedFilePaths = [...new Set(approvedDiffs.map((d) => d.filePath))];
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.approval");
    this.autoApproveRoundsLeft = Math.max(0, Math.min(cfg.get<number>("autoApproveRemediationRounds", 3), 10));
  }

  /** Add newly approved files to the session instead of replacing it. */
  private widenApprovalSession(approvedDiffs: import("../shared/types").DiffEntry[]): void {
    this.approvedFilePaths = [...new Set([...this.approvedFilePaths, ...approvedDiffs.map((d) => d.filePath)])];
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.approval");
    this.autoApproveRoundsLeft = Math.max(0, Math.min(cfg.get<number>("autoApproveRemediationRounds", 3), 10));
  }

  /** Present the same modal approval flow for remediation diffs produced after verification. */
  private async presentContinuationApproval(
    pendingDiffs: import("../shared/types").DiffEntry[],
    target: vscode.WebviewView | vscode.WebviewPanel
  ): Promise<void> {
    // The user already approved this change; a fix that only touches the
    // approved files is the same decision, not a new one. Apply it without
    // another modal — logged and snapshotted like any other apply, and the
    // round budget keeps a non-converging repair loop from landing code
    // unattended forever.
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.approval");
    const decision = decideAutoApprove(pendingDiffs, this.approvedFilePaths, {
      enabled: cfg.get<boolean>("autoApproveRemediation", true),
      roundsRemaining: this.autoApproveRoundsLeft,
    });
    if (decision.approve) {
      this.autoApproveRoundsLeft--;
      this.deps.audit.log("diff", `Auto-approved remediation: ${decision.reason} (${this.autoApproveRoundsLeft} fast-track round(s) left)`);
      this.post(target, {
        type: "info",
        message: `Remediation applied automatically — ${decision.reason}. Use "AI Coding OS: Rollback" to undo.`,
      });
      const targetDir = this.deps.agentHost.getLastTargetDir();
      const results = await this.deps.guardrails.applyApproved(
        pendingDiffs.map((diff) => ({ ...diff, approved: true })),
        targetDir
      );
      if (this.reportApplyResults(target, results, targetDir, "remediation")) {
        await this.resumeAfterApproval(target);
      }
      return;
    }
    if (this.approvedFilePaths.length > 0) {
      this.deps.audit.log("diff", `Remediation needs manual approval: ${decision.reason}`);
    }

    const fileNames = pendingDiffs.map((diff) => diff.filePath.replace(/\\/g, "/").split("/").pop() ?? diff.filePath);
    const fileList = fileNames.length <= 5
      ? fileNames.join("\n  • ")
      : `${fileNames.slice(0, 5).join("\n  • ")}\n  • …and ${fileNames.length - 5} more`;
    const choice = await vscode.window.showInformationMessage(
      `AI Coding OS — runtime remediation proposes ${pendingDiffs.length} file change(s)\n\nThe following files will be modified:\n  • ${fileList}`,
      { modal: true, detail: "These changes address the runtime verification failure. Approve to apply them and rerun verification." },
      "Approve & Apply",
      "Reject"
    );
    if (choice !== "Approve & Apply") {
      if (choice === "Reject") this.post(target, { type: "info", message: "Runtime remediation changes rejected." });
      return;
    }
    const targetDir = this.deps.agentHost.getLastTargetDir();
    const approved = pendingDiffs.map((diff) => ({ ...diff, approved: true }));
    // An explicit yes on files outside the original set WIDENS the approved
    // scope (union, not replacement) and re-arms the fast-track budget.
    this.widenApprovalSession(approved);
    const results = await this.deps.guardrails.applyApproved(approved, targetDir);
    if (this.reportApplyResults(target, results, targetDir, "remediation")) {
      await this.resumeAfterApproval(target);
    }
  }

  /**
   * Report the outcome of an apply and say whether the run should carry on.
   *
   * A partial failure used to end the run: 66 files landed, 2 were rejected as
   * ambiguous, and verification never ran — so nobody found out whether the
   * two rejected edits mattered. Carrying on hands the problem to the build
   * and test healing loops, which is exactly what they are for. Only a total
   * failure is a dead end, because then nothing changed on disk.
   */
  private reportApplyResults(
    target: vscode.WebviewView | vscode.WebviewPanel,
    results: Array<{ filePath: string; ok: boolean; error?: string }>,
    targetDir?: string,
    label = ""
  ): boolean {
    const applied = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const what = label ? `${label} file(s)` : "file(s)";

    if (failed.length === 0) {
      this.post(target, {
        type: "info",
        message: `✓ Applied ${applied} ${what} successfully.${targetDir ? ` Location: ${targetDir}` : ""}`,
      });
      return true;
    }

    const detail = failed.map((f) => `${f.filePath}: ${f.error}`).join("; ");
    if (applied === 0) {
      this.post(target, { type: "error", message: `No ${what} could be applied: ${detail}` });
      return false;
    }

    this.post(target, {
      type: "error",
      message:
        `Applied ${applied} ${what}; ${failed.length} could not be applied and were skipped — ` +
        `continuing to verification, which will report anything they broke. ${detail}`,
    });
    return true;
  }

  private post(target: vscode.WebviewView | vscode.WebviewPanel, msg: HostMessage): void {
    target.webview.postMessage(msg);
  }

  private broadcast(msg: HostMessage): void {
    if (this.view) this.view.webview.postMessage(msg);
    for (const p of [
      this.contextPickerPanel,
      this.agentConfigPanel,
      this.keyMgmtPanel,
      this.taskGraphPanel,
    ]) {
      if (p) p.webview.postMessage(msg);
    }
  }

  private getHtml(webview: vscode.Webview, view: string): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "out", "webview", "bundle.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "media", "webview.css")
    );
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>AI Coding OS</title>
</head>
<body data-view="${view}">
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.view = undefined;
    this.contextPickerPanel?.dispose();
    this.agentConfigPanel?.dispose();
    this.keyMgmtPanel?.dispose();
    this.taskGraphPanel?.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}
