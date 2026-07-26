/**
 * Compiler and type-checker output parsing.
 *
 * The verifier runs a build and, when it fails, throws the raw stdout/stderr.
 * A build failure is the most repairable failure there is — the compiler
 * names the file, the line, and the problem — but only once that output is
 * turned back into structured diagnostics.
 *
 * Every supported stack is handled here. The repair loop above this is
 * language-agnostic: it works from CodeDiagnostic, so a stack is supported
 * exactly as far as its output is parsed here.
 *
 * No `vscode` import — kept unit-testable.
 */

import { CodeDiagnostic } from "./diagnosticsReport";

/** Terminal colour codes survive in captured output and break every regex. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** tsc: "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3'." */
const TSC_PAREN = /^(.+?)\((\d+),(\d+)\)\s*:\s*(error|warning)\s+([A-Z]+\d+)\s*:\s*(.*)$/;
/** tsc pretty: "src/db.ts:3:21 - error TS2307: Cannot find module 'sqlite3'." */
const TSC_COLON = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+([A-Z]+\d+)\s*:\s*(.*)$/;

/** go build/vet: "./main.go:6:2: undefined: fmt.Printz" */
const GO_LINE = /^(.+?\.go):(\d+):(\d+):\s*(.*)$/;

/** mypy / pyright: "app/main.py:12:5: error: Incompatible types" */
const PY_CHECKER = /^(.+?\.pyi?):(\d+):(?:(\d+):)?\s*(error|warning|note)\s*:\s*(.*)$/;
/** Traceback and compileall: 'File "./app/main.py", line 12' */
const PY_FILE = /^\s*File "(.+?)", line (\d+)/;
/** The exception line that follows it: "SyntaxError: invalid syntax" */
const PY_EXCEPTION = /^([A-Za-z_][A-Za-z0-9_]*(?:Error|Exception|Warning))\s*:\s*(.*)$/;

/** cargo: "error[E0308]: mismatched types" then "  --> src/main.rs:4:18" */
const RUST_HEADER = /^(error|warning)(?:\[([A-Z]\d+)\])?\s*:\s+(.*)$/;
const RUST_LOCATION = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/;

/** npm and pnpm prefix every captured line; strip so the regexes still match. */
const RUNNER_PREFIX = /^(?:npm|pnpm|yarn)\s+(?:error|ERR!|warn)\s+/;

const MAX_CONTINUATION_LINES = 4;
const MAX_MESSAGE_CHARS = 600;
/** How far after a cargo header its "-->" line may appear. */
const RUST_LOCATION_WINDOW = 3;

type Severity = "error" | "warning";

function toSeverity(raw: string): Severity {
  return raw.toLowerCase() === "warning" ? "warning" : "error";
}

/**
 * Pull compiler diagnostics out of raw build output.
 *
 * Recognises TypeScript, Go, Rust and Python. Unrecognised lines are ignored
 * rather than guessed at: a wrong file path sends the repair pass editing
 * something unrelated.
 */
