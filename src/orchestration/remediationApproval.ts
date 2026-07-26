/**
 * Auto-approval policy for remediation diffs.
 *
 * After the user approves a change, verification may find compile or runtime
 * errors and propose a fix. That fix used to go back through the modal every
 * round — approve → verify → fix → approve → verify — which makes the human
 * the inner loop of the repair cycle. But the user already approved the
 * *change*; making that same change compile is not a new decision. A
 * remediation round that stays strictly inside the files the user just
 * approved is applied without another click (logged, snapshotted, and
 * rollback-able like everything else).
 *
 * The moment a remediation reaches for a file the user has NOT approved —
 * a new file, a config, anything outside the set — it goes back to the
 * modal. Scope, not origin, is what makes a change safe to fast-track.
 *
 * No `vscode` import — unit tested directly.
 */

import { DiffEntry } from "../shared/types";

/** Normalize for comparison: separators, "./", case (Windows paths). */
function comparable(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
}

export interface AutoApproveDecision {
  approve: boolean;
  reason: string;
}

/**
 * Decide whether a remediation diff set can be applied without a new modal.
 *
 * `approvedPaths` are the file paths the user approved in this run (as they
 * appeared in the approved diffs/files — relative or absolute). A
 * remediation qualifies only when every diff it proposes targets one of
 * those files. Suffix matching handles the relative-vs-absolute mismatch:
 * an approved `client/src/App.tsx` covers a remediation to
 * `D:/proj/client/src/App.tsx` and vice versa, but never a *different* file.
 */
export function decideAutoApprove(
  remediationDiffs: DiffEntry[],
  approvedPaths: string[],
  opts: { enabled: boolean; roundsRemaining: number }
): AutoApproveDecision {
  if (!opts.enabled) return { approve: false, reason: "auto-approval disabled by setting" };
  if (opts.roundsRemaining <= 0) {
    // Repeated remediation of the same approval smells like a loop that is
    // not converging; a human should look before more code lands.
    return { approve: false, reason: "auto-approval round limit reached for this approval" };
  }
  if (remediationDiffs.length === 0) return { approve: false, reason: "no diffs" };

  const approved = approvedPaths.map(comparable).filter((p) => p !== "");
  if (approved.length === 0) return { approve: false, reason: "no approved file set to compare against" };

  for (const diff of remediationDiffs) {
    const target = comparable(diff.filePath);
    const covered = approved.some(
      (a) => a === target || a.endsWith(`/${target}`) || target.endsWith(`/${a}`)
    );
    if (!covered) {
      return {
        approve: false,
        reason: `remediation touches ${diff.filePath}, which is outside the approved file set`,
      };
    }
    // A creation-shaped diff for a covered path is a full overwrite of a
    // file the user approved — still within scope. A creation for a NEW
    // path was already caught by the coverage check above.
  }

  return {
    approve: true,
    reason: `all ${remediationDiffs.length} remediation diff(s) stay within the ${approvedPaths.length} approved file(s)`,
  };
}
