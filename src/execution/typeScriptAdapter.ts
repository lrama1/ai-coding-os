import * as fs from "fs";
import * as path from "path";
import { LanguageAdapter, RunTestOptions, TestExecutionResult, StackTrace, TestCase } from "./types";

/**
 * TypeScriptAdapter — runs tests for TypeScript/JavaScript projects.
 *
 * Supports both vitest and jest, preferring vitest for Vite-based projects.
 * Uses JSON reporters for structured output:
 *   - vitest: `--reporter=json` (built-in)
 *   - jest: `--json --outputFile` (built-in)
 *
 * Falls back to parsing stdout if JSON output isn't available.
 */
export class TypeScriptAdapter implements LanguageAdapter {
  readonly language = "typescript";

  async detectEnvironment(cwd: string): Promise<number> {
    // Check for package.json with vitest/jest
    const pkgPath = path.join(cwd, "package.json");
    if (!fs.existsSync(pkgPath)) return 0;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      const hasVitest = !!deps.vitest;
      const hasJest = !!deps.jest || !!deps["@jest/core"];
      const hasTestScript = pkg.scripts?.test && pkg.scripts.test !== "echo \"Error: no test specified\" && exit 1";
      if (hasVitest) return 1.0;
      if (hasJest) return 0.9;
      if (hasTestScript) return 0.5;
      return 0.1;
    } catch {
      return 0;
    }
  }

  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const runner = this.detectRunner(opts.cwd);
    const args: string[] = [];

    if (runner === "vitest") {
      args.push("vitest", "run");
      if (opts.jsonOutput !== false) args.push("--reporter=json");
      if (opts.testFile) args.push(opts.testFile);
      if (opts.testFilter) args.push("-t", opts.testFilter);
      return { command: "npx", args };
    }

    if (runner === "jest") {
      args.push("jest");
      if (opts.jsonOutput !== false) args.push("--json", "--outputFile", path.join(opts.cwd, ".jest-results.json"));
      if (opts.testFile) args.push(opts.testFile);
      if (opts.testFilter) args.push("-t", opts.testFilter);
      return { command: "npx", args };
    }

    // Fallback: npm test
    return { command: "npm", args: ["test"] };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    // Try to parse vitest JSON output
    const vitestResult = this.tryParseVitestJson(stdout);
    if (vitestResult) return vitestResult;

    // Try to parse jest json output file
    const jestResult = this.tryParseJestJson(stdout);
    if (jestResult) return jestResult;

    // Fallback: parse stdout text
    return this.parseTextOutput(stdout, stderr, exitCode, durationMs);
  }

  /** Detect whether the project uses vitest or jest. */
  private detectRunner(cwd: string): "vitest" | "jest" | "npm" {
    const pkgPath = path.join(cwd, "package.json");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.vitest) return "vitest";
      if (deps.jest || deps["@jest/core"]) return "jest";
    } catch {
      // ignore
    }
    return "npm";
  }

  /** Parse vitest JSON reporter output. */
  private tryParseVitestJson(stdout: string): TestExecutionResult | undefined {
    try {
      // vitest JSON is on stdout, starts with {
      const jsonStart = stdout.indexOf("{");
      if (jsonStart < 0) return undefined;
      const jsonText = stdout.slice(jsonStart);
      const data = JSON.parse(jsonText);

      const testCases: TestCase[] = [];
      let passed = 0, failed = 0, skipped = 0;
      const stackTraces: StackTrace[] = [];

      for (const file of data.testResults ?? []) {
        for (const assertion of file.assertionResults ?? []) {
          const status = assertion.status === "passed" ? "passed" :
            assertion.status === "failed" ? "failed" : "skipped";
          testCases.push({
            name: assertion.fullName ?? assertion.title,
            suite: file.name,
            file: file.name,
            status,
            durationMs: assertion.duration ?? undefined,
            errorMessage: assertion.failureMessages?.[0],
          });
          if (status === "passed") passed++;
          else if (status === "failed") {
            failed++;
            if (assertion.failureMessages?.length) {
              stackTraces.push(this.parseStackTrace(assertion.failureMessages[0]));
            }
          }
          else skipped++;
        }
      }

      const status = failed > 0 ? "failed" : passed > 0 ? "passed" : "skipped";
      return {
        status,
        passedTests: passed,
        failedTests: failed,
        skippedTests: skipped,
        stdout,
        stderr: "",
        exitCode: failed > 0 ? 1 : 0,
        testCases,
        stackTraces,
        errorType: stackTraces[0]?.errorType,
        summary: `${passed} passed, ${failed} failed, ${skipped} skipped`,
        durationMs: data.startTime ? Date.now() - data.startTime : 0,
      };
    } catch {
      return undefined;
    }
  }

  /** Parse jest JSON output. */
  private tryParseJestJson(stdout: string): TestExecutionResult | undefined {
    try {
      // jest writes JSON to the outputFile, but also prints a summary to stdout
      // Try to find JSON in stdout (jest --json prints to stdout)
      const jsonStart = stdout.indexOf("{");
      if (jsonStart < 0) return undefined;
      const jsonText = stdout.slice(jsonStart);
      const data = JSON.parse(jsonText);

      const testCases: TestCase[] = [];
      let passed = 0, failed = 0, skipped = 0;
      const stackTraces: StackTrace[] = [];

      for (const file of data.testResults ?? []) {
        for (const assertion of file.assertionResults ?? []) {
          const status = assertion.status === "passed" ? "passed" :
            assertion.status === "failed" ? "failed" : "skipped";
          testCases.push({
            name: assertion.fullName ?? assertion.title,
            suite: file.name,
            file: file.name,
            status,
            durationMs: assertion.duration ?? undefined,
            errorMessage: assertion.failureMessages?.[0],
          });
          if (status === "passed") passed++;
          else if (status === "failed") {
            failed++;
            if (assertion.failureMessages?.length) {
              stackTraces.push(this.parseStackTrace(assertion.failureMessages[0]));
            }
          }
          else skipped++;
        }
      }

      const status = failed > 0 ? "failed" : passed > 0 ? "passed" : "skipped";
      return {
        status,
        passedTests: passed,
        failedTests: failed,
        skippedTests: skipped,
        stdout,
        stderr: "",
        exitCode: data.numFailedTests > 0 ? 1 : 0,
        testCases,
        stackTraces,
        errorType: stackTraces[0]?.errorType,
        summary: `${passed} passed, ${failed} failed, ${skipped} skipped`,
        durationMs: 0,
      };
    } catch {
      return undefined;
    }
  }

  /** Fallback: parse text output from any test runner. */
  private parseTextOutput(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    const passed = (stdout.match(/✓|passed|PASS/g) || []).length;
    const failed = (stdout.match(/✗|failed|FAIL/g) || []).length;
    const stackTraces: StackTrace[] = [];

    // Extract stack traces from stderr/stdout
    const traceRegex = /(?:Error|AssertionError|TypeError|ReferenceError|SyntaxError):\s*(.+?)(?=\n\s+at\s)/gs;
    const frameRegex = /at\s+(?:(\S+)\s+)?\(?(.+?):(\d+)(?::\d+)?\)?/g;

    const errorMatches = stdout.match(traceRegex) || stderr.match(traceRegex) || [];
    for (const errMatch of errorMatches.slice(0, 5)) {
      const raw = errMatch;
      const errorType = (raw.match(/^(\w+Error):/) || [, "Error"])[1];
      const message = raw.replace(/^\w+Error:\s*/, "").trim();
      const frames: StackTrace["frames"] = [];
      let frameMatch;
      const frameStr = raw;
      while ((frameMatch = frameRegex.exec(frameStr)) !== null) {
        frames.push({
          function: frameMatch[1],
          file: frameMatch[2],
          line: parseInt(frameMatch[3], 10),
        });
      }
      stackTraces.push({ message, errorType, frames, raw });
    }

    const status = exitCode === 0 ? "passed" : failed > 0 ? "failed" : "error";
    return {
      status,
      passedTests: passed,
      failedTests: failed,
      skippedTests: 0,
      stdout,
      stderr,
      exitCode,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: `${passed} passed, ${failed} failed`,
      durationMs,
    };
  }

  /** Parse a stack trace string into a normalized StackTrace. */
  private parseStackTrace(raw: string): StackTrace {
    const errorType = (raw.match(/^(\w+Error|Error):/) || [, "Error"])[1];
    const message = raw.replace(/^\w+Error:\s*/, "").split("\n")[0].trim();
    const frames: StackTrace["frames"] = [];
    const frameRegex = /at\s+(?:(\S+)\s+)?\(?(.+?):(\d+)(?::\d+)?\)?/g;
    let match;
    while ((match = frameRegex.exec(raw)) !== null) {
      frames.push({
        function: match[1],
        file: match[2],
        line: parseInt(match[3], 10),
      });
    }
    return { message, errorType, frames, raw };
  }
}
