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

/**
 * LanguageAdapter — base interface for language-specific test runners.
 *
 * Implementations:
 *   - TypeScriptAdapter (vitest/jest)
 *   - PythonAdapter (pytest)
 *
 * Non-targeted languages gracefully fall back to no-op (static editing only).
 */
export interface LanguageAdapter {
  /** The language this adapter handles (e.g. "typescript", "python"). */
  readonly language: string;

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
}
