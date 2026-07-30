import * as vscode from "vscode";
import { HostMessage, TaskGraph, TaskGraphNode, AgentMessage, FlowGraphSnapshot } from "../shared/types";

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
  private readonly snapshots = new Map<string, FlowGraphSnapshot>();
  private activeRunId: string | undefined;
  private readonly cancelEmitter = new vscode.EventEmitter<string>();
  /** Raised when the dedicated Flow Graph stop control is pressed. */
  readonly onCancelRun = this.cancelEmitter.event;
  private readonly retryEmitter = new vscode.EventEmitter<{ runId: string; nodeId: string }>();
  /** Raised when the user asks to retry a failed node from the Flow Graph. */
  readonly onRetryNode = this.retryEmitter.event;
  /** Called when retained snapshots change, so they can be persisted. */
  private persistHook: (() => void) | undefined;

  constructor(private ctx: vscode.ExtensionContext) {}

  setPersistHook(hook: () => void): void {
    this.persistHook = hook;
  }

  /** Retained snapshots, for run-state persistence across reloads. */
  exportSnapshots(): Array<{ runId: string; snapshot: FlowGraphSnapshot }> {
    return [...this.snapshots.entries()].map(([runId, snapshot]) => ({ runId, snapshot }));
  }

  /** Restore snapshots from before a reload without clobbering live ones. */
  importSnapshots(entries: Array<{ runId: string; snapshot: FlowGraphSnapshot }>): void {
    for (const { runId, snapshot } of entries) {
      if (!this.snapshots.has(runId)) this.snapshots.set(runId, snapshot);
    }
    if (!this.activeRunId) this.activeRunId = Array.from(this.snapshots.keys()).at(-1);
  }

  /** Open (or reveal) the flow graph panel. */
  openOrReveal(runId?: string): vscode.WebviewPanel {
    if (runId && this.snapshots.has(runId)) {
      this.activeRunId = runId;
    } else if (!this.activeRunId) {
      this.activeRunId = Array.from(this.snapshots.keys()).at(-1);
    }
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.postActiveSnapshot();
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
    this.panel.webview.onDidReceiveMessage((msg: { type?: string; runId?: string; nodeId?: string }) => {
      if (msg.type === "webview-ready") {
        this.postActiveSnapshot();
      } else if (msg.type === "cancel-run" && msg.runId) {
        this.cancelEmitter.fire(msg.runId);
      } else if (msg.type === "retry-node" && msg.runId && msg.nodeId) {
        this.retryEmitter.fire({ runId: msg.runId, nodeId: msg.nodeId });
      }
    }, null, this.ctx.subscriptions);
    this.panel.onDidDispose(() => (this.panel = undefined), null, this.ctx.subscriptions);
    return this.panel;
  }

  /** Update the flow graph with the latest node statuses. */
  updateNode(runId: string, node: TaskGraphNode): void {
    const snapshot = this.snapshots.get(runId);
    if (!snapshot) return;
    const index = snapshot.graph.nodes.findIndex((candidate) => candidate.id === node.id);
    if (index >= 0) snapshot.graph.nodes[index] = node;
    else snapshot.graph.nodes.push(node);
    if (this.activeRunId === runId) this.postActiveSnapshot();
    // High-frequency during a run, but the persist hook is debounced.
    this.persistHook?.();
  }

  /** Add an agent communication message (renders as a communication edge). */
  addAgentMessage(runId: string, msg: AgentMessage): void {
    const snapshot = this.snapshots.get(runId);
    if (!snapshot) return;
    snapshot.messages.push(msg);
    if (this.activeRunId === runId) {
      this.post({ type: "agent-message", message: msg });
    }
  }

  /** Set a new task graph (resets the view). */
  setTaskGraph(runId: string, graph: TaskGraph): void {
    const previous = this.snapshots.get(runId);
    this.snapshots.set(runId, { runId, graph, messages: previous?.messages ?? [], setupSteps: previous?.setupSteps });
    this.activeRunId = runId;
    if (this.panel) this.postActiveSnapshot();
    this.persistHook?.();
  }

  /** Attach the run's derived setup/run instructions (markdown lines). */
  setSetupSteps(runId: string, steps: string[]): void {
    const snapshot = this.snapshots.get(runId);
    if (!snapshot || steps.length === 0) return;
    snapshot.setupSteps = steps;
    if (this.activeRunId === runId) this.postActiveSnapshot();
  }

  /** Whether a retained graph exists for a conversation run. */
  hasGraph(runId: string): boolean {
    return this.snapshots.has(runId);
  }

  private postActiveSnapshot(): void {
    if (!this.activeRunId) return;
    const snapshot = this.snapshots.get(this.activeRunId);
    if (!snapshot) return;
    this.post({ type: "flow-graph-state", snapshot });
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
    this.cancelEmitter.dispose();
    this.retryEmitter.dispose();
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
