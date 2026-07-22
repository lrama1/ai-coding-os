import * as vscode from "vscode";
import { ProjectIndex } from "./projectIndex";

/**
 * IndexManager owns one ProjectIndex per workspace folder ("project").
 * Handles incremental file-change events with debouncing.
 */
export class IndexManager implements vscode.Disposable {
  private indexes = new Map<string, ProjectIndex>();
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  private debounceMs: number;
  private excludeGlobs: string[];
  private maxFiles: number;
  private disposables: vscode.Disposable[] = [];

  constructor(_ctx: vscode.ExtensionContext) {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.indexing");
    this.debounceMs = cfg.get<number>("debounceMs", 400)!;
    this.excludeGlobs = cfg.get<string[]>("excludeGlobs", [])!;
    this.maxFiles = cfg.get<number>("maxFiles", 50000)!;

    // Watch filesystem
    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    watcher.onDidCreate((uri) => this.onFileChange(uri.fsPath, "create"));
    watcher.onDidChange((uri) => this.onFileChange(uri.fsPath, "modify"));
    watcher.onDidDelete((uri) => this.onFileChange(uri.fsPath, "delete"));
    this.disposables.push(watcher);
  }

  getProjectIndex(project: string): ProjectIndex {
    let idx = this.indexes.get(project);
    if (!idx) {
      const folder = vscode.workspace.workspaceFolders?.find((f) => f.name === project);
      const root = folder?.uri.fsPath ?? "";
      idx = new ProjectIndex(project, root);
      this.indexes.set(project, idx);
    }
    return idx;
  }

  /** Index all workspace folders. Returns per-project file counts. */
  async indexWorkspace(folders: readonly vscode.WorkspaceFolder[]): Promise<number[]> {
    const counts: number[] = [];
    for (const folder of folders) {
      const idx = this.getProjectIndex(folder.name);
      const count = await idx.build(this.excludeGlobs, this.maxFiles);
      counts.push(count);
    }
    return counts;
  }

  onFileChange(filePath: string, changeType: "create" | "modify" | "delete"): void {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
    if (!folder) return;
    const idx = this.getProjectIndex(folder.name);
    const key = `${folder.name}:${filePath}`;
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const delay = changeType === "create" || changeType === "delete" ? 0 : this.debounceMs;
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      idx.refreshFile(filePath, changeType).catch((e) => {
        console.error(`[ai-coding-os] refreshFile failed for ${filePath}:`, e);
      });
    }, delay);
    this.debounceTimers.set(key, timer);
  }

  dispose(): void {
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const idx of this.indexes.values()) idx.dispose();
    this.indexes.clear();
    for (const d of this.disposables) d.dispose();
  }
}
