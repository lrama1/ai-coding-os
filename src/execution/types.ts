/**
 * Execution Runner — shared types for the test execution engine.
 *
 * The execution runner is the core differentiator of AI Coding OS:
 * it closes the gap between code generation and execution by running
 * generated code against micro-tests, capturing structured results,
 * and feeding failures back to the LLM for self-correction.
 */

/** Result of a single test execution. */
export interface TestExecutionResult {
  /** Overall status: passed if all tests passed, failed otherwise. */
  status: "passed" | "failed" | "error" | "skipped";
  /** Number of tests that passed. */
  passedTests: number;
  /** Number of tests that failed. */
  failedTests: number;
  /** Number of tests that were skipped. */
  skippedTests: number;
  /** Raw stdout from the test runner. */
  stdout: string;
  /** Raw stderr from the test runner. */
  stderr: string;
  /** Exit code of the test process. */
  exitCode: number;
  /** Parsed test cases (if the runner supports structured output). */
  testCases?: TestCase[];
  /** Stack traces from failures (normalized for LLM injection). */
  stackTraces: StackTrace[];
  /** Error type classification (e.g. "AssertionError", "ImportError", "TypeError"). */
  errorType?: string;
  /** Human-readable summary. */
  summary: string;
  /** Duration in milliseconds. */
  durationMs: number;
}

/** A non-test build, install, syntax, or startup-safe runtime check. */
export interface RuntimeCheckResult {
  status: "passed" | "failed" | "skipped";
  summary: string;
  checks: Array<{ cwd: string; command: string; status: "passed" | "failed"; output: string }>;
  stdout: string;
  stderr: string;
}

/** A single test case result. */
export interface TestCase {
  name: string;
  suite?: string;
  file?: string;
  line?: number;
  status: "passed" | "failed" | "skipped" | "error";
  durationMs?: number;
  errorMessage?: string;
  stackTrace?: string;
}

/** Normalized stack trace for LLM context injection. */
export interface StackTrace {
  /** The error message. */
  message: string;
  /** The error type (e.g. "AssertionError", "TypeError"). */
  errorType: string;
  /** Stack frames (file:line). */
  frames: Array<{ file: string; line: number; function?: string }>;
  /** The raw stack trace text. */
  raw: string;
}

/** Options for running tests. */
export interface RunTestOptions {
  /** Working directory for the test command. */
  cwd: string;
  /** Specific test file to run (optional — if omitted, runs all tests). */
  testFile?: string;
  /** Specific test function/suite to run (optional). */
  testFilter?: string;
  /** Whether to use JSON output format for structured parsing. */
  jsonOutput?: boolean;
  /** Timeout in milliseconds. */
  timeoutMs?: number;
}

/** A command to run, relative to a project root. */
export interface StackCommand {
  command: string;
  args: string[];
}

/** Filesystem access shim so adapter logic stays unit-testable. */
export interface StackFs {
  exists(p: string): boolean;
  readFile(p: string): string | undefined;
}

/** Context for assembling a stack's build/verify commands. */
export interface RuntimeCommandContext {
  /** The project root the commands will run in. */
  cwd: string;
  /** Whether the user allows dependency installation. */
  installDependencies: boolean;
  fs: StackFs;
}

/**
 * A regex-based rule for pulling diagnostics out of raw compiler output.
 *
 * Build output is parsed by ONE pass over the combined stream, because a
 * monorepo build interleaves several languages (a tsc failure in `client/`
 * and a mypy failure in `server/` arrive in the same stdout). So rules are
 * collected from every adapter and applied together rather than each
 * adapter parsing its own output in isolation.
 */
export interface DiagnosticRule {
  /** Identifies the producing tool in CodeDiagnostic.source, e.g. "javac". */
  source: string;
  /**
   * Match a line and map it to a diagnostic. Return undefined to decline
   * (the next rule then gets a chance at the same line).
   *
   * A rule may hold multi-line state in a closure — cargo prints the message
   * before the location, Python tracebacks print the location before the
   * exception. `diagnosticRules()` is called once per parse so that state
   * never leaks between runs.
   */
  match(line: string, rawLine: string): ParsedDiagnosticFields | undefined;
  /**
   * Called when a DIFFERENT rule claimed the line, so a stateful rule can
   * drop half-built state. Without this, unrelated output between a Python
   * traceback's location and an exception line would still be joined —
   * attaching a real error to the wrong file.
   */
  reset?(): void;
  /**
   * Lower runs first. Rules that anchor on a file extension should sort
   * before generic ones so a broad pattern cannot steal a specific line.
   */
  priority?: number;
  /**
   * Append this rule's indented follow-on lines to the previous message.
   *
   * TypeScript wraps the explanatory half of a message onto indented lines,
   * and dropping them loses the part that says what the expected type was.
   * Most other compilers indent a CODE FRAME instead, which would be
   * swallowed as message text — so this is opt-in per rule.
   */
  joinsIndentedContinuations?: boolean;
}

