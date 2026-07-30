import * as fs from "fs";
import * as path from "path";
import {
  DiagnosticRule,
  LanguageAdapter,
  RunTestOptions,
  StackCommand,
  TestExecutionResult,
  StackTrace,
  TestCase,
} from "./types";

/** go build/vet: "./main.go:6:2: undefined: fmt.Printz" */
const GO_LINE = /^(.+?\.go):(\d+):(\d+):\s*(.*)$/;

/**
 * GoAdapter — runs tests for Go projects using `go test`.
 *
 * Uses `go test -json` for structured output (Go's built-in JSON test
 * output format, available since Go 1.19).
 *
 * Detection: looks for `go.mod` in the project root.
 */
export class GoAdapter implements LanguageAdapter {
  readonly language = "go";
  readonly tier = "executed" as const;
  readonly projectMarkers = ["go.mod"] as const;
  readonly indexableExtensions = [".go"] as const;
  readonly excludedDirNames = ["vendor"] as const;

  async detectEnvironment(cwd: string): Promise<number> {
    const goModPath = path.join(cwd, "go.mod");
    if (fs.existsSync(goModPath)) return 1.0;
    // Check for .go files in subdirectories (no go.mod — GOPATH mode)
    if (this.hasGoFiles(cwd)) return 0.3;
    return 0;
  }

  /**
   * `go build ./...` compiles every package without leaving binaries in the
   * source tree, and `go vet` catches what compiles but is still wrong.
   * Relying on `go test` to do this only works once tests exist, which is
   * never true for a freshly generated project.
   */
  buildRuntimeCommands(): StackCommand[] {
    return [
      { command: "go", args: ["build", "./..."] },
      { command: "go", args: ["vet", "./..."] },
    ];
  }

  diagnosticRules(): DiagnosticRule[] {
    return [
      {
        source: "go",
        priority: 30,
        match: (line) => {
          const m = line.match(GO_LINE);
          if (!m) return undefined;
          return {
            filePath: m[1].trim(),
            line: Number(m[2]),
            column: Number(m[3]),
            severity: "error",
            message: m[4].trim(),
          };
        },
      },
    ];
  }

  missingDependencyPatterns(): RegExp[] {
    return [
      /no required module provides package ([^\s;]+)/i,
      /cannot find package ['"]?([^'"\s]+)['"]?/i,
    ];
  }

  /** Go import paths are domain-qualified and name the module as written. */
  normalizeDependencyName(specifier: string): string | undefined {
    if (specifier.includes(".") && /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(specifier)) return specifier;
    return undefined;
  }

  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const args = ["test"];
    // Always use JSON output for structured parsing
    args.push("-json");
    // Verbose to get all test names
    args.push("-v");
    // Timeout
    if (opts.timeoutMs) {
      args.push("-timeout", `${Math.ceil(opts.timeoutMs / 1000)}s`);
    }
    // Specific test file — Go uses package patterns, not file paths directly.
    // If a testFile is specified, run its containing package.
    if (opts.testFile) {
      // Convert file path to package path: ./path/to/file_test.go → ./path/to/
      const dir = path.dirname(opts.testFile);
      args.push(dir === "." ? "./..." : dir);
    } else {
      // Run all tests recursively
      args.push("./...");
    }
    // Test filter — Go uses -run with a regex
    if (opts.testFilter) {
      args.push("-run", opts.testFilter);
    }
    return { command: "go", args };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    // Go's -json output is line-delimited JSON (JSON Lines / NDJSON)
    const testCases: TestCase[] = [];
    const stackTraces: StackTrace[] = [];
    let passed = 0, failed = 0, skipped = 0;
    const packageResults = new Map<string, { passed: number; failed: number; skipped: number }>();

    const lines = stdout.split("\n").filter((l) => l.trim().startsWith("{"));
    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        // Go test JSON events have an "Action" field: run, pause, cont, pass, fail, skip, output
        if (event.Action === "pass" || event.Action === "fail" || event.Action === "skip") {
          const testName = event.Test;
          const pkg = event.Package;
          if (!testName) {
            // Package-level result
            const cur = packageResults.get(pkg) ?? { passed: 0, failed: 0, skipped: 0 };
            if (event.Action === "pass") cur.passed++;
            else if (event.Action === "fail") cur.failed++;
            else if (event.Action === "skip") cur.skipped++;
            packageResults.set(pkg, cur);
            continue;
          }
          const status = event.Action === "pass" ? "passed" :
            event.Action === "fail" ? "failed" : "skipped";
          testCases.push({
            name: testName,
            suite: pkg,
            file: pkg,
            status,
          });
          if (status === "passed") passed++;
          else if (status === "failed") failed++;
          else skipped++;
        }
        // Capture output lines for failed tests (build errors, panics, etc.)
        if (event.Action === "output" && event.Output) {
          // Accumulate output for the current test — we'll attach it to failures below
          // Go interleaves output with test events; we collect stack traces separately
        }
      } catch {
        // skip non-JSON lines
      }
    }

    // Extract stack traces / panics from stderr and stdout
    const failRegex = /--- FAIL: (.+?) \(([\d.]+)s\)/g;

    // Look for FAIL lines with context
    const failMatches = stdout.matchAll(failRegex);
    for (const match of failMatches) {
      const testName = match[1];
      // Find surrounding output for this failure
      const idx = stdout.indexOf(`--- FAIL: ${testName}`);
      const blockEnd = stdout.indexOf("--- ", idx + 10);
      const block = stdout.slice(idx, blockEnd > idx ? blockEnd : stdout.length);
      const errorType = (block.match(/panic:|Error|FAIL/i)?.[0]) ?? "TestFailure";
      const message = block.split("\n").filter((l) => l.trim() && !l.startsWith("---") && !l.startsWith("=")).slice(0, 3).join(" ");
      const frames: StackTrace["frames"] = [];
      let frameMatch;
      const frameRegex = /(\w+\.go):(\d+)(?::\s+(.+))?/g;
      while ((frameMatch = frameRegex.exec(block)) !== null) {
        frames.push({
          file: frameMatch[1],
          line: parseInt(frameMatch[2], 10),
          function: frameMatch[3],
        });
      }
      stackTraces.push({ message, errorType, frames, raw: block.slice(0, 1000) });
    }

    // Also check for build failures (compilation errors)
    if (exitCode !== 0 && failed === 0 && stdout.includes("FAIL")) {
      const buildError = stdout.match(/(?:FAIL|Error|cannot)\s.+?(?=\n\n|\n$|$)/gs);
      if (buildError) {
        for (const be of buildError.slice(0, 3)) {
          const errorType = (be.match(/^(\w+):/) || [, "BuildError"])[1];
          const message = be.split("\n")[0].replace(/^\w+:\s*/, "").trim();
          stackTraces.push({ message, errorType, frames: [], raw: be.slice(0, 1000) });
        }
        failed = 1; // At least one build failure
      }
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
      summary: `${passed} passed, ${failed} failed, ${skipped} skipped`,
      durationMs,
    };
  }

  /** Check if the directory contains .go files. */
  private hasGoFiles(dir: string, depth = 0): boolean {
    if (depth > 2) return false;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "vendor") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (this.hasGoFiles(full, depth + 1)) return true;
        } else if (entry.isFile() && entry.name.endsWith(".go")) {
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }
}
