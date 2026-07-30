import * as fs from "fs";
import * as path from "path";
import {
  DiagnosticRule,
  LanguageAdapter,
  ParsedDiagnosticFields,
  RunTestOptions,
  StackCommand,
  TestExecutionResult,
  StackTrace,
  TestCase,
} from "./types";

/** cargo: "error[E0308]: mismatched types" then "  --> src/main.rs:4:18" */
const RUST_HEADER = /^(error|warning)(?:\[([A-Z]\d+)\])?\s*:\s+(.*)$/;
const RUST_LOCATION = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/;
/** How far after a cargo header its "-->" line may appear. */
const RUST_LOCATION_WINDOW = 3;

/**
 * RustAdapter — runs tests for Rust projects using `cargo test`.
 *
 * Cargo's test output is text-based (no built-in JSON output), so this
 * adapter parses the standard `cargo test` verbose output format:
 *
 *   running 3 tests
 *   test tests::it_works ... ok
 *   test tests::it_fails ... FAILED
 *   test tests::it_skipped ... ignored
 *
 * Failures include a "failures:" section with panic messages and locations.
 *
 * Detection: looks for `Cargo.toml` in the project root.
 */
export class RustAdapter implements LanguageAdapter {
  readonly language = "rust";
  readonly tier = "executed" as const;
  readonly projectMarkers = ["Cargo.toml"] as const;
  readonly indexableExtensions = [".rs"] as const;
  readonly excludedDirNames = ["target"] as const;

  async detectEnvironment(cwd: string): Promise<number> {
    const cargoPath = path.join(cwd, "Cargo.toml");
    if (fs.existsSync(cargoPath)) return 1.0;
    // Check for .rs files in src/
    const srcDir = path.join(cwd, "src");
    if (fs.existsSync(srcDir) && this.hasRustFiles(srcDir)) return 0.3;
    return 0;
  }

  /**
   * `cargo check` type-checks the whole crate and is markedly faster than a
   * full build because it skips code generation.
   */
  buildRuntimeCommands(): StackCommand[] {
    return [{ command: "cargo", args: ["check", "--all-targets"] }];
  }

  /**
   * Cargo prints the message FIRST and the location on a later line, so the
   * header is stashed and completed by the "-->" that follows it.
   */
  diagnosticRules(): DiagnosticRule[] {
    let pending: { severity: "error" | "warning"; code?: string; message: string; age: number } | undefined;
    return [
      {
        source: "cargo",
        // Must run AFTER the specific per-file matchers: "error: ..." is a
        // very broad shape and would otherwise swallow other stacks' lines.
        priority: 60,
        match: (line): ParsedDiagnosticFields | undefined => {
          if (pending) {
            const loc = line.match(RUST_LOCATION);
            if (loc) {
              const header = pending;
              pending = undefined;
              return {
                filePath: loc[1].trim(),
                line: Number(loc[2]),
                column: Number(loc[3]),
                severity: header.severity,
                message: header.message,
                code: header.code,
              };
            }
            // "error: could not compile `x` due to 2 previous errors" never
            // gets a location. Drop it rather than attach it to the next one.
            if (++pending.age > RUST_LOCATION_WINDOW) pending = undefined;
          }
          const header = line.match(RUST_HEADER);
          if (header) {
            pending = {
              severity: header[1].toLowerCase() === "warning" ? "warning" : "error",
              code: header[2],
              message: header[3].trim(),
              age: 0,
            };
          }
          return undefined;
        },
      },
    ];
  }

  missingDependencyPatterns(): RegExp[] {
    return [
      /use of undeclared crate or module `([^`]+)`/i,
      /can't find crate for `([^`]+)`/i,
    ];
  }

  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const args = ["test"];
    // Verbose output to get all test names
    args.push("--verbose");
    // Don't capture stdout from the test binary (we want cargo's output)
    args.push("--no-fail-fast");
    // Specific test binary or filter
    if (opts.testFile) {
      // Cargo doesn't support file-level test runs directly;
      // use the test filter which matches test function names
      args.push(opts.testFile);
    }
    if (opts.testFilter) {
      // -- followed by args passed to the test binary
      args.push("--", opts.testFilter);
    }
    return { command: "cargo", args };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    const testCases: TestCase[] = [];
    const stackTraces: StackTrace[] = [];
    let passed = 0, failed = 0, skipped = 0;

