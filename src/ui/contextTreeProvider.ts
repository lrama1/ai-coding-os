import * as vscode from "vscode";
import * as path from "path";
import { ContextManager } from "../context/contextManager";
import { ContextProfile } from "../shared/types";

/**
 * ContextTreeProvider — workspace tree for the Context Picker.
 *
 * Each folder/file is a checkable item. Checking toggles inclusion in the
 * active profile; right-click offers "Exclude" and "Set agent visibility".
 *
 * State is stored in the active ContextProfile (or a transient scratch
 * profile if none is active).
 */
export class ContextTreeProvider implements vscode.TreeDataProvider<ContextNode> {
  private readonly emitter = new vscode.EventEmitter<ContextNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private contextManager: ContextManager) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: ContextNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ContextNode): Promise<ContextNode[]> {
    const profile = this.getActiveOrScratch();
    if (!element) {
      // Root: workspace folders
      const folders = vscode.workspace.workspaceFolders ?? [];
      return folders.map((f) => {
        const rel = ".";
        const included = profile.included.length === 0 || profile.included.some((g) => this.match(rel, g));
        const node = new ContextNode(f.name, f.uri.fsPath, vscode.TreeItemCollapsibleState.Collapsed, "folder");
        node.checkboxState = included
          ? vscode.TreeItemCheckboxState.Checked
          : vscode.TreeItemCheckboxState.Unchecked;
        node.tooltip = f.uri.fsPath;
        return node;
      });
    }
    // Children of a directory
    try {
      const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(element.fsPath));
      const out: ContextNode[] = [];
      for (const [name, type] of entries) {
        if (name.startsWith(".") || name.startsWith("$") || name === "node_modules" || name === "System Volume Information" || name === "out" || name === "dist" || name === "build") {
          continue;
        }
        const full = path.join(element.fsPath, name);
        const rel = this.relFromWorkspace(full);
        const isDir = type === vscode.FileType.Directory;
        const included = profile.included.length === 0 || profile.included.some((g) => this.match(rel, g));
        const excluded = profile.excluded.some((g) => this.match(rel, g));
        const node = new ContextNode(
          name,
          full,
          isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
          isDir ? "folder" : "file"
        );
        node.checkboxState = excluded
          ? vscode.TreeItemCheckboxState.Unchecked
          : included
          ? vscode.TreeItemCheckboxState.Checked
          : vscode.TreeItemCheckboxState.Unchecked;
        node.tooltip = full;
        node.contextValue = isDir ? "contextFolder" : "contextFile";
        out.push(node);
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Toggle a path's inclusion in the active profile. */
  togglePath(fsPath: string, checked: boolean): void {
    const profile = this.getActiveOrScratch();
    const rel = this.relFromWorkspace(fsPath);
    if (checked) {
      if (!profile.included.includes(rel)) profile.included.push(rel);
      profile.excluded = profile.excluded.filter((g) => g !== rel);
    } else {
      profile.included = profile.included.filter((g) => g !== rel);
      if (!profile.excluded.includes(rel)) profile.excluded.push(rel);
    }
    this.contextManager.save(profile);
    this.refresh();
  }

  /** Set agent visibility for a path prefix. */
  setAgentVisibility(agentId: string, prefix: string): void {
    const profile = this.getActiveOrScratch();
    const cur = profile.agentVisibility[agentId] ?? [];
    if (!cur.includes(prefix)) cur.push(prefix);
    profile.agentVisibility[agentId] = cur;
    this.contextManager.save(profile);
    this.refresh();
  }

  private getActiveOrScratch(): ContextProfile {
    let p = this.contextManager.getActive();
    if (!p) {
      p = {
        id: "scratch",
        name: "Scratch",
        included: [],
        excluded: [],
        agentVisibility: {},
      };
      this.contextManager.setActive(p.id);
      this.contextManager.save(p);
    }
    return p;
  }

  private relFromWorkspace(fsPath: string): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
    if (!folder) return fsPath;
    return path.relative(folder.uri.fsPath, fsPath).replace(/\\/g, "/");
  }

  private match(s: string, pattern: string): boolean {
    if (!pattern || pattern === ".") return true;
    if (pattern === "*") return true;
    return s === pattern || s.startsWith(pattern + "/") || s.startsWith(pattern);
  }
}

export class ContextNode extends vscode.TreeItem {
  constructor(
    label: string,
    public readonly fsPath: string,
    collapsible: vscode.TreeItemCollapsibleState,
    public readonly nodeType: "folder" | "file"
  ) {
    super(label, collapsible);
    this.contextValue = nodeType === "folder" ? "contextFolder" : "contextFile";
  }
}
