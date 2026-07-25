import * as vscode from "vscode";
import { HostMessage, WebviewMessage } from "../shared/types";

/**
 * SettingsViewProvider — registers the Settings UI as a sidebar WebviewView
 * (Copilot-style), positioned right after the Agents view.
 */
export class SettingsViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;

  constructor(private ctx: vscode.ExtensionContext) {}

  async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.ctx.extensionUri],
    };
    view.webview.html = this.getHtml(view.webview);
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

  async openOrReveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
      return;
    }
    await vscode.commands.executeCommand("aiCodingOS.settings.focus");
  }

  private async sendInitialState(target: vscode.WebviewView): Promise<void> {
    this.post(target, { type: "settings", settings: this.readSettings() });
  }

  private readSettings(): Record<string, any> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS");
    const settings: Record<string, any> = {};
    for (const key of [
      "defaults.maxTokens",
      "defaults.model",
      "defaults.temperature",
      "defaults.timeoutMs",
      "indexing.debounceMs",
      "indexing.batchDebounceMs",
      "indexing.maxFiles",
      "indexing.autoIndexOnStartup",
      "indexing.embeddingsBackend",
      "indexing.excludeGlobs",
      "copilot.enabled",
      "envScan.enabled",
      "guardrails.maxFilesPerChange",
      "guardrails.scaffoldMaxFiles",
      "guardrails.requireApproval",
      "guardrails.autoApproveLowRisk",
      "agents.parallelExecution",
      "agents.maxRecoveryAttempts",
      "runtimeVerification.enabled",
      "runtimeVerification.installDependencies",
      "runtimeVerification.commandTimeoutMs",
      "audit.log",
    ]) {
      settings[`aiCodingOS.${key}`] = cfg.get(key);
    }
    return settings;
  }

  private async onMessage(msg: WebviewMessage, target: vscode.WebviewView): Promise<void> {
    switch (msg.type) {
      case "webview-ready":
        await this.sendInitialState(target);
        break;
      case "request-settings":
        this.post(target, { type: "settings", settings: this.readSettings() });
        break;
      case "save-settings": {
        const cfg = vscode.workspace.getConfiguration("aiCodingOS");
        // Use Workspace target if a workspace is open, otherwise Global
        const configTarget = vscode.workspace.workspaceFolders
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
        for (const [fullKey, value] of Object.entries(msg.settings)) {
          const key = fullKey.replace(/^aiCodingOS\./, "");
          try {
            await cfg.update(key, value, configTarget);
          } catch (e: any) {
            // If workspace target fails, fall back to global
            try {
              await cfg.update(key, value, vscode.ConfigurationTarget.Global);
            } catch {
              // ignore
            }
          }
        }
        this.post(target, { type: "error", message: "Settings saved." });
        break;
      }
    }
  }

  private post(target: vscode.WebviewView, msg: HostMessage): void {
    target.webview.postMessage(msg);
  }

  private getHtml(webview: vscode.Webview): string {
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
  <title>AI Coding OS — Settings</title>
</head>
<body data-view="settings">
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.view = undefined;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}
