import * as vscode from "vscode";
import { IndexService } from "../indexing/indexService";

export class IndexStatusProvider implements vscode.TreeDataProvider<StatusItem> {
  private readonly emitter = new vscode.EventEmitter<StatusItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private indexService: IndexService) {
    indexService.onStatusChange(() => this.emitter.fire(undefined));
  }

  getTreeItem(element: StatusItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: StatusItem): StatusItem[] {
    if (element) return [];
    const s = this.indexService.getStatus();
    return [
      new StatusItem(`State: ${s.state}`, vscode.TreeItemCollapsibleState.None),
      new StatusItem(`Files: ${s.filesIndexed}`, vscode.TreeItemCollapsibleState.None),
      new StatusItem(`Projects: ${s.projects.join(", ") || "(none)"}`, vscode.TreeItemCollapsibleState.None),
      new StatusItem(
        `Updated: ${s.lastUpdated ? new Date(s.lastUpdated).toLocaleTimeString() : "—"}`,
        vscode.TreeItemCollapsibleState.None
      ),
      ...(s.message ? [new StatusItem(s.message, vscode.TreeItemCollapsibleState.None)] : []),
    ];
  }
}

class StatusItem extends vscode.TreeItem {
  constructor(label: string, collapsible: vscode.TreeItemCollapsibleState) {
    super(label, collapsible);
  }
}
