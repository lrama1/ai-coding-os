import * as vscode from "vscode";
import { HostMessage, TaskGraph, TaskGraphNode, AgentMessage } from "../shared/types";

/**
 * FlowGraphViewProvider — opens a real-time flow graph in the editor area
 * (middle pane) showing the live progress of agent task graph execution.
 *
 * Uses @xyflow/react (React Flow) to render nodes and edges, with live
 * status updates as agents run. Parallel nodes are visually grouped
 * side-by-side; sequential nodes (with dependsOn) are connected by edges.
 * Agent communication (message bus) is shown as colored communication edges.
 */
export class FlowGraphViewProvider implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private currentNodes: TaskGraphNode[] = [];
  private agentMessages: AgentMessage[] = [];

  constructor(private ctx: vscode.ExtensionContext) {}

  /** Open (or reveal) the flow graph panel. */
  openOrReveal(): vscode.WebviewPanel {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      return this.panel;
    }
    this.panel = vscode.window.createWebviewPanel(
      "aiCodingOS.flowGraph",
      "AI Coding OS — Flow Graph",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.ctx.extensionUri],
      }
    );
    this.panel.webview.html = this.getHtml(this.panel.webview);
    // The initial graph message can otherwise race the React webview's
    // message listener. Re-send cached state once the webview announces
    // it is ready.
    this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg.type !== "webview-ready") return;
      if (this.currentNodes.length > 0) {
        this.post({ type: "task-graph-update", nodes: this.currentNodes });
      }
      for (const message of this.agentMessages) {
        this.post({ type: "agent-message", message });
      }
    }, null, this.ctx.subscriptions);
    this.panel.onDidDispose(() => (this.panel = undefined), null, this.ctx.subscriptions);
    return this.panel;
  }

  /** Update the flow graph with the latest node statuses. */
  updateNodes(nodes: TaskGraphNode[]): void {
    this.currentNodes = nodes;
    if (this.panel) {
      this.post({ type: "task-graph-update", nodes });
    }
  }

  /** Add an agent communication message (renders as a communication edge). */
  addAgentMessage(msg: AgentMessage): void {
    this.agentMessages.push(msg);
    if (this.panel) {
      this.post({ type: "agent-message", message: msg });
    }
  }

  /** Set a new task graph (resets the view). */
  setTaskGraph(graph: TaskGraph): void {
    this.currentNodes = graph.nodes;
    if (this.panel) {
      this.post({ type: "task-graph-update", nodes: graph.nodes });
    }
  }

  private post(msg: HostMessage): void {
    this.panel?.webview.postMessage(msg);
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "out", "webview", "bundle.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "media", "webview.css")
    );
    const flowCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "out", "webview", "bundle.css")
    );
    const nonce = getNonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <link rel="stylesheet" href="${flowCssUri}" />
  <title>AI Coding OS — Flow Graph</title>
</head>
<body data-view="flowgraph">
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}
