/**
 * Diagnostics reporting — turn compiler/linter output into a repair prompt.
 *
 * Until now nothing checked whether generated code actually compiles. The
 * agent proposed edits, the edits were written, and the user found out when
 * they opened the file. This module formats the errors the language server
 * already knows about so they can be fed back for a repair pass.
 *
 * No `vscode` import — collection lives in `diagnosticsCollector.ts` so the
 * filtering and formatting rules can be unit tested.
 */

export type DiagnosticSeverity = "error" | "warning";

export interface CodeDiagnostic {
  filePath: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  severity: DiagnosticSeverity;
  message: string;
  /** e.g. "ts", "eslint" */
  source?: string;
  /** e.g. "2307" */
  code?: string;
}

export interface DiagnosticsReport {
  /** Markdown, ready to embed in a prompt. Empty when nothing is reportable. */
  text: string;
  included: CodeDiagnostic[];
  /** Errors excluded because they are missing installs, not code faults. */
  missingDependencies: string[];
  totalErrors: number;
  truncated: boolean;
}

/**
 * Patterns that mean "this package is not installed" across the supported
 * stacks. Each captures the module specifier.
 */
const MISSING_MODULE_PATTERNS: readonly RegExp[] = [
  // TypeScript / JavaScript
  /cannot find module ['"]([^'"]+)['"]/i,
  // Python: import machinery and mypy
  /no module named ['"]([^'"]+)['"]/i,
  /cannot find implementation or library stub for module named ['"]([^'"]+)['"]/i,
  // Go
  /no required module provides package ([^\s;]+)/i,
  /cannot find package ['"]?([^'"\s]+)['"]?/i,
  // Rust
  /use of undeclared crate or module `([^`]+)`/i,
  /can't find crate for `([^`]+)`/i,
];

/**
 * True when an error just means "dependencies are not installed".
 *
 * A freshly scaffolded project reports `Cannot find module 'react'` for every
 * import until `npm install` runs. Feeding those to an agent sends it
 * rewriting perfectly correct imports, so they are reported separately.
 * A *relative* import that does not resolve is a real bug and is kept.
 */
export function missingDependencyName(d: CodeDiagnostic): string | undefined {
  let specifier: string | undefined;
  for (const pattern of MISSING_MODULE_PATTERNS) {
    const match = pattern.exec(d.message);
    if (match) {
      specifier = match[1];
      break;
    }
  }
  if (!specifier) return undefined;
  if (specifier.startsWith(".") || specifier.startsWith("/")) return undefined;

  // Go import paths are domain-qualified and name the module as written.
  if (specifier.includes(".") && /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(specifier)) return specifier;
  // Python submodules: "package.module" → "package"
  if (specifier.includes(".") && !specifier.includes("/")) return specifier.split(".")[0];
  // Scoped packages and subpaths: "@scope/pkg/sub" → "@scope/pkg", "a/b" → "a"
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Stable key used to drop duplicate reports of the same problem. */
function dedupeKey(d: CodeDiagnostic): string {
  return `${d.filePath}:${d.line}:${d.column}:${d.message}`;
}

/**
 * Keep only the diagnostics worth a repair pass: errors, deduped, and not
 * caused by uninstalled dependencies.
 */
export function filterRepairable(diagnostics: CodeDiagnostic[]): {
  repairable: CodeDiagnostic[];
  missingDependencies: string[];
} {
  const seen = new Set<string>();
  const repairable: CodeDiagnostic[] = [];
  const missing = new Set<string>();

  for (const d of diagnostics) {
    if (d.severity !== "error") continue;
    const dep = missingDependencyName(d);
    if (dep) {
      missing.add(dep);
      continue;
    }
    const key = dedupeKey(d);
    if (seen.has(key)) continue;
    seen.add(key);
    repairable.push(d);
  }

  return { repairable, missingDependencies: [...missing].sort() };
}

export interface ReportOptions {
  /** Total diagnostics to include. Beyond this the model loses focus. */
  maxItems?: number;
  /** Per-file cap so one broken file cannot crowd out the others. */
  maxPerFile?: number;
}

/** Group diagnostics by file and render them as Markdown. */
export function buildDiagnosticsReport(
  diagnostics: CodeDiagnostic[],
  opts: ReportOptions = {}
): DiagnosticsReport {
  const maxItems = opts.maxItems ?? 40;
  const maxPerFile = opts.maxPerFile ?? 10;
  const { repairable, missingDependencies } = filterRepairable(diagnostics);

  if (repairable.length === 0) {
    return {
      text: "",
      included: [],
      missingDependencies,
      totalErrors: 0,
      truncated: false,
    };
  }

  const byFile = new Map<string, CodeDiagnostic[]>();
  for (const d of repairable) {
    const list = byFile.get(d.filePath) ?? [];
    list.push(d);
    byFile.set(d.filePath, list);
  }

  const included: CodeDiagnostic[] = [];
  const sections: string[] = [];

  for (const [filePath, all] of byFile) {
    if (included.length >= maxItems) break;
    const sorted = [...all].sort((a, b) => a.line - b.line || a.column - b.column);
    const room = Math.min(maxPerFile, maxItems - included.length);
    const shown = sorted.slice(0, room);
    included.push(...shown);
    const lines = shown.map((d) => {
      const where = `line ${d.line}, col ${d.column}`;
      const label = [d.source, d.code].filter(Boolean).join(" ");
      return `- ${where}${label ? ` (${label})` : ""}: ${d.message}`;
    });
    const hidden = sorted.length - shown.length;
    if (hidden > 0) lines.push(`- …and ${hidden} more error(s) in this file`);
    sections.push(`### ${filePath}\n${lines.join("\n")}`);
  }

  const truncated = included.length < repairable.length;
  const header = `## Compiler and linter errors (${repairable.length} error${repairable.length === 1 ? "" : "s"}${
    truncated ? `, showing ${included.length}` : ""
  })`;

  const notes: string[] = [];
  if (missingDependencies.length > 0) {
    notes.push(
      `\n> Not listed above: unresolved imports for ${missingDependencies
        .map((d) => `\`${d}\``)
        .join(", ")}. Those are uninstalled packages, not code faults — do not rewrite those imports.`
    );
  }

  return {
    text: [header, "", ...sections, ...notes].join("\n"),
    included,
    missingDependencies,
    totalErrors: repairable.length,
    truncated,
  };
}

/** Build the repair instruction sent to a code agent. */
export function buildRepairPrompt(report: DiagnosticsReport, originalPrompt: string): string {
  return [
    "The changes for this request were applied, but the project no longer compiles cleanly.",
    "Fix every error listed below. Change as little as possible — do not refactor, rename, or restyle anything the errors do not force you to touch.",
    "If an error is a false positive, say so instead of editing around it.",
    "",
    report.text,
    "",
    "---",
    "",
    "Original request (for intent only — do not restart it):",
    originalPrompt,
  ].join("\n");
}
