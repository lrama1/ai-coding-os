import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LanguageAdapter, RunTestOptions, RuntimeCheckResult, StackCommand, StackFs, TestExecutionResult } from "./types";
import { normalizeDriveLetter } from "./packageManager";
import { StackRegistry, stacks } from "./stackRegistry";
import { AuditLog } from "../orchestration/auditLog";

/** Real-filesystem implementation of the adapters' fs shim. */
const realFs: StackFs = {
  exists: (p) => fs.existsSync(p),
  readFile: (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  },
};

/**
 * ExecutionRunner — the core orchestrator for the test execution engine.
 *
 * Responsibilities:
 *   1. Detect the language adapter for a given project directory
 *   2. Build the test command via the adapter
 *   3. Execute the command (with user permission via ToolRouter)
 *   4. Parse the output into a unified TestExecutionResult
 *
 * This is the "Runtime-Aware Verification" differentiator:
 * it closes the gap between code generation and execution.
 */
export class ExecutionRunner {
  /**
   * Which stacks exist, and everything stack-specific about them, lives in
   * the registry. Adding a language never means editing this class.
   */
  private readonly registry: StackRegistry;

  constructor(private audit: AuditLog, registry: StackRegistry = stacks) {
    this.registry = registry;
  }

  /**
   * Detect the best adapter for the project at `cwd`.
   * Returns the adapter with the highest confidence score, or undefined.
   */
  async detectAdapter(cwd: string): Promise<LanguageAdapter | undefined> {
    const best = await this.registry.detect(cwd);
    if (best) {
      this.audit.log("agent", `ExecutionRunner: detected ${best.adapter.language} (score ${best.score})`);
    }
    return best?.adapter;
  }

