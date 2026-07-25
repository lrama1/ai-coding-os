import * as vscode from "vscode";
import { DiffEntry } from "../shared/types";
import { AuditLog } from "./auditLog";
import { RollbackManager } from "./rollbackManager";
import { assessRisk, RiskAssessment } from "./riskScoring";
import { reconcileDiff } from "./diffReconciler";

export { RiskAssessment } from "./riskScoring";

export interface GuardrailValidation {
  allowed: boolean;
  reason?: string;
  risk: RiskAssessment;
}

/**
 * Guardrails — validates proposed diffs before they are applied.
 *
 * Checks (per spec §9):
 *   - Max files changed
 *   - Subsystem boundaries (via ContextManager)
 *   - Risk scoring
 *   - Diff approval required
 *   - Rollback snapshot before apply
 */
export class Guardrails {
  private rollbackMgr: RollbackManager | undefined;

  constructor(private audit: AuditLog) {}

  setRollbackManager(rb: RollbackManager): void {
    this.rollbackMgr = rb;
  }

  /** Assess risk for a set of diffs. */
  assessRisk(diffs: DiffEntry[]): RiskAssessment {
    return assessRisk(diffs);
  }

  /**
   * Validate hard safety limits and assess risk. High risk requires explicit
   * approval downstream; it is not itself a reason to abort expected
   * multi-file implementation work.
   */
  async validate(diffs: DiffEntry[], agentId: string): Promise<GuardrailValidation> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.guardrails");
    // Scaffold agent gets a higher limit (new projects need many files)
    const maxFiles = agentId === "scaffold"
      ? Math.max(cfg.get<number>("maxFilesPerChange", 20)!, 100)
      : cfg.get<number>("maxFilesPerChange", 20)!;
    if (diffs.length > maxFiles) {
      const reason = `${diffs.length} files exceeds the ${maxFiles}-file limit`;
      this.audit.log("guardrail", `Blocked: ${reason}`, { agentId });
      return { allowed: false, reason, risk: this.assessRisk(diffs) };
    }

    const risk = this.assessRisk(diffs);
    this.audit.log("guardrail", `Risk assessment: ${risk.level} (${risk.score.toFixed(2)})`, {
      agentId,
      factors: risk.factors,
    });
    if (risk.level === "high") {
      this.audit.log("guardrail", "High-risk change requires explicit approval before application", {
        agentId,
        factors: risk.factors,
      });
    }
    return { allowed: true, risk };
  }

  /** Apply approved diffs. Snapshots first for rollback. Returns per-file success. */
  async applyApproved(diffs: DiffEntry[], targetDir?: string): Promise<Array<{ filePath: string; ok: boolean; error?: string }>> {
    const approved = diffs.filter((d) => d.approved);
    if (approved.length === 0) {
      return diffs.map((d) => ({ filePath: d.filePath, ok: false, error: "Not approved" }));
    }

    // Snapshot before applying
    let sessionId: string | undefined;
    if (this.rollbackMgr) {
      sessionId = await this.rollbackMgr.snapshot(approved);
    }

    const out: Array<{ filePath: string; ok: boolean; error?: string }> = [];
    for (const d of approved) {
      try {
        // Resolve paths:
        // - If the filePath is already absolute, use it as-is
        // - If targetDir is set, resolve relative to it
        // - Otherwise resolve against the workspace root
        const path = require("path");
        let resolved: string;
        if (path.isAbsolute(d.filePath)) {
          resolved = d.filePath;
        } else if (targetDir) {
          resolved = path.join(targetDir, d.filePath);
        } else if (vscode.workspace.workspaceFolders?.[0]) {
          resolved = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, d.filePath).fsPath;
        } else {
          resolved = d.filePath;
        }
        const uri = vscode.Uri.file(resolved);

        let current: string | undefined;
        try {
          current = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
        } catch {
          current = undefined;
        }

        const reconciled = reconcileDiff(current, d);
        if ("error" in reconciled) {
          this.audit.log("diff", `Rejected diff for ${resolved}: ${reconciled.error}`, { sessionId });
          out.push({ filePath: resolved, ok: false, error: reconciled.error });
          continue;
        }

        // Ensure parent directory exists
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(reconciled.content, "utf8"));
        this.audit.log("diff", `Applied diff to ${resolved} (${reconciled.mode})`, { sessionId });
        out.push({ filePath: resolved, ok: true });
      } catch (e: any) {
        const errMsg = String(e?.message ?? e);
        this.audit.log("diff", `Failed to apply diff to ${d.filePath}: ${errMsg}`);
        out.push({ filePath: d.filePath, ok: false, error: errMsg });
      }
    }
    return out;
  }

  /** Roll back a previously applied session. */
  async rollback(sessionId: string): Promise<void> {
    if (!this.rollbackMgr) throw new Error("Rollback manager not configured");
    await this.rollbackMgr.rollback(sessionId);
  }

  /** List recent rollback sessions. */
  listSessions() {
    if (!this.rollbackMgr) return [];
    return this.rollbackMgr.listSessions();
  }
}