    // Parse test result lines:
    //   test module::test_name ... ok
    //   test module::test_name ... FAILED
    //   test module::test_name ... ignored
    const testLineRegex = /^test\s+(.+?)\s+\.\.\.\s+(ok|FAILED|ignored)\s*$/gm;
    let match;
    while ((match = testLineRegex.exec(stdout)) !== null) {
      const name = match[1];
      const rawStatus = match[2];
      const status = rawStatus === "ok" ? "passed" :
        rawStatus === "FAILED" ? "failed" : "skipped";
      // Extract module from the test name (e.g. "tests::it_works" → suite="tests")
      const parts = name.split("::");
      const testName = parts.pop() ?? name;
      const suite = parts.join("::") || undefined;
      testCases.push({ name: testName, suite, status });
      if (status === "passed") passed++;
      else if (status === "failed") failed++;
      else skipped++;
    }

    // Parse the "failures:" section for panic messages and locations
    // Format:
    //   failures:
    //
    //   ---- module::test_name stdout ----
    //   thread 'module::test_name' panicked at 'message', src/file.rs:line:col
    //   note: run with `RUST_BACKTRACE=1` ...
    const failureSectionMatch = stdout.match(/failures:\n\n([\s\S]*?)(?=\n\ntest result:|$)/);
    if (failureSectionMatch) {
      const failureSection = failureSectionMatch[1];
      // Split into individual failure blocks
      const blocks = failureSection.split(/(?=---- .+ stdout ----)/);
      for (const block of blocks) {
        const nameMatch = block.match(/----\s+(.+?)\s+stdout\s+----/);
        const panicMatch = block.match(/thread '.*?' panicked at '(.+?)',\s+(.+?):(\d+)(?::\d+)?/);
        if (panicMatch) {
          const message = panicMatch[1];
          const file = panicMatch[2];
          const line = parseInt(panicMatch[3], 10);
          const testName = nameMatch?.[1] ?? "unknown";
          stackTraces.push({
            message,
            errorType: "panic",
            frames: [{ file, line }],
            raw: block.slice(0, 1000),
          });
          // Attach error message to the test case
          const tc = testCases.find((t) => testName.endsWith(t.name));
          if (tc) tc.errorMessage = message;
        }
      }
    }

    // Parse compilation errors (if the build failed before tests ran)
    if (exitCode !== 0 && failed === 0) {
      const errorRegex = /^error(?:\[(\w+)\])?:\s+(.+)$/gm;
      let errorMatch;
      while ((errorMatch = errorRegex.exec(stderr + stdout)) !== null) {
        const errorCode = errorMatch[1] ?? "E";
        const message = errorMatch[2];
        // Find file:line reference
        const locMatch = (stderr + stdout).slice(errorMatch.index).match(/-->\s+(.+?):(\d+)/);
        const frames = locMatch ? [{ file: locMatch[1], line: parseInt(locMatch[2], 10) }] : [];
        stackTraces.push({
          message,
          errorType: `CompileError[${errorCode}]`,
          frames,
          raw: `${errorMatch[0]}\n${locMatch ? `--> ${locMatch[1]}:${locMatch[2]}` : ""}`.slice(0, 1000),
        });
        failed++;
      }
    }

    // Parse the summary line: "test result: ok. 3 passed; 0 failed; 0 ignored;"
    const summaryMatch = stdout.match(/test result: (\w+)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored/);
    if (summaryMatch) {
      passed = parseInt(summaryMatch[2], 10);
      failed = parseInt(summaryMatch[3], 10);
      skipped = parseInt(summaryMatch[4], 10);
    }

    const status = exitCode === 0 ? "passed" : failed > 0 ? "failed" : "error";
    return {
      status,
      passedTests: passed,
      failedTests: failed,
      skippedTests: skipped,
      stdout,
      stderr,
      exitCode,
      testCases,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: `${passed} passed, ${failed} failed, ${skipped} ignored`,
      durationMs,
    };
  }

  /** Check if the directory contains .rs files. */
  private hasRustFiles(dir: string, depth = 0): boolean {
    if (depth > 2) return false;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (this.hasRustFiles(full, depth + 1)) return true;
        } else if (entry.isFile() && entry.name.endsWith(".rs")) {
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }
}