  /**
   * Run tests for the project at `cwd`.
   * Uses the detected language adapter to build and parse the command.
   * Each command prompts the user for permission.
   *
   * A generated monorepo keeps its suites in the member packages, so this
   * runs every member that has one and merges the results. Running only the
   * first meant the test agent could write a full server integration suite,
   * the verifier would report "tests passed" off the client's three cases,
   * and the backend was never executed at all.
   */
  async runTests(
    cwd: string,
    opts?: { testFile?: string; testFilter?: string; timeoutMs?: number },
    runCommand?: (command: string, args: string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  ): Promise<TestExecutionResult> {
    // A named test file is a targeted request — do not fan out across packages.
    const roots = opts?.testFile ? [this.resolveTestRoots(cwd)[0]] : this.resolveTestRoots(cwd);
    const results: TestExecutionResult[] = [];
    for (const root of roots) {
      results.push(await this.runTestsIn(root, opts, runCommand));
    }
    return this.mergeTestResults(results, roots);
  }

  /** Run the suite of a single package. */
  private async runTestsIn(
    testRoot: string,
    opts?: { testFile?: string; testFilter?: string; timeoutMs?: number },
    runCommand?: (command: string, args: string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  ): Promise<TestExecutionResult> {
    const adapter = await this.detectAdapter(testRoot);
    if (!adapter) {
      return {
        status: "skipped",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: "No language adapter detected for this project.",
        exitCode: 0,
        stackTraces: [],
        summary: "No language adapter detected — skipping test execution.",
        durationMs: 0,
      };
    }

    // A project marker alone is not enough to justify running the suite:
    // generated workspace roots often carry only metadata and no runner.
    // Treat that as "no tests" rather than a failure that starts healing.
    if (adapter.hasRunnableTests && !adapter.hasRunnableTests(testRoot, realFs)) {
      return {
        status: "skipped",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: "",
        exitCode: 0,
        stackTraces: [],
        summary: `No ${adapter.language} test runner or test script is configured — skipping test execution.`,
        durationMs: 0,
      };
    }

    const testOpts: RunTestOptions = {
      cwd: testRoot,
      testFile: opts?.testFile,
      testFilter: opts?.testFilter,
      jsonOutput: true,
      timeoutMs: opts?.timeoutMs ?? 120000,
    };

    const { command, args } = adapter.buildTestCommand(testOpts);
    this.audit.log("agent", `ExecutionRunner: running ${command} ${args.join(" ")}`, { cwd: testRoot });

    if (!runCommand) {
      return {
        status: "error",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: "No command runner available.",
        exitCode: 1,
        stackTraces: [],
        summary: "No command runner available.",
        durationMs: 0,
      };
    }

    const start = Date.now();
    let result: { exitCode: number; stdout: string; stderr: string };
    try {
      // Run where the suite lives. Running from the original cwd happened to
      // work for vitest, which scans downwards, and silently ran the wrong
      // thing for every other runner.
      result = await runCommand(command, args, testRoot);
    } catch (e: any) {
      return {
        status: "error",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: String(e?.message ?? e),
        exitCode: 1,
        stackTraces: [],
        summary: `Command execution failed: ${e?.message ?? e}`,
        durationMs: Date.now() - start,
      };
    }
    const durationMs = Date.now() - start;

    const parsed = adapter.parseExecutionResult(result.stdout, result.stderr, result.exitCode, durationMs);
    this.audit.log("agent", `ExecutionRunner: ${parsed.summary} (${parsed.status})`, {
      passed: parsed.passedTests,
      failed: parsed.failedTests,
      errorType: parsed.errorType,
      cwd: testRoot,
    });

    return parsed;
  }

  /**
   * Combine the suites of several packages into one result.
   *
   * A single failing package fails the whole run; the healing loop needs
   * every stack trace, not just the first package's.
   */
  private mergeTestResults(results: TestExecutionResult[], roots: string[]): TestExecutionResult {
    if (results.length <= 1) {
      return results[0] ?? {
        status: "skipped",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: "",
        exitCode: 0,
        stackTraces: [],
        summary: "No test project was found — skipping test execution.",
        durationMs: 0,
      };
    }

    const passedTests = results.reduce((n, r) => n + r.passedTests, 0);
    const failedTests = results.reduce((n, r) => n + r.failedTests, 0);
    const skippedTests = results.reduce((n, r) => n + r.skippedTests, 0);
    const status: TestExecutionResult["status"] = results.some((r) => r.status === "failed")
      ? "failed"
      : results.some((r) => r.status === "error")
        ? "error"
        : results.some((r) => r.status === "passed")
          ? "passed"
          : "skipped";

    const label = (i: number) => `# ${path.basename(roots[i] ?? "package")}`;
    const ran = results.filter((r) => r.status !== "skipped").length;

    return {
      status,
      passedTests,
      failedTests,
      skippedTests,
      stdout: results.map((r, i) => `${label(i)}\n${r.stdout}`).join("\n\n"),
      stderr: results.map((r, i) => (r.stderr ? `${label(i)}\n${r.stderr}` : "")).filter(Boolean).join("\n\n"),
      exitCode: results.find((r) => r.exitCode !== 0)?.exitCode ?? 0,
      testCases: results.flatMap((r) => r.testCases ?? []),
      stackTraces: results.flatMap((r) => r.stackTraces),
      errorType: results.find((r) => r.errorType)?.errorType,
      summary: `${passedTests} passed, ${failedTests} failed, ${skippedTests} skipped across ${ran} package(s)`,
      durationMs: results.reduce((n, r) => n + r.durationMs, 0),
    };
  }

  /**
   * Run safe local runtime checks for supported generated-project stacks.
   * This deliberately avoids launching long-lived web servers or browser UIs;
   * build/type-check/compile commands are deterministic and leave no process
   * behind while still catching the common generated-code runtime failures.
   */
  async runRuntimeChecks(
    cwd: string,
    runCommand?: (command: string, args: string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  ): Promise<RuntimeCheckResult> {
    if (!runCommand) {
      return { status: "failed", summary: "No command runner available for runtime verification.", checks: [], stdout: "", stderr: "" };
    }
    const enabled = vscode.workspace.getConfiguration("aiCodingOS.runtimeVerification").get<boolean>("enabled", true);
    if (!enabled) {
      return { status: "skipped", summary: "Runtime verification is disabled in Settings.", checks: [], stdout: "", stderr: "" };
    }
    const installDependencies = vscode.workspace.getConfiguration("aiCodingOS.runtimeVerification").get<boolean>("installDependencies", true);
    const checks: RuntimeCheckResult["checks"] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];
    // vscode.Uri.fsPath lowercases the Windows drive letter, and pnpm matches
    // workspace projects by case-sensitive path comparison — a lowercase-drive
    // cwd makes `pnpm --recursive` log `No projects matched the filters`.
    const roots = this.findProjectRoots(normalizeDriveLetter(cwd));

    for (const root of roots) {
      const adapter = await this.detectAdapter(root);
      if (!adapter) continue;
      const commands = this.runtimeCommandsFor(adapter, root, installDependencies);
      for (const check of commands) {
        this.audit.log("agent", `Runtime verification: ${check.command} ${check.args.join(" ")}`, { cwd: root });
        let result: { exitCode: number; stdout: string; stderr: string };
        try {
          result = await runCommand(check.command, check.args, root);
        } catch (error: any) {
          result = { exitCode: 1, stdout: "", stderr: String(error?.message ?? error) };
        }
        const commandText = `${check.command} ${check.args.join(" ")}`.trim();
        const output = `${result.stdout}\n${result.stderr}`.trim();
        checks.push({ cwd: root, command: commandText, status: result.exitCode === 0 ? "passed" : "failed", output });
        stdout.push(result.stdout);
        stderr.push(result.stderr);
        if (result.exitCode !== 0) {
          return {
            status: "failed",
            summary: `Runtime verification failed: ${commandText} in ${root}`,
            checks,
            stdout: stdout.join("\n"),
            stderr: stderr.join("\n"),
          };
        }
      }
    }
    if (checks.length === 0) {
      return { status: "skipped", summary: "No supported runtime build or compile checks were found.", checks, stdout: "", stderr: "" };
    }
    return {
      status: "passed",
      summary: `${checks.length} local runtime check(s) passed.`,
      checks,
      stdout: stdout.join("\n"),
      stderr: stderr.join("\n"),
    };
  }

  private findProjectRoots(cwd: string): string[] {
    const roots: string[] = [];
    const visit = (dir: string, depth: number) => {
      if (this.hasProjectMarker(dir)) roots.push(dir);
      if (depth >= 2) return;
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || ["node_modules", ".git", "dist", "build", "out", ".venv", "venv", "target"].includes(entry.name)) continue;
          visit(path.join(dir, entry.name), depth + 1);
        }
      } catch {
        // Ignore unreadable directories.
      }
    };
    visit(cwd, 0);
    return roots;
  }

  /** Any stack's project marker makes this a project root. */
  private hasProjectMarker(dir: string): boolean {
    return this.registry.hasProjectMarker(dir, realFs, path.join, (d) => {
      try {
        return fs.readdirSync(d);
      } catch {
        return [];
      }
    });
  }

  /**
   * Where to run tests from.
   *
   * A monorepo root usually carries only `workspaces` metadata; the test
   * script and runner live in the member packages. Checking the root alone
   * reported "no test runner configured" and silently discarded everything
   * the test agent wrote — and stopping at the *first* member that had a
   * suite meant a generated client/server pair only ever ran one of them.
   */
  private resolveTestRoots(cwd: string): string[] {
    // A root with its own runner normally delegates to its members
    // (`npm test --workspaces`); running both would double-count.
    if (this.hasRunnableTests(cwd)) return [cwd];

    const members = this.findProjectRoots(cwd).filter(
      (root) => root !== cwd && this.hasRunnableTests(root)
    );
    if (members.length === 0) return [cwd];

    this.audit.log(
      "agent",
      `ExecutionRunner: running tests from ${members.length} workspace member(s): ${members.join(", ")}`
    );
    return members;
  }

  /**
   * Whether ANY registered stack reports a runnable suite here. Adapters
   * that do not implement the check are assumed to have one (their mere
   * detection is the signal), matching the pre-registry behaviour for
   * Python/Go/Rust.
   */
  private hasRunnableTests(cwd: string): boolean {
    for (const adapter of this.registry.list()) {
      if (!this.adapterClaimsDir(adapter, cwd)) continue;
      if (!adapter.hasRunnableTests) return true;
      if (adapter.hasRunnableTests(cwd, realFs)) return true;
    }
    return false;
  }

  /**
   * Whether one adapter's markers are present in `dir`. Markers may be bare
   * names or extension globs (`*.csproj`), since .NET names its project file
   * after the project.
   */
  private adapterClaimsDir(adapter: LanguageAdapter, dir: string): boolean {
    const markers = adapter.projectMarkers ?? [];
    if (markers.length === 0) return false;
    const names = markers.filter((m) => !m.includes("*"));
    if (names.some((m) => fs.existsSync(path.join(dir, m)))) return true;
    const globs = markers.filter((m) => m.startsWith("*.")).map((m) => m.slice(1).toLowerCase());
    if (globs.length === 0) return false;
    try {
      return fs.readdirSync(dir).some((entry) => {
        const lower = entry.toLowerCase();
        return globs.some((ext) => lower.endsWith(ext));
      });
    } catch {
      return false;
    }
  }

  /**
   * The stack's own deterministic build/compile commands. An adapter that
   * declares none simply contributes no runtime check — which is how an
   * unverifiable stack degrades (static editing only) instead of failing.
   */
  private runtimeCommandsFor(
    adapter: LanguageAdapter,
    cwd: string,
    installDependencies: boolean
  ): StackCommand[] {
    if (!adapter.buildRuntimeCommands) return [];
    try {
      return adapter.buildRuntimeCommands({ cwd, installDependencies, fs: realFs });
    } catch (e: any) {
      this.audit.log("agent", `Runtime commands for ${adapter.language} could not be built: ${e?.message ?? e}`);
      return [];
    }
  }

  /** Register a custom adapter (for extensibility). */
  registerAdapter(adapter: LanguageAdapter): void {
    this.registry.register(adapter);
  }

  /** List all registered adapters. */
  listAdapters(): string[] {
    return this.registry.languages();
  }
}