export function parseBuildDiagnostics(
  output: string,
  opts: { maxItems?: number } = {}
): CodeDiagnostic[] {
  const maxItems = Math.max(1, opts.maxItems ?? 200);
  const diagnostics: CodeDiagnostic[] = [];
  const seen = new Set<string>();

  let continuations = 0;
  // cargo prints the message first and the location on a later line.
  let pendingRust: { severity: Severity; code?: string; message: string; age: number } | undefined;
  // Python prints the location first and the exception last.
  let pendingPython: { filePath: string; line: number } | undefined;

  const push = (d: CodeDiagnostic): void => {
    const key = `${d.filePath}:${d.line}:${d.column}:${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(d);
  };

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    if (diagnostics.length >= maxItems) break;
    const line = rawLine.replace(RUNNER_PREFIX, "");

    // ── Rust: a location line completes the pending header ──
    if (pendingRust) {
      const loc = line.match(RUST_LOCATION);
      if (loc) {
        push({
          filePath: loc[1].trim(),
          line: Number(loc[2]),
          column: Number(loc[3]),
          severity: pendingRust.severity,
          message: pendingRust.message,
          source: "cargo",
          code: pendingRust.code,
        });
        pendingRust = undefined;
        continuations = 0;
        continue;
      }
      // "error: could not compile `x` due to 2 previous errors" never gets a
      // location. Drop it rather than attach it to the next one that does.
      if (++pendingRust.age > RUST_LOCATION_WINDOW) pendingRust = undefined;
    }

    const tsc = line.match(TSC_PAREN) ?? line.match(TSC_COLON);
    if (tsc) {
      const [, filePath, lineNo, colNo, severity, code, message] = tsc;
      const filtered = filePath.trim();
      if (filtered !== "" && !filtered.includes(" error ")) {
        push({
          filePath: filtered,
          line: Number(lineNo),
          column: Number(colNo),
          severity: toSeverity(severity),
          message: message.trim(),
          source: "tsc",
          code,
        });
        continuations = 0;
        pendingPython = undefined;
        continue;
      }
    }

    const py = line.match(PY_CHECKER);
    if (py) {
      const [, filePath, lineNo, colNo, severity, message] = py;
      // "note:" lines annotate the previous error; they are not failures.
      if (severity !== "note") {
        push({
          filePath: filePath.trim(),
          line: Number(lineNo),
          column: colNo ? Number(colNo) : 1,
          severity: toSeverity(severity),
          message: message.trim(),
          source: "python",
        });
      }
      continuations = 0;
      pendingPython = undefined;
      continue;
    }

    const go = line.match(GO_LINE);
    if (go) {
      push({
        filePath: go[1].trim(),
        line: Number(go[2]),
        column: Number(go[3]),
        severity: "error",
        message: go[4].trim(),
        source: "go",
      });
      continuations = 0;
      pendingPython = undefined;
      continue;
    }

    const pyFile = line.match(PY_FILE);
    if (pyFile) {
      pendingPython = { filePath: pyFile[1].trim(), line: Number(pyFile[2]) };
      continuations = 0;
      continue;
    }

    const pyError = line.match(PY_EXCEPTION);
    if (pyError && pendingPython) {
      push({
        filePath: pendingPython.filePath,
        line: pendingPython.line,
        column: 1,
        severity: "error",
        message: `${pyError[1]}: ${pyError[2]}`.trim(),
        source: "python",
      });
      pendingPython = undefined;
      continuations = 0;
      continue;
    }

    const rust = line.match(RUST_HEADER);
    if (rust) {
      pendingRust = {
        severity: toSeverity(rust[1]),
        code: rust[2],
        message: rust[3].trim(),
        age: 0,
      };
      continuations = 0;
      continue;
    }

    // TypeScript wraps the explanatory half of a message onto indented
    // follow-on lines. Dropping them loses the part that says what the
    // expected type actually was. Other compilers indent their code frames
    // instead, which is noise, so this applies to tsc only.
    const last = diagnostics[diagnostics.length - 1];
    if (
      last?.source === "tsc" &&
      continuations < MAX_CONTINUATION_LINES &&
      /^\s+\S/.test(rawLine) &&
      line.trim() !== ""
    ) {
      const addition = line.trim();
      if (last.message.length + addition.length + 1 <= MAX_MESSAGE_CHARS) {
        last.message = `${last.message} ${addition}`;
        continuations++;
      }
      continue;
    }
    continuations = 0;
  }

  return diagnostics;
}

/**
 * A build failure that is about the ENVIRONMENT, not the code.
 *
 * "'vite' is not recognized", "command not found", or pnpm's "Local
 * package.json exists, but node_modules missing" produce zero compiler
 * diagnostics — so the repair loop used to conclude "no diagnostics could be
 * read" and stop, when the actual remedy is one dependency install. These
 * are detected separately so the loop can install instead of giving up.
 */
export function detectEnvironmentProblem(output: string): { kind: "missing-install"; detail: string } | undefined {
  const text = stripAnsi(output);
  const patterns: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
    [/'([^']+)' is not recognized as an internal or external command/, (m) => `'${m[1]}' is not on PATH — its package is probably not installed`],
    [/(?:^|\n)[^\n]*?:\s*([\w./-]+): command not found/, (m) => `'${m[1]}' is not on PATH — its package is probably not installed`],
    [/Local package\.json exists, but node_modules missing/i, () => "a workspace member has no node_modules — dependencies were not installed for it"],
    [/Cannot find module '[^']+'[\s\S]{0,80}Require stack/, () => "a runtime module is missing — dependencies are probably not installed"],
    [/ENOENT[^\n]*node_modules/, () => "node_modules is missing or incomplete"],
  ];
  for (const [re, describe] of patterns) {
    const m = text.match(re);
    if (m) return { kind: "missing-install", detail: describe(m) };
  }
  return undefined;
}

/**
 * The directory of the workspace member whose script actually failed.
 *
 * `npm run build --workspaces` prints compiler paths relative to the FAILING
 * PACKAGE, which may be two levels below the root (`packages/renderer`), and
 * then names that package precisely:
 *
 *   npm error location d:\proj\packages\questionnaire-renderer
 *
 * Resolving diagnostics against this directory beats probing subdirectories:
 * probing found `client/` but not `packages/renderer/`, so a build failure in
 * a nested workspace produced a repair prompt that could read no files at all.
 * The LAST location line wins — npm prints one per failed lifecycle hop and
 * the innermost is printed last.
 */
export function parseNpmWorkspaceLocation(output: string): string | undefined {
  let location: string | undefined;
  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const m = rawLine.match(/^\s*(?:npm|pnpm|yarn)\s+(?:error|ERR!)\s+location\s+(.+)$/i);
    if (m) location = m[1].trim();
  }
  return location;
}

/** Distinct files named by a set of diagnostics, in first-seen order. */
export function diagnosticFiles(diagnostics: CodeDiagnostic[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const d of diagnostics) {
    if (seen.has(d.filePath)) continue;
    seen.add(d.filePath);
    files.push(d.filePath);
  }
  return files;
}
