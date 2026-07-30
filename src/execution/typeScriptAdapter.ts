import * as fs from "fs";
import * as path from "path";
import {
  DiagnosticRule,
  LanguageAdapter,
  RunTestOptions,
  RuntimeCommandContext,
  StackCommand,
  StackFs,
  TestExecutionResult,
  StackTrace,
  TestCase,
} from "./types";
import { detectPackageManager } from "./packageManager";

/**
 * tsc: "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3'."
 *
 * The code group is NOT a loose `[A-Z]+\d+`: MSBuild uses the identical
 * "file(line,col): error CODE: message" shape for C#, so a permissive code
 * pattern made this rule claim `CS1002` lines and report them as `tsc`
 * diagnostics in a .NET project. Either a TS-prefixed code (what tsc emits,
 * including vue-tsc) or a JS/TS source file is required.
 */
const TSC_PAREN = /^(.+?)\((\d+),(\d+)\)\s*:\s*(error|warning)\s+([A-Z]+\d+)\s*:\s*(.*)$/;
/** tsc pretty: "src/db.ts:3:21 - error TS2307: Cannot find module 'sqlite3'." */
const TSC_COLON = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+([A-Z]+\d+)\s*:\s*(.*)$/;
/** Extensions tsc reports on, for when the diagnostic code is not TS-prefixed. */
const TS_SOURCE_EXTENSION = /\.(?:[cm]?tsx?|[cm]?jsx?|vue|svelte)$/i;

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
  /**
   * The only "verified" stack: staged files get a real pre-approval
   * typecheck via ts-morph's in-memory FS (shadowTypecheck.ts) and full
   * AST/symbol/call-graph indexing.
   */
  readonly tier = "verified" as const;
  readonly projectMarkers = ["package.json"] as const;
  readonly indexableExtensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"] as const;
  readonly excludedDirNames = ["node_modules", "dist", "build", "out", ".next", "coverage"] as const;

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

  /**
   * Install (when the manifest changed), then the finite build/typecheck.
   *
   * Package-manager detection is NOT lockfile-only: a freshly generated
   * project has no lockfile, and installing a pnpm workspace with npm leaves
   * every member without node_modules (npm does not read
   * pnpm-workspace.yaml).
   */
  buildRuntimeCommands(ctx: RuntimeCommandContext): StackCommand[] {
    const { cwd, installDependencies, fs: sfs } = ctx;
    const pkg = readJson(sfs, path.join(cwd, "package.json"));
    if (!pkg) return [];
    const packageManager = detectPackageManager(cwd, sfs);
    const commands: StackCommand[] = [];
    if (installDependencies && this.needsInstall(cwd)) {
      commands.push({ command: packageManager, args: ["install"] });
    }
    if (pkg.scripts?.build && this.isFiniteBuildScript(pkg.scripts.build)) {
      commands.push({ command: packageManager, args: ["run", "build"] });
    } else if (pkg.scripts?.typecheck) {
      commands.push({ command: packageManager, args: ["run", "typecheck"] });
    } else {
      const entry = ["server.js", "index.js", "src/index.js"].find((file) => sfs.exists(path.join(cwd, file)));
      if (entry) commands.push({ command: "node", args: ["--check", entry] });
    }
    return commands;
  }

  installCommand(cwd: string, sfs: StackFs): StackCommand {
    return { command: detectPackageManager(cwd, sfs), args: ["install"] };
  }

  /**
   * A package.json alone is not enough to justify running `npm test`.
   * Generated workspace roots often carry only `workspaces` metadata and no
   * runner; that is "no tests", not a failure that should start healing.
   */
  hasRunnableTests(cwd: string, sfs: StackFs): boolean {
    const pkg = readJson(sfs, path.join(cwd, "package.json"));
    if (!pkg) return false;
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    const testScript = pkg.scripts?.test;
    return !!(
      dependencies.vitest ||
      dependencies.jest ||
      dependencies["@jest/core"] ||
      (typeof testScript === "string" && testScript.trim() && !/no test specified/i.test(testScript))
    );
  }

  diagnosticRules(): DiagnosticRule[] {
    return [
      {
        source: "tsc",
        // Before the generic single-line matchers: a tsc pretty-format line
        // also satisfies looser "file:line:col: message" shapes.
        priority: 10,
        joinsIndentedContinuations: true,
        match: (line) => {
          const m = line.match(TSC_PAREN) ?? line.match(TSC_COLON);
          if (!m) return undefined;
          const [, filePath, lineNo, colNo, severity, code, message] = m;
          const filtered = filePath.trim();
          // "npm error ... error TS..." prose is not a file path.
          if (filtered === "" || filtered.includes(" error ")) return undefined;
          // Decline another compiler's identically-shaped output (MSBuild
          // emits "Program.cs(12,34): error CS0246: …"). Claiming it would
          // label C# errors as tsc and hand them to the wrong repair advice.
          if (!code.startsWith("TS") && !TS_SOURCE_EXTENSION.test(filtered)) return undefined;
          return {
            filePath: filtered,
            line: Number(lineNo),
            column: Number(colNo),
            severity: severity.toLowerCase() === "warning" ? "warning" : "error",
            message: message.trim(),
            code,
          };
        },
      },
    ];
  }

  missingDependencyPatterns(): RegExp[] {
    return [/cannot find module ['"]([^'"]+)['"]/i];
  }

  /**
   * True when dependencies have to be installed before the build can succeed.
   *
   * Checking only for a missing node_modules means install runs once and
   * never again — wrong the moment an agent adds a dependency: package.json
   * gains "@mui/material", nothing installs it, and every following build
   * fails with "Cannot find module" no matter how often the code is
   * repaired. Comparing timestamps catches the edit.
   */
  private needsInstall(cwd: string): boolean {
    const manifest = path.join(cwd, "package.json");
    if (!fs.existsSync(manifest)) return false;
    // A workspace member's dependencies are usually hoisted to the repo
    // root, so accept an installed tree at this level or above it.
    let dir = cwd;
    for (let depth = 0; depth < 4; depth++) {
      const modules = path.join(dir, "node_modules");
      if (fs.existsSync(modules)) {
        try {
          return fs.statSync(manifest).mtimeMs > fs.statSync(modules).mtimeMs;
        } catch {
          return true;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return true;
  }

  /**
   * Reject build scripts that plainly launch a long-lived development
   * server. A generated project occasionally labels `vite`, `next dev`, or a
   * watch command as "build"; the verifier must never wait on those.
   */
  private isFiniteBuildScript(script: unknown): script is string {
    if (typeof script !== "string") return false;
    const normalized = script.toLowerCase();
    return !(
      /(^|[;&|]\s*)vite(\s|$)/.test(normalized) ||
      /\b(next|nuxt|astro)\s+dev\b/.test(normalized) ||
      /\b(tsx|nodemon)\s+watch\b/.test(normalized) ||
      /(^|\s)--watch(\s|$)/.test(normalized)
    );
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
    // `node --test` / `tsx --test` print an exact tally. The word-count
    // heuristic below cannot read it: node marks results with ✔/✖ rather
    // than ✓/✗, and writes "pass 3" / "fail 1" rather than "passed"/"failed",
    // so a whole suite scored 0 passed and 0 failed. A real failure then came
    // back as status "error" with failedTests 0, which the verifier reads as
    // "the test command is broken" and refuses to heal.
    const tally = this.parseNodeTestSummary(stdout);
    const passed = tally ? tally.passed : (stdout.match(/✓|passed|PASS/g) || []).length;
    const failed = tally ? tally.failed : (stdout.match(/✗|failed|FAIL/g) || []).length;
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

    // Without a real tally the counts come from counting words, and "0 failed"
    // in a passing summary counts as a failure — hence the exit code is
    // trusted first. With a tally the count is authoritative.
    const status = tally
      ? tally.failed > 0
        ? "failed"
        : exitCode === 0
          ? "passed"
          : "error"
      : exitCode === 0
        ? "passed"
        : failed > 0
          ? "failed"
          : "error";
    return {
      status,
      passedTests: passed,
      failedTests: failed,
      skippedTests: tally?.skipped ?? 0,
      stdout,
      stderr,
      exitCode,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: `${passed} passed, ${failed} failed`,
      durationMs,
    };
  }

  /**
   * Read the summary block `node --test` prints, in either its default form
   * ("ℹ pass 3") or its TAP form ("# pass 3").
   */
  private parseNodeTestSummary(text: string): { passed: number; failed: number; skipped: number } | undefined {
    const read = (label: string): number | undefined => {
      const match = text.match(new RegExp(String.raw`^[ \t]*[\u2139#]?[ \t]*${label}[ \t]+(\d+)[ \t]*$`, "m"));
      return match ? Number.parseInt(match[1], 10) : undefined;
    };
    const passed = read("pass");
    const failed = read("fail");
    if (passed === undefined || failed === undefined) return undefined;
    return { passed, failed, skipped: read("skipped") ?? 0 };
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

/** Read and parse a JSON manifest, tolerating any read/parse failure. */
function readJson(sfs: StackFs, filePath: string): any | undefined {
  const raw = sfs.readFile(filePath);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
