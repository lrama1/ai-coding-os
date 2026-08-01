import * as vscode from "vscode";
import { IndexService } from "./indexing/indexService";
import { ContextManager } from "./context/contextManager";
import { ModelRouter } from "./llm/modelRouter";
import { LlmClientFactory } from "./llm/llmClient";
import { AgentHost } from "./orchestration/agentHost";
import { Guardrails } from "./orchestration/guardrails";
import { AuditLog } from "./orchestration/auditLog";
import { RollbackManager } from "./orchestration/rollbackManager";
import { ExecutionRunner } from "./execution/executionRunner";
import { TestControllerIntegration } from "./execution/testControllerIntegration";
import { PromptSidebarProvider } from "./ui/promptSidebarProvider";
import { FlowGraphViewProvider } from "./ui/flowGraphViewProvider";
import * as fs from "fs";
import * as path from "path";
import { LogChannel } from "./ui/logChannel";
import { CommandHandlers } from "./commands";
import { initFailurePatternStore } from "./execution/failurePatternRegistry";
import { deserializeRunState, markInterruptedNodes, serializeRunState } from "./orchestration/runStatePersistence";
import { exportGenerationRecords, importGenerationRecords } from "./execution/generationContext";
import { ChatSessionStore } from "./ui/chatSessionStore";
import { ProjectSetupPanel } from "./ui/projectSetupPanel";
import { AutocompleteProvider } from "./autocomplete/inlineCompletionProvider";

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
  // Failure-pattern memory persists across sessions in global storage so a
  // failure class healed yesterday is avoided (or fixed on round 1) today.
  initFailurePatternStore(ctx.globalStorageUri.fsPath);
  // The new-project setup form is opened from two places (the host before
  // planning, and the scaffold agent when a node runs without a target), so
  // it holds the extension URI module-side rather than being threaded
  // through every layer — two implementations of that prompt was a bug.
  ProjectSetupPanel.init(ctx.extensionUri);

  const audit = new AuditLog();
  // Global storage (not workspace storage): scaffolding into an empty window
  // restarts the extension host when the folder is added, and the log must
  // survive that — including when there was no workspace to store it under.
  const logChannel = new LogChannel("AI Coding OS", ctx.globalStorageUri.fsPath);
  const indexService = new IndexService(ctx);
  const contextManager = new ContextManager(root);
  const modelRouter = new ModelRouter(ctx);
  const llmFactory = new LlmClientFactory(modelRouter);
  const guardrails = new Guardrails(audit);
  const rollback = new RollbackManager(audit, root);
  guardrails.setRollbackManager(rollback);
  const executionRunner = new ExecutionRunner(audit);
  const testController = new TestControllerIntegration(ctx, executionRunner, audit);
  const flowGraphView = new FlowGraphViewProvider(ctx);
  const agentHost = new AgentHost(ctx, indexService, contextManager, modelRouter, llmFactory, guardrails, audit);

  // Wire task graph updates to the flow graph view
  agentHost.onTaskGraph(({ runId, graph }) => {
    flowGraphView.setTaskGraph(runId, graph);
    flowGraphView.openOrReveal(runId); // every executed prompt gets an immediately visible Flow Graph
  });
  agentHost.onNodeUpdate(({ runId, node }) => flowGraphView.updateNode(runId, node));
  flowGraphView.onCancelRun((runId) => agentHost.cancelRun(runId));
  flowGraphView.onRetryNode(async ({ runId, nodeId }) => {
    if (!agentHost.canRetry(runId, nodeId)) {
      void vscode.window.showWarningMessage("This node can no longer be retried — the run's state is not retained.");
      return;
    }
    try {
      const result = await agentHost.retryFromNode(runId, nodeId, (phase, message) =>
        logChannel.appendLine(`[retry:${phase}] ${message}`)
      );
      logChannel.appendLine(`Retry of ${nodeId} finished: ${result.result.slice(0, 300)}`);
      const pending = result.diffs?.filter((d) => !d.approved) ?? [];
      if (pending.length > 0) {
        void vscode.window.showInformationMessage(
          `Retry produced ${pending.length} file change(s) awaiting approval — review them in the AI Coding OS panel.`
        );
      }
    } catch (e: any) {
      void vscode.window.showErrorMessage(`Retry failed: ${e?.message ?? e}`);
    }
  });

  // Wire agent messages to the flow graph view (for communication edges)
  agentHost.onMessageBus(({ runId, bus }) => {
    bus.onMessage((msg) => flowGraphView.addAgentMessage(runId, msg));
  });

  // Wire setup/run instructions to the flow graph's Next steps panel
  agentHost.onSetupSteps(({ runId, steps }) => flowGraphView.setSetupSteps(runId, steps));

  // ── Run-state persistence across extension-host reloads ──
  // Adding the FIRST folder to an empty window (i.e. opening a freshly
  // generated project) restarts the extension host. Without this, a run
  // paused for approval could never resume, retryable graphs vanished, and
  // the Flow Graph went blank. Global storage, not workspace storage: the
  // empty window — the one that restarts — has no workspace to store under.
  const runStateFile = path.join(ctx.globalStorageUri.fsPath, "run-state.json");
  let saveTimer: NodeJS.Timeout | undefined;
  const saveRunState = () => {
    // Debounced: node updates arrive in bursts and each triggers a persist.
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        const hostState = agentHost.getPersistableState();
        fs.mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
        fs.writeFileSync(
          runStateFile,
          serializeRunState({
            ...hostState,
            generationRecords: exportGenerationRecords(),
            flowSnapshots: flowGraphView.exportSnapshots(),
          }),
          "utf8"
        );
      } catch {
        // Persistence must never break a run; worst case is pre-reload behaviour.
      }
    }, 500);
  };
  agentHost.setPersistHook(saveRunState);
  flowGraphView.setPersistHook(saveRunState);

  try {
    const raw = fs.existsSync(runStateFile) ? fs.readFileSync(runStateFile, "utf8") : undefined;
    const restored = raw ? deserializeRunState(raw) : undefined;
    if (restored) {
      markInterruptedNodes(restored);
      importGenerationRecords(restored.generationRecords);
      flowGraphView.importSnapshots(restored.flowSnapshots);
      agentHost.restorePersistedState(restored);
      if (agentHost.hasPendingApproval()) {
        const pendingDiffs = agentHost.getPendingApprovalDiffs();
        logChannel.appendLine(`Restored a paused run with ${pendingDiffs.length} file change(s) awaiting approval.`);
        // The sidebar's approval UI died with the reload, so the offer must
        // be self-contained: approve applies the diffs and resumes
        // verification right here.
        void vscode.window
          .showInformationMessage(
            `AI Coding OS — a run from before the reload is waiting for approval (${pendingDiffs.length} file change(s)).`,
            "Approve & Resume",
            "Discard"
          )
          .then(async (choice) => {
            if (choice === "Approve & Resume") {
              try {
                const approved = pendingDiffs.map((d) => ({ ...d, approved: true }));
                const results = await guardrails.applyApproved(approved, agentHost.getLastTargetDir());
                const applied = results.filter((r) => r.ok).length;
                logChannel.appendLine(`Applied ${applied}/${results.length} restored file change(s); resuming verification…`);
                if (applied > 0) {
                  const continuation = await agentHost.resumeAfterApproval((phase, message) =>
                    logChannel.appendLine(`[resume:${phase}] ${message}`)
                  );
                  logChannel.appendLine(`Post-reload continuation finished: ${continuation.result.slice(0, 300)}`);
                  void vscode.window.showInformationMessage("AI Coding OS — the restored run finished. Details are in the Output log.");
                }
              } catch (e: any) {
                void vscode.window.showErrorMessage(`Resuming the restored run failed: ${e?.message ?? e}`);
              }
            } else if (choice === "Discard") {
              agentHost.discardPendingApproval();
              logChannel.appendLine("Restored approval discarded by user.");
            }
          });
      }
    }
  } catch (e: any) {
    logChannel.appendLine(`Run-state restore failed (${e?.message ?? e}); starting fresh.`);
  }

  ctx.subscriptions.push(audit, logChannel, indexService, contextManager, modelRouter, agentHost, testController, flowGraphView);

  // Sidebar sections (Context, Index, Agents, Settings) live inside the
  // prompt webview as an exclusive accordion — native sibling views cannot
  // auto-collapse each other, so they were merged into one webview.

  // Chat sessions live in global storage so a conversation survives both a
  // window reload and the extension-host restart caused by adding the first
  // workspace folder (i.e. opening a freshly generated project).
  const sessionsFile = path.join(ctx.globalStorageUri.fsPath, "chat-sessions.json");
  const sessionStore = new ChatSessionStore({
    read: () => {
      try {
        return fs.readFileSync(sessionsFile, "utf8");
      } catch {
        return undefined;
      }
    },
    write: (content) => {
      try {
        fs.mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
        fs.writeFileSync(sessionsFile, content, "utf8");
      } catch {
        // Read-only disk: sessions degrade to in-memory for this session.
      }
    },
  });

  // Sidebar webview view provider (Copilot-style panel in the activity bar)
  const sidebarProvider = new PromptSidebarProvider(ctx, {
    indexService,
    contextManager,
    modelRouter,
    agentHost,
    guardrails,
    audit,
    logChannel,
    flowGraphView,
    sessionStore,
  });
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiCodingOS.prompt", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  ctx.subscriptions.push(sidebarProvider);

  // A freshly generated project is added to the workspace mid-session
  // (addFolderToWorkspace). Without this listener the Context section kept
  // showing the old folder list and the new project was never indexed —
  // so follow-up prompts about it had no semantic/symbol context at all.
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      sidebarProvider.refreshContextViews();
      indexService.reindexWorkspace().catch((e) => {
        logChannel.appendLine(`Reindex after workspace change failed: ${e?.message ?? e}`);
      });
    })
  );

  // Commands
  const commands = new CommandHandlers(ctx, {
    indexService,
    contextManager,
    modelRouter,
    agentHost,
    panelProvider: sidebarProvider,
    flowGraphView,
    audit,
    logChannel,
  });
  commands.register();

  // Inline ghost-text autocomplete (Tier 1). Off by default — enable with
  // aiCodingOS.autocomplete.enabled. Reuses the agent model routing so an
  // env-key provider override applies here too.
  const autocomplete = new AutocompleteProvider(modelRouter, llmFactory, (msg) =>
    logChannel.appendLine(msg)
  );
  ctx.subscriptions.push(
    autocomplete,
    vscode.languages.registerInlineCompletionItemProvider({ pattern: "**" }, autocomplete)
  );

  // Auto-index on startup
  if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
    indexService.reindexWorkspace().catch((e) => {
      console.error("[ai-coding-os] initial index failed:", e);
    });
  }

  // Detect env API keys early so the Agents tree view shows the
  // effective provider/model from the start (rather than the raw
  // configured default which might say "copilot:..." when an env
  // key override is active).
  modelRouter.detectEnvProvider().then((provider) => {
    if (provider) {
      audit.log("model", `Detected API key for provider "${provider}" in environment/secret storage — agents will route through ${provider} instead of Copilot.`);
      // Refresh the Agents section to show the effective models
      sidebarProvider.refreshAgents();
    }
  }).catch(() => {
    // ignore — detection is best-effort
  });

  // Scan the environment for known API keys (presence only — values are
  // never logged) so the Settings BYOK section and Key Management view can
  // show which providers are usable out of the box. Consent is enforced
  // inside scanEnvKeys (aiCodingOS.envScan.enabled, default on; a one-time
  // modal with an "Always Allow" option if the user disabled it).
  modelRouter.scanEnvKeys().then((keys) => {
    const present = keys.filter((k) => k.present);
    if (present.length > 0) {
      audit.log(
        "model",
        `Environment scan found API key(s): ${present.map((k) => k.envVar).join(", ")}. Agents will route through ${present[0].provider}.`
      );
    }
    sidebarProvider.broadcastDetectedKeys();
  }).catch(() => {
    // ignore — scanning is best-effort
  });
}

export function deactivate(): void {
  // nothing — disposables handled by extension context
}
