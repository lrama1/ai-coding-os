import * as vscode from "vscode";
import { ProjectIndex } from "./projectIndex";
import { IndexManager } from "./indexManager";
import { IndexStatus } from "../shared/types";

/**
 * Top-level coordinator that owns the IndexManager and exposes
 * a singleton to the rest of the extension.
 */
export class IndexService implements vscode.Disposable {
  private manager: IndexManager;
  private status: IndexStatus = {
    state: "idle",
    filesIndexed: 0,
    projects: [],
    lastUpdated: 0,
  };
  private readonly statusEmitter = new vscode.EventEmitter<IndexStatus>();
  readonly onStatusChange = this.statusEmitter.event;

  constructor(ctx: vscode.ExtensionContext) {
    this.manager = new IndexManager(ctx);
  }

  getProjectIndex(project: string): ProjectIndex {
    return this.manager.getProjectIndex(project);
  }

  async reindexWorkspace(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      this.setStatus({ ...this.status, state: "error", message: "No workspace folder open." });
      return;
    }
    this.setStatus({ ...this.status, state: "indexing", message: "Indexing workspace…" });
    try {
      const start = Date.now();
      const counts = await this.manager.indexWorkspace(folders);
      const total = counts.reduce((a, b) => a + b, 0);
      const elapsed = Date.now() - start;
      this.setStatus({
        state: "ready",
        filesIndexed: total,
        projects: folders.map((f) => f.name),
        lastUpdated: Date.now(),
        message: `Indexed ${total} files in ${elapsed}ms`,
      });
    } catch (e: any) {
      this.setStatus({ ...this.status, state: "error", message: String(e?.message ?? e) });
    }
  }

  getStatus(): IndexStatus {
    return this.status;
  }

  setStatus(s: IndexStatus): void {
    this.status = s;
    this.statusEmitter.fire(s);
  }

  onFileChange(filePath: string, changeType: "create" | "modify" | "delete"): void {
    this.manager.onFileChange(filePath, changeType);
  }

  dispose(): void {
    this.manager.dispose();
    this.statusEmitter.dispose();
  }
}