/** What a DiagnosticRule extracts, before the source is attached. */
export interface ParsedDiagnosticFields {
  filePath: string;
  line: number;
  column: number;
  severity: "error" | "warning";
  message: string;
  code?: string;
}

/**
 * LanguageAdapter — everything the system needs to know about one stack.
 *
 * Adding a stack means writing ONE of these and registering it in
 * `stackRegistry.ts`. Before this interface carried the build/marker/
 * dependency/extension knowledge, a new stack meant editing six files in
 * four directories — which is how verification twice ended up silently
 * TypeScript-only for features that were supposed to be language-agnostic.
 *
 * Only `language`, `detectEnvironment`, `buildTestCommand` and
 * `parseExecutionResult` are required; the rest degrade gracefully so a
 * partially-implemented adapter is still useful (static editing + whatever
 * it does declare).
 */
export interface LanguageAdapter {
  /** The language this adapter handles (e.g. "typescript", "python"). */
  readonly language: string;

  /**
   * Support tier, surfaced to the user so expectations are honest.
   *  - "verified": pre-approval shadow typecheck AND AST/call-graph indexing
   *  - "executed": real build/test/smoke verification and healing, but no
   *    pre-approval typecheck and no call graph (grep + semantic search only)
   * Defaults to "executed" when omitted.
   */
  readonly tier?: "verified" | "executed";

  /**
   * Files whose presence marks a project root for this stack
   * (e.g. ["package.json"], ["pom.xml", "build.gradle"]).
   */
  readonly projectMarkers?: readonly string[];

  /** Source/config extensions worth indexing, lowercase with the dot. */
  readonly indexableExtensions?: readonly string[];

  /** Directory names never worth walking into (e.g. "target", "node_modules"). */
  readonly excludedDirNames?: readonly string[];

  /**
   * Detect whether this adapter can handle the project at `cwd`.
   * Returns a confidence score (0-1) or 0 if not applicable.
   */
  detectEnvironment(cwd: string): Promise<number>;

  /**
   * Assemble the CLI command to run tests.
   * Configured to output structured logs (e.g. `pytest --json-report`).
   */
  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] };

  /**
   * Parse raw test runner output into a unified TestExecutionResult.
   * Normalizes stdout/stderr into status, test cases, and stack traces.
   */
  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult;

  /**
   * Deterministic build/compile/typecheck commands for verification.
   * MUST NOT include anything long-lived (dev servers, watchers) — the
   * verifier waits on these to exit.
   */
  buildRuntimeCommands?(ctx: RuntimeCommandContext): StackCommand[];

  /**
   * The command that installs/restores dependencies, used by build-repair
   * when a failure turns out to be environmental (nothing was installed)
   * rather than a code fault. Without this the recovery path would run the
   * JavaScript install in whatever project it found.
   */
  installCommand?(cwd: string, fs: StackFs): StackCommand | undefined;

  /**
   * True when this project has a test suite worth running. Return false to
   * report "skipped" instead of failing: a generated workspace root often
   * carries only metadata, and a missing runner is not a test failure.
   * Defaults to true when omitted.
   */
  hasRunnableTests?(cwd: string, fs: StackFs): boolean;

  /** Rules for parsing this stack's compiler/type-checker output. */
  diagnosticRules?(): DiagnosticRule[];

  /**
   * Patterns matching "this package is not installed", each capturing the
   * module specifier in group 1. Reported separately from real code faults:
   * a freshly scaffolded project reports every import as missing until
   * dependencies install, and feeding those to an agent sends it rewriting
   * correct imports.
   */
  missingDependencyPatterns?(): RegExp[];

  /**
   * Reduce a captured module specifier to the installable package name
   * (e.g. Python "pkg.mod" → "pkg"). Return undefined to fall back to the
   * shared default, or when the specifier is not a package at all.
   */
  normalizeDependencyName?(specifier: string): string | undefined;
}
