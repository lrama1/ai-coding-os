import * as vscode from "vscode";
import { AuditEntry } from "../shared/types";
import * as path from "path";
import * as fs from "fs";

/**
 * AuditLog — writes audit entries to <workspace>/.ai-coding/audit.log
 * and an in-memory ring buffer for the UI.
 */
export class AuditLog implements vscode.Disposable {
  private buffer: AuditEntry[] = [];
  private readonly emitter = new vscode.EventEmitter<AuditEntry>();
  readonly onEntry = this.emitter.event;
  private logPath: string | undefined;

  constructor() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (root) {
      const dir = path.join(root, ".ai-coding");
      fs.mkdirSync(dir, { recursive: true });
      this.logPath = path.join(dir, "audit.log");
    }
  }

  log(category: AuditEntry["category"], message: string, meta?: Record<string, unknown>): void {
    const enabled = vscode.workspace.getConfiguration("aiCodingOS.audit").get<boolean>("log", true);
    if (!enabled) return;
    const entry: AuditEntry = { ts: Date.now(), category, message, meta };
    this.buffer.push(entry);
    if (this.buffer.length > 500) this.buffer.shift();
    this.emitter.fire(entry);
    if (this.logPath) {
      try {
        fs.appendFileSync(this.logPath, JSON.stringify(entry) + "\n");
      } catch {
        // ignore
      }
    }
  }

  recent(limit = 100): AuditEntry[] {
    return this.buffer.slice(-limit);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
