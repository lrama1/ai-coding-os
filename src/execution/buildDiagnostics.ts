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
import { DiagnosticRule } from "./types";
import { StackRegistry, stacks } from "./stackRegistry";

/** Terminal colour codes survive in captured output and break every regex. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** npm and pnpm prefix every captured line; strip so the regexes still match. */
const RUNNER_PREFIX = /^(?:npm|pnpm|yarn)\s+(?:error|ERR!|warn)\s+/;

const MAX_CONTINUATION_LINES = 4;
const MAX_MESSAGE_CHARS = 600;

/**
 * Pull compiler diagnostics out of raw build output.
 *
 * The rules come from the stack registry, so a new language is supported
 * here the moment its adapter declares `diagnosticRules()` — this parser has
 * no per-language knowledge left.
 *
 * ONE pass handles the whole stream because a monorepo build interleaves
 * languages: a tsc failure in `client/` and a mypy failure in `server/`
 * arrive in the same stdout. Unrecognised lines are ignored rather than
 * guessed at — a wrong file path sends the repair pass editing something
 * unrelated.
 */
export function parseBuildDiagnostics(
  output: string,
  opts: { maxItems?: number; registry?: StackRegistry } = {}
): CodeDiagnostic[] {
  const maxItems = Math.max(1, opts.maxItems ?? 200);
  // Fetched per call: rules may hold multi-line state in closures (cargo's
  // pending header, Python's pending traceback location), so sharing them
  // across parses would leak state between builds.
  const rules = (opts.registry ?? stacks).diagnosticRules();
  const diagnostics: CodeDiagnostic[] = [];
  const seen = new Set<string>();
  let continuations = 0;
  /** The rule that produced the newest diagnostic, for continuation joining. */
  let lastRule: DiagnosticRule | undefined;

  const push = (d: CodeDiagnostic): void => {
    const key = `${d.filePath}:${d.line}:${d.column}:${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(d);
  };

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    if (diagnostics.length >= maxItems) break;
    const line = rawLine.replace(RUNNER_PREFIX, "");

    let claimed = false;
    for (const rule of rules) {
      let fields;
      try {
        fields = rule.match(line, rawLine);
      } catch {
        // A bad regex in one adapter must not stop the others.
        continue;
      }
      if (!fields) continue;
      push({ ...fields, source: rule.source });
      // Other stateful rules must not join this line to their own pending
      // half — unrelated output between the two means they are not related.
      for (const other of rules) if (other !== rule) other.reset?.();
      lastRule = rule;
      continuations = 0;
      claimed = true;
      break;
    }
    if (claimed) continue;

    // A stack whose compiler wraps a message onto indented follow-on lines
    // (tsc) opts in; compilers that indent code frames instead do not.
    const last = diagnostics[diagnostics.length - 1];
    if (
      last &&
      lastRule?.joinsIndentedContinuations &&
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
    // .NET: packages referenced but never restored. NU1101 (package not
    // found on any source) is deliberately NOT here — that is a wrong
    // package name, which is a code fault a repair pass can fix.
    [/\bNU1503\b|project assets file[^\n]*was not found|run a NuGet package restore/i, () => "NuGet packages were never restored — run `dotnet restore` before building"],
    // JVM: no JDK, or the build tool itself is absent. "Could not resolve
    // <coordinate>" is deliberately NOT here — a wrong coordinate is a code
    // fault the repair pass should fix, not something an install cures.
    [/JAVA_HOME is not (?:set|defined)|no compiler is provided in this environment/i, () => "no JDK is available to the build — JAVA_HOME is unset or points at a JRE"],
    [/could not (?:find|determine) (?:the )?gradle wrapper|gradle-wrapper\.jar[^\n]*(?:not found|missing)/i, () => "the Gradle wrapper jar is missing — the project cannot bootstrap its build tool"],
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
