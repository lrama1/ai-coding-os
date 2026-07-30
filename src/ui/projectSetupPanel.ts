/**
 * New-project setup panel — a real form instead of two quick inputs.
 *
 * Opens in the editor area (centre of the window, where the user is
 * actually looking), shows the composed target path live, warns about
 * existing folders, and captures extra requirements before planning
 * starts. Resolves to a `ProjectSetupResult`, or undefined when the user
 * closes it — the caller treats that exactly like the old cancelled
 * dialog, so the surrounding flow is unchanged.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ProjectSetupPrefill, ProjectSetupResult, inspectTarget } from "./projectSetupModel";

interface FromWebview {
  type: "setup-ready" | "setup-submit" | "setup-cancel" | "setup-browse" | "setup-inspect";
  name?: string;
  parentDir?: string;
  additionalRequirements?: string;
  decisions?: Record<string, string>;
}

export class ProjectSetupPanel {
  /**
   * Set once at activation. Held module-side so any caller — the host or a
   * scaffold agent deep in a task graph — can open the SAME form without
   * threading an ExtensionContext through every layer. Two implementations
   * of this prompt is exactly the bug this avoids.
   */
  private static extensionUri: vscode.Uri | undefined;

  private constructor() {}

  static init(extensionUri: vscode.Uri): void {
    ProjectSetupPanel.extensionUri = extensionUri;
  }

  /** Whether the panel can be shown (init was called). */
  static isAvailable(): boolean {
    return !!ProjectSetupPanel.extensionUri;
  }

  /**
   * Show the form and wait for the user. Returns undefined if they cancel
   * or close the panel.
   */
  static async show(prefill: ProjectSetupPrefill): Promise<ProjectSetupResult | undefined> {
    const extensionUri = ProjectSetupPanel.extensionUri;
    if (!extensionUri) {
      // Never silently fall back to a different UI — that inconsistency is
      // the defect this replaced.
      throw new Error("ProjectSetupPanel.init was not called during activation.");
    }
    const panel = vscode.window.createWebviewPanel(
      "aiCodingOS.projectSetup",
      "New Project — AI Coding OS",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri],
      }
    );
    panel.webview.html = html(extensionUri, panel.webview);

    return new Promise<ProjectSetupResult | undefined>((resolve) => {
      let settled = false;
      const finish = (result: ProjectSetupResult | undefined) => {
        if (settled) return;
        settled = true;
        resolve(result);
        panel.dispose();
      };

      // Listeners are scoped to the panel and die with it, so no external
      // disposable store is needed.
      panel.onDidDispose(() => finish(undefined));

      panel.webview.onDidReceiveMessage(
        async (msg: FromWebview) => {
          switch (msg.type) {
            case "setup-ready":
              panel.webview.postMessage({ type: "setup-prefill", prefill });
              break;
            case "setup-inspect": {
              // The panel cannot touch the filesystem; it asks the host to
              // check the composed path and returns the warnings verbatim.
              const parentDir = msg.parentDir ?? "";
              const target = msg.name ? path.join(parentDir, msg.name) : parentDir;
              panel.webview.postMessage({
                type: "setup-target-status",
                targetDir: target,
                warnings: inspectTarget(target, parentDir, probe()),
              });
              break;
            }
            case "setup-browse": {
              const picked = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                defaultUri: msg.parentDir ? vscode.Uri.file(msg.parentDir) : undefined,
                openLabel: "Use this folder",
                title: "Select the parent folder for the new project",
              });
              if (picked?.[0]) {
                panel.webview.postMessage({ type: "setup-parent-picked", parentDir: picked[0].fsPath });
              }
              break;
            }
            case "setup-submit": {
              const parentDir = (msg.parentDir ?? "").trim();
              const name = (msg.name ?? "").trim();
              if (!parentDir || !name) return;
              const targetDir = path.join(parentDir, name);
              // Re-validate host-side: the panel's state could be stale if
              // the folder changed while the form was open.
              const warnings = inspectTarget(targetDir, parentDir, probe());
              if (warnings.some((w) => w.level === "error")) {
                panel.webview.postMessage({ type: "setup-target-status", targetDir, warnings });
                return;
              }
              finish({
                targetDir,
                additionalRequirements: msg.additionalRequirements?.trim() || undefined,
                decisions: msg.decisions,
              });
              break;
            }
            case "setup-cancel":
              finish(undefined);
              break;
          }
        }
      );
    });
  }
}

function probe() {
  return {
    exists: (p: string) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    },
    isDirectory: (p: string) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    readDir: (p: string) => {
      try {
        return fs.readdirSync(p);
      } catch {
        return [];
      }
    },
  };
}

function html(extensionUri: vscode.Uri, webview: vscode.Webview): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "out", "webview", "bundle.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "webview.css"));
  const nonce = nonceOf();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>New Project — AI Coding OS</title>
</head>
<body data-view="projectsetup">
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function nonceOf(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}
