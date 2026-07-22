import { DiffEntry } from "../shared/types";

export interface RiskAssessment {
  score: number; // 0..1
  level: "low" | "medium" | "high";
  factors: string[];
}

/**
 * Pure risk scoring function — no vscode dependency, so it's unit-testable.
 *
 * Factors:
 *   - Number of files affected
 *   - Large diffs (>5KB change)
 *   - Sensitive paths (package.json, tsconfig, lock files, .git)
 *   - File deletions (after is empty)
 */
export function assessRisk(diffs: DiffEntry[]): RiskAssessment {
  const factors: string[] = [];
  let score = 0;

  // Factor: number of files
  if (diffs.length > 10) {
    score += 0.3;
    factors.push(`${diffs.length} files affected (>10)`);
  } else if (diffs.length > 5) {
    score += 0.15;
    factors.push(`${diffs.length} files affected (>5)`);
  }

  // Factor: large diffs
  const largeDiffs = diffs.filter((d) => {
    const afterLen = (d.after ?? "").length;
    const beforeLen = (d.before ?? "").length;
    return Math.abs(afterLen - beforeLen) > 5000;
  });
  if (largeDiffs.length > 0) {
    score += 0.2;
    factors.push(`${largeDiffs.length} large diffs (>5KB change)`);
  }

  // Factor: sensitive paths
  const sensitive = diffs.filter((d) =>
    /package\.json|tsconfig\.json|\.git|lock\b/i.test(d.filePath)
  );
  if (sensitive.length > 0) {
    score += 0.25;
    factors.push(`${sensitive.length} sensitive files (config/lock)`);
  }

  // Factor: deletions (after is empty)
  const deletions = diffs.filter((d) => (d.after ?? "").length === 0);
  if (deletions.length > 0) {
    score += 0.2;
    factors.push(`${deletions.length} file deletions`);
  }

  score = Math.min(1, score);
  const level: RiskAssessment["level"] = score >= 0.6 ? "high" : score >= 0.3 ? "medium" : "low";
  return { score, level, factors };
}
