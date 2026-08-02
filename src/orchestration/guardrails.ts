import * as vscode from "vscode";
import { DiffEntry } from "../shared/types";
import { AuditLog } from "./auditLog";
import { RollbackManager } from "./rollbackManager";
import { assessRisk, RiskAssessment } from "./riskScoring";
import { reconcileDiff } from "./diffReconciler";
import { findEditBlockMarkerLine } from "./editBlocks";

export { RiskAssessment } from "./riskScoring";

export interface GuardrailValidation {
  allowed: boolean;
  reason?: string;
  risk: RiskAssessment;
  /** Allowed, but the user should be told something before they approve. */
  warning?: string;
  /** Never auto-apply this change, whatever the risk score says. */
  requiresExplicitApproval?: boolean;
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
   *
   * The file-count limit exists to catch an agent that has misread the task
   * and started rewriting the project. It is not a statement that large
   * changes are forbidden — so when the change is guaranteed to reach a human
   * for approval, exceeding it is reported as a warning rather than a block.
   * The human is the real safety mechanism; refusing to even show them the
   * change leaves them with no way to proceed. When the change would be
   * applied without review, the limit stays hard: nothing else is watching.
   */
  async validate(diffs: DiffEntry[], agentId: string): Promise<GuardrailValidation> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.guardrails");
    // Scaffold agent gets a higher limit (new projects need many files)
    const maxFiles = agentId === "scaffold"
      ? Math.max(cfg.get<number>("maxFilesPerChange", 20)!, 100)
      : cfg.get<number>("maxFilesPerChange", 20)!;

    const risk = this.assessRisk(diffs);

    if (diffs.length > maxFiles) {
      const preview = diffs
        .slice(0, 15)
        .map((d) => d.filePath)
        .join(", ");
      const detail =
        `${diffs.length} files exceeds the ${maxFiles}-file limit` +
        ` (${preview}${diffs.length > 15 ? `, and ${diffs.length - 15} more` : ""})`;

      if (this.changesReachUserForApproval(cfg, risk.level)) {
        this.audit.log("guardrail", `Over the file limit but pending approval: ${detail}`, { agentId });
        return {
          allowed: true,
          risk,
          warning:
            `This change touches ${diffs.length} files, above the ${maxFiles}-file guardrail. ` +
            `Review it carefully before approving — a change much larger than the request usually ` +
            `means the agent rewrote more than it needed to.`,
          requiresExplicitApproval: true,
        };
      }

      this.audit.log("guardrail", `Blocked: ${detail}`, { agentId });
      return { allowed: false, reason: detail, risk };
    }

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

  /** True when this change cannot be written to disk without the user saying so. */
  private changesReachUserForApproval(
    cfg: vscode.WorkspaceConfiguration,
    riskLevel: RiskAssessment["level"]
  ): boolean {
    if (!cfg.get<boolean>("requireApproval", true)) return false;
    // Low-risk auto-approval would apply it without anyone looking.
    if (cfg.get<boolean>("autoApproveLowRisk", false) && riskLevel === "low") return false;
    return true;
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
    // Where the previous block for each file finished. Several blocks often
    // target one file, and repeated text (a `npm run build` fence in a README,
    // a closing brace) is only ambiguous until you know which part of the file
    // has already been consumed.
    const consumedUpTo = new Map<string, number>();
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

        // Scaffold output is written to disk during the run so downstream
        // agents can read it, and is staged here only so the user can review
        // it. Between the write and the approval the verifier and the build
        // repair loop may have fixed things in those very files; writing the
        // original content back would silently undo all of it.
        if (d.writtenToDisk && current !== undefined) {
          this.audit.log("diff", `Kept on-disk version of ${resolved} (already written; preserving later repairs)`, { sessionId });
          out.push({ filePath: resolved, ok: true });
          continue;
        }

        // A marker line in the payload means the model echoed the edit-block
        // format into its own answer; writing it corrupts the file.
        const marker = findEditBlockMarkerLine(d.after);
        if (marker) {
          const err = `the replacement contains the edit-block marker "${marker}" as a bare line (format artifact, not content)`;
          this.audit.log("diff", `Rejected diff for ${resolved}: ${err}`, { sessionId });
          out.push({ filePath: resolved, ok: false, error: err });
          continue;
        }

        const reconciled = reconcileDiff(current, d, { searchFrom: consumedUpTo.get(resolved) });
        if ("error" in reconciled) {
          this.audit.log("diff", `Rejected diff for ${resolved}: ${reconciled.error}`, { sessionId });
          out.push({ filePath: resolved, ok: false, error: reconciled.error });
          continue;
        }

        // Ensure parent directory exists
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(reconciled.content, "utf8"));
        // A rewrite or create replaces the whole file, so any offset recorded
        // by an earlier splice no longer refers to anything.
        if (reconciled.matchEnd === undefined) consumedUpTo.delete(resolved);
        else consumedUpTo.set(resolved, reconciled.matchEnd);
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
