import * as vscode from "vscode";
import { AgentHost } from "../orchestration/agentHost";
import { ModelRouter } from "../llm/modelRouter";

export class AgentsTreeProvider implements vscode.TreeDataProvider<AgentItem> {
  private readonly emitter = new vscode.EventEmitter<AgentItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private agentHost: AgentHost, private modelRouter?: ModelRouter) {
    agentHost.onAgentsChange(() => this.emitter.fire(undefined));
  }

  /** Force a refresh of the tree (e.g. after env provider detection). */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: AgentItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: AgentItem): AgentItem[] {
    if (element) return [];
    const roles = this.agentHost.listRoles();
    const agents = this.agentHost.list();
    // Use sync resolution if the env provider cache is populated,
    // otherwise fall back to the raw config (the cache will be
    // populated after the first resolve call).
    const roleItems = roles.map((role) => {
      const worker = this.agentHost.get(role.defaultWorkerId);
      const effective = worker && this.modelRouter
        ? this.modelRouter.resolveForDisplaySync(worker.modelConfig, { modelPinned: worker.modelPinned })
        : worker
          ? { config: worker.modelConfig, source: "worker-default" }
          : undefined;
      const model = effective ? ` → ${effective.config.provider}/${effective.config.modelId}` : "";
      const item = new AgentItem(`${role.displayName}${model}`, vscode.TreeItemCollapsibleState.None, role.id);
      item.description = role.description;
      item.tooltip = `${role.description}\nDefault worker: ${role.defaultWorkerId}${model}`;
      return item;
    });
    const workerItems = agents.map((a) => {
      const effective = this.modelRouter?.resolveForDisplaySync(a.modelConfig, { modelPinned: a.modelPinned }) ?? { config: a.modelConfig, source: "agent-default" };
      const isOverridden = effective.source !== "agent-default";
      const label = isOverridden
        ? `${a.displayName} → ${effective.config.provider}/${effective.config.modelId}`
        : `${a.displayName} (${a.modelConfig.provider}/${a.modelConfig.modelId})`;
      const item = new AgentItem(label, vscode.TreeItemCollapsibleState.None, a.id);
      if (isOverridden) {
        item.tooltip = `Configured: ${a.modelConfig.provider}/${a.modelConfig.modelId}\nEffective: ${effective.config.provider}/${effective.config.modelId}\nReason: ${effective.source}`;
        item.description = `→ ${effective.config.provider}/${effective.config.modelId}`;
      } else {
        item.tooltip = `${a.modelConfig.provider}/${a.modelConfig.modelId}`;
      }
      return item;
    });
    return [...roleItems, ...workerItems];
  }
}

class AgentItem extends vscode.TreeItem {
  constructor(label: string, collapsible: vscode.TreeItemCollapsibleState, public readonly agentId: string) {
    super(label, collapsible);
    this.contextValue = "agent";
  }
}
