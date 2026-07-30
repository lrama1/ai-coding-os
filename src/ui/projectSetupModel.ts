/**
 * New-project setup form logic.
 *
 * The old flow was two stacked VS Code quick inputs: a folder picker, then a
 * one-line name box. Both are easy to miss (they appear at the top of the
 * window, away from where the user is reading), neither shows the resulting
 * path, and neither warns that the target already exists — so a typo landed
 * a project inside an unrelated folder with no way to tell until afterwards.
 *
 * This module is the vscode-free half: name validation, path composition,
 * and the warnings the form shows. The panel that renders it lives in
 * `projectSetupPanel.ts`.
 */

import { ProjectDecision, ProjectDecisionId } from "../orchestration/projectDecisions";

export interface ProjectSetupPrefill {
  /** Suggested folder name, inferred from the prompt. */
  name: string;
  /** Suggested parent directory. */
  parentDir: string;
  /** The request being generated, shown for confirmation. */
  prompt: string;
  /**
   * Project-shaping choices the request left open (data store, auth…).
   * Asking them here costs one screen; asking them mid-run costs a separate
   * interruption per decision.
   */
  decisions?: ProjectDecision[];
}

export interface ProjectSetupResult {
  /** Absolute path of the project folder to create. */
  targetDir: string;
  /**
   * Extra requirements typed in the form. This is the last moment before
   * planning starts and the first time the user sees "a project is about to
   * be generated" — capturing what they add here is far cheaper than a
   * remediation round afterwards.
   */
  additionalRequirements?: string;
  /** Answers to the project-shaping decisions shown on the form. */
  decisions?: Partial<Record<ProjectDecisionId, string>>;
}

export type NameProblem = "empty" | "invalid-chars" | "leading-dot" | "too-long" | "reserved";

const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
  "node_modules", ".git",
]);

/** Validate a project folder name. Returns undefined when it is usable. */
export function validateProjectName(raw: string): NameProblem | undefined {
  const name = raw.trim();
  if (name === "") return "empty";
  if (name.length > 64) return "too-long";
  if (name.startsWith(".")) return "leading-dot";
  // Windows is the strictest target: no <>:"/\|?* and no trailing dot/space.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) return "invalid-chars";
  if (RESERVED_NAMES.has(name.toLowerCase())) return "reserved";
  return undefined;
}

/** Human-readable message for a name problem. */
export function describeNameProblem(problem: NameProblem): string {
  switch (problem) {
    case "empty":
      return "Enter a folder name for the project.";
    case "invalid-chars":
      return "Use letters, numbers, hyphens, underscores, and dots only — and start with a letter or number.";
    case "leading-dot":
      return "A name starting with a dot creates a hidden folder.";
    case "too-long":
      return "Keep the name under 64 characters.";
    case "reserved":
      return "That name is reserved by the operating system or by tooling.";
  }
}

/** Join a parent directory and a name, preserving the parent's separator style. */
export function composeTargetPath(parentDir: string, name: string): string {
  const parent = parentDir.trim().replace(/[\\/]+$/, "");
  const cleanName = name.trim();
  if (!parent) return cleanName;
  if (!cleanName) return parent;
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return `${parent}${sep}${cleanName}`;
}

export interface TargetWarning {
  level: "error" | "warning";
  message: string;
}

export interface TargetProbe {
  exists(p: string): boolean;
  isDirectory(p: string): boolean;
  /** Entry names in a directory; empty when unreadable. */
  readDir(p: string): string[];
}

/**
 * What the form should warn about before the user commits.
 *
 * Generating into an existing non-empty folder is the expensive mistake:
 * the scaffold overwrites files it did not create, and the user finds out
 * after approval. It is allowed (re-generating into a scratch folder is
 * legitimate) but never silent.
 */
export function inspectTarget(targetDir: string, parentDir: string, probe: TargetProbe): TargetWarning[] {
  const out: TargetWarning[] = [];
  const parent = parentDir.trim().replace(/[\\/]+$/, "");
  if (!parent) {
    out.push({ level: "error", message: "Choose a location for the project." });
    return out;
  }
  if (!probe.exists(parent)) {
    out.push({ level: "error", message: `The location does not exist: ${parent}` });
    return out;
  }
  if (!probe.isDirectory(parent)) {
    out.push({ level: "error", message: `The location is not a folder: ${parent}` });
    return out;
  }
  if (probe.exists(targetDir)) {
    if (!probe.isDirectory(targetDir)) {
      out.push({ level: "error", message: "A file with that name already exists here." });
      return out;
    }
    const entries = probe.readDir(targetDir).filter((e) => e !== "." && e !== "..");
    if (entries.length > 0) {
      out.push({
        level: "warning",
        message:
          `That folder already exists and contains ${entries.length} item(s). ` +
          `Generated files may overwrite what is there.`,
      });
    } else {
      out.push({ level: "warning", message: "That folder already exists but is empty — it will be used as-is." });
    }
  }
  return out;
}

/** Whether the form can be submitted. */
export function canSubmit(name: string, warnings: TargetWarning[]): boolean {
  return validateProjectName(name) === undefined && !warnings.some((w) => w.level === "error");
}
