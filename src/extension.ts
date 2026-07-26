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
import { SettingsViewProvider } from "./ui/settingsViewProvider";
import { FlowGraphViewProvider } from "./ui/flowGraphViewProvider";
import { IndexStatusProvider } from "./ui/indexStatusProvider";
import { AgentsTreeProvider } from "./ui/agentsTreeProvider";
import { ContextTreeProvider } from "./ui/contextTreeProvider";
import { LogChannel } from "./ui/logChannel";
import { CommandHandlers } from "./commands";

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";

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

  // Wire agent messages to the flow graph view (for communication edges)
  agentHost.onMessageBus(({ runId, bus }) => {
    bus.onMessage((msg) => flowGraphView.addAgentMessage(runId, msg));
  });

  // Wire setup/run instructions to the flow graph's Next steps panel
  agentHost.onSetupSteps(({ runId, steps }) => flowGraphView.setSetupSteps(runId, steps));

  ctx.subscriptions.push(audit, logChannel, indexService, contextManager, modelRouter, agentHost, testController, flowGraphView);

  // Tree views
  const indexStatusProvider = new IndexStatusProvider(indexService);
  const indexTreeView = vscode.window.createTreeView("aiCodingOS.indexStatus", {
    treeDataProvider: indexStatusProvider,
  });
  ctx.subscriptions.push(indexTreeView);

  const agentsTreeProvider = new AgentsTreeProvider(agentHost, modelRouter);
  const agentsTreeView = vscode.window.createTreeView("aiCodingOS.agents", {
    treeDataProvider: agentsTreeProvider,
  });
  ctx.subscriptions.push(agentsTreeView);

  // Context picker tree view
  const contextTreeProvider = new ContextTreeProvider(contextManager);
  const contextTreeView = vscode.window.createTreeView("aiCodingOS.context", {
    treeDataProvider: contextTreeProvider,
  });
  ctx.subscriptions.push(contextTreeView);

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
  });
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiCodingOS.prompt", sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  ctx.subscriptions.push(sidebarProvider);

  // Settings sidebar webview view (after Agents view)
  const settingsViewProvider = new SettingsViewProvider(ctx);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiCodingOS.settings", settingsViewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  ctx.subscriptions.push(settingsViewProvider);

  // Commands
  const commands = new CommandHandlers(ctx, {
    indexService,
    contextManager,
    modelRouter,
    agentHost,
    panelProvider: sidebarProvider,
    settingsViewProvider,
    flowGraphView,
    contextTreeProvider,
    audit,
    logChannel,
  });
  commands.register();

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
      // Refresh the agents tree to show the effective models
      agentsTreeProvider.refresh?.();
    }
  }).catch(() => {
    // ignore — detection is best-effort
  });
}

export function deactivate(): void {
  // nothing — disposables handled by extension context
}
