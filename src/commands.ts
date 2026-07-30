import * as vscode from "vscode";
import { IndexService } from "./indexing/indexService";
import { ContextManager } from "./context/contextManager";
import { ModelRouter } from "./llm/modelRouter";
import { AgentHost } from "./orchestration/agentHost";
import { PromptSidebarProvider } from "./ui/promptSidebarProvider";
import { FlowGraphViewProvider } from "./ui/flowGraphViewProvider";
import { AuditLog } from "./orchestration/auditLog";
import { LogChannel } from "./ui/logChannel";

export interface Services {
  indexService: IndexService;
  contextManager: ContextManager;
  modelRouter: ModelRouter;
  agentHost: AgentHost;
  panelProvider: PromptSidebarProvider;
  flowGraphView: FlowGraphViewProvider;
  audit: AuditLog;
  logChannel: LogChannel;
}

export class CommandHandlers {
  constructor(private ctx: vscode.ExtensionContext, private svc: Services) {}

  register(): void {
    this.registerCommand("aiCodingOS.openPrompt", async () => {
      await this.svc.panelProvider.openOrReveal();
    });
    this.registerCommand("aiCodingOS.openContextPicker", () => this.svc.panelProvider.openContextPicker());
    this.registerCommand("aiCodingOS.openAgentConfig", () => this.svc.panelProvider.openAgentConfig());
    this.registerCommand("aiCodingOS.openKeyManagement", () => this.svc.panelProvider.openKeyManagement());
    this.registerCommand("aiCodingOS.openTaskGraph", () => this.svc.panelProvider.openTaskGraph());
    this.registerCommand("aiCodingOS.openFlowGraph", () => { this.svc.flowGraphView.openOrReveal(); });
    this.registerCommand("aiCodingOS.openSettings", () => this.svc.panelProvider.revealSection("settings"));
    this.registerCommand("aiCodingOS.showLog", () => { this.svc.logChannel.show(false); });
    // The post-scaffold notification is transient; this command is the
    // durable way to open the most recently generated project (palette:
    // "AI Coding OS: Open Generated Project").
    this.registerCommand("aiCodingOS.openGeneratedProject", async () => {
      const targetDir = this.svc.agentHost.getLastTargetDir();
      if (!targetDir || !require("fs").existsSync(targetDir)) {
        vscode.window.showInformationMessage("AI Coding OS: No generated project found from a previous run.");
        return;
      }
      const OPEN_NEW = "Open in New Window";
      const OPEN_HERE = "Open Here";
      const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
      const choice = await vscode.window.showInformationMessage(
        `Open the generated project at ${targetDir}?` + (hasWorkspace ? "" : " (Open Here reloads this window.)"),
        OPEN_NEW,
        OPEN_HERE
      );
      if (!choice) return;
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(targetDir), {
        forceNewWindow: choice === OPEN_NEW,
      });
    });
    this.registerCommand("aiCodingOS.listModels", async () => {
      try {
        const models = await vscode.lm.selectChatModels();
        const lines = models.map((m) => `- id: ${m.id}, family: ${m.family ?? "?"}, vendor: ${m.vendor ?? "?"}, name: ${m.name ?? "?"}`);
        const msg = `Available Copilot models (${models.length}):\n${lines.join("\n")}`;
        this.svc.audit.log("model", msg);
        vscode.window.showInformationMessage(`Found ${models.length} Copilot models. See log for details.`);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Failed to list models: ${e?.message ?? e}`);
      }
    });

    this.registerCommand("aiCodingOS.showActiveProvider", async () => {
      try {
        const provider = await this.svc.modelRouter.detectEnvProvider();
        if (provider) {
          vscode.window.showInformationMessage(
            `AI Coding OS: Detected API key for "${provider}" in environment/secret storage. ` +
            `Agents will route through ${provider} instead of Copilot.`
          );
          this.svc.audit.log("model", `Active env provider: ${provider}`);
        } else {
          vscode.window.showInformationMessage(
            "AI Coding OS: No API keys detected in environment variables or secret storage. " +
            "Agents will use GitHub Copilot."
          );
          this.svc.audit.log("model", "Active env provider: none (using Copilot)");
        }
      } catch (e: any) {
        vscode.window.showErrorMessage(`Failed to detect provider: ${e?.message ?? e}`);
      }
    });

    this.registerCommand("aiCodingOS.reindexWorkspace", async () => {
      await this.svc.indexService.reindexWorkspace();
      const s = this.svc.indexService.getStatus();
      vscode.window.showInformationMessage(`AI Coding OS: ${s.message ?? "indexed"}`);
    });

    this.registerCommand("aiCodingOS.scanEnvKeys", async () => {
      const keys = await this.svc.modelRouter.scanEnvKeys();
      const present = keys.filter((k) => k.present);
      vscode.window.showInformationMessage(
        `AI Coding OS: detected ${present.length} API key(s) in environment.`
      );
      this.svc.panelProvider.openKeyManagement();
    });

    // Context profile commands
    this.registerCommand("aiCodingOS.createContextProfile", async () => {
      const name = await vscode.window.showInputBox({
        prompt: "Profile name",
        placeHolder: "e.g. Backend only",
      });
      if (!name) return;
      const profile = {
        id: name.toLowerCase().replace(/\s+/g, "-"),
        name,
        included: [] as string[],
        excluded: [] as string[],
        agentVisibility: {} as Record<string, string[]>,
      };
      this.svc.contextManager.save(profile);
      this.svc.contextManager.setActive(profile.id);
      this.svc.panelProvider.refreshContextViews();
      vscode.window.showInformationMessage(`AI Coding OS: profile "${name}" created and activated.`);
    });

    this.registerCommand("aiCodingOS.activateContextProfile", async () => {
      const profiles = this.svc.contextManager.list();
      if (profiles.length === 0) {
        vscode.window.showInformationMessage("AI Coding OS: no profiles. Create one first.");
        return;
      }
      const pick = await vscode.window.showQuickPick(
        profiles.map((p) => ({ label: p.name, id: p.id })),
        { placeHolder: "Select a context profile to activate" }
      );
      if (pick) {
        this.svc.contextManager.setActive(pick.id);
        this.svc.panelProvider.refreshContextViews();
        vscode.window.showInformationMessage(`AI Coding OS: profile "${pick.label}" activated.`);
      }
    });
    // The old context tree-item commands (contextToggle/contextExclude/
    // contextSetAgentVisibility) are gone with the native tree — the
    // Context accordion section posts context-toggle messages instead,
    // and per-agent visibility is edited in the Context Picker tab.

    // Navigation commands
    this.registerCommand("aiCodingOS.runNavigation", async () => {
      const query = await vscode.window.showInputBox({
        prompt: "Semantic search query",
        placeHolder: "e.g. where is the auth token validated?",
      });
      if (!query) return;
      await this.runAgent("navigation", query);
    });

    this.registerCommand("aiCodingOS.explainSubsystem", async () => {
      const name = await vscode.window.showInputBox({
        prompt: "Subsystem name or path prefix",
        placeHolder: "e.g. src/api",
      });
      if (!name) return;
      await this.runAgent("navigation", `Explain the "${name}" subsystem. Reference specific files.`);
    });

    this.registerCommand("aiCodingOS.traceSymbol", async () => {
      const symbol = await vscode.window.showInputBox({
        prompt: "Symbol to trace",
        placeHolder: "e.g. authenticateUser",
      });
      if (!symbol) return;
      await this.runAgent("navigation", `Trace the symbol "${symbol}". Show where it's defined and all call sites.`);
    });
  }

  private async runAgent(agentId: "navigation" | "debugger" | "architect", prompt: string): Promise<void> {
    const panel = await this.svc.panelProvider.openOrReveal();
    if (!panel) {
      vscode.window.showErrorMessage("AI Coding OS: could not open prompt panel.");
      return;
    }
    // The webview will receive progress + result via postMessage.
    try {
      const onProgress = (phase: string, message: string) => {
        panel.webview.postMessage({ type: "prompt-progress", phase, message });
      };
      const result = agentId === "navigation"
        ? await this.svc.agentHost.runWorkerPrompt({ prompt, workerId: "navigation", onProgress })
        : await this.svc.agentHost.runPrompt({ prompt, agentId, onProgress });
      panel.webview.postMessage({
        type: "prompt-result",
        result: result.result,
        diffs: result.diffs,
        taskGraph: result.taskGraph,
      });
    } catch (e: any) {
      panel.webview.postMessage({ type: "error", message: String(e?.message ?? e) });
    }
  }

  private registerCommand(id: string, handler: () => void | Promise<void>): void {
    this.ctx.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }
}
