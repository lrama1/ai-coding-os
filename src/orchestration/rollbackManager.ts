import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { DiffEntry } from "../shared/types";
import { AuditLog } from "./auditLog";

/**
 * RollbackManager — snapshots files before applying diffs, so an agent
 * session can be undone.
 *
 * Snapshots are stored under <workspace>/.ai-coding/snapshots/<sessionId>/
 * as copies of the original files. A manifest.json records the session.
 */
export class RollbackManager {
  private readonly snapshotsDir: string;

  constructor(private audit: AuditLog, workspaceRoot: string) {
    this.snapshotsDir = path.join(workspaceRoot, ".ai-coding", "snapshots");
  }

  /** Snapshot the files that will be modified by `diffs`. Returns a session id. */
  async snapshot(diffs: DiffEntry[]): Promise<string> {
    const sessionId = `session-${Date.now()}`;
    const dir = path.join(this.snapshotsDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const manifest: Array<{ filePath: string; snapshotPath: string; existed: boolean }> = [];
    for (const d of diffs) {
      const rel = this.relFromWorkspace(d.filePath);
      const snapPath = path.join(dir, rel.replace(/[\\/]/g, "__") + ".orig");
      let existed = false;
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(d.filePath));
        fs.mkdirSync(path.dirname(snapPath), { recursive: true });
        fs.writeFileSync(snapPath, Buffer.from(bytes));
        existed = true;
      } catch {
        // file didn't exist — nothing to snapshot
      }
      manifest.push({ filePath: d.filePath, snapshotPath: snapPath, existed });
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    this.audit.log("guardrail", `Snapshot created: ${sessionId} (${manifest.length} files)`);
    return sessionId;
  }

  /** Roll back a session: restore original file contents. */
  async rollback(sessionId: string): Promise<Array<{ filePath: string; ok: boolean; error?: string }>> {
    const dir = path.join(this.snapshotsDir, sessionId);
    const manifestPath = path.join(dir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`No snapshot session found: ${sessionId}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Array<{
      filePath: string;
      snapshotPath: string;
      existed: boolean;
    }>;
    const out: Array<{ filePath: string; ok: boolean; error?: string }> = [];
    for (const entry of manifest) {
      try {
        if (entry.existed && fs.existsSync(entry.snapshotPath)) {
          const content = fs.readFileSync(entry.snapshotPath);
          await vscode.workspace.fs.writeFile(vscode.Uri.file(entry.filePath), content);
        } else {
          // File didn't exist before — delete it
          try {
            await vscode.workspace.fs.delete(vscode.Uri.file(entry.filePath));
          } catch {
            // already gone
          }
        }
        out.push({ filePath: entry.filePath, ok: true });
      } catch (e: any) {
        out.push({ filePath: entry.filePath, ok: false, error: String(e?.message ?? e) });
      }
    }
    this.audit.log("guardrail", `Rollback ${sessionId}: ${out.filter((o) => o.ok).length}/${out.length} restored`);
    return out;
  }

  /** List recent sessions for the UI. */
  listSessions(): Array<{ id: string; createdAt: number; fileCount: number }> {
    if (!fs.existsSync(this.snapshotsDir)) return [];
    const out: Array<{ id: string; createdAt: number; fileCount: number }> = [];
    for (const name of fs.readdirSync(this.snapshotsDir)) {
      const dir = path.join(this.snapshotsDir, name);
      const manifestPath = path.join(dir, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as any[];
        const stat = fs.statSync(dir);
        out.push({ id: name, createdAt: stat.mtimeMs, fileCount: manifest.length });
      } catch {
        // skip
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  private relFromWorkspace(fsPath: string): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
    if (!folder) return path.basename(fsPath);
    return path.relative(folder.uri.fsPath, fsPath);
  }
}
