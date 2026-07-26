import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LanguageAdapter, RunTestOptions, RuntimeCheckResult, TestExecutionResult } from "./types";
import { detectPackageManager, normalizeDriveLetter } from "./packageManager";
import { TypeScriptAdapter } from "./typeScriptAdapter";
import { PythonAdapter } from "./pythonAdapter";
import { GoAdapter } from "./goAdapter";
import { RustAdapter } from "./rustAdapter";
import { AuditLog } from "../orchestration/auditLog";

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
  private adapters: LanguageAdapter[] = [];

  constructor(private audit: AuditLog) {
    // Register built-in adapters (ordered by priority)
    this.adapters.push(new TypeScriptAdapter());
    this.adapters.push(new PythonAdapter());
    this.adapters.push(new GoAdapter());
    this.adapters.push(new RustAdapter());
  }

  /**
   * Detect the best adapter for the project at `cwd`.
   * Returns the adapter with the highest confidence score, or undefined.
   */
  async detectAdapter(cwd: string): Promise<LanguageAdapter | undefined> {
    let best: { adapter: LanguageAdapter; score: number } | undefined;
    for (const adapter of this.adapters) {
      const score = await adapter.detectEnvironment(cwd);
      if (score > 0 && (!best || score > best.score)) {
        best = { adapter, score };
      }
    }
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

    // A package.json alone is enough for TypeScript adapter detection, but
    // not enough to justify running `npm test`. Generated workspace roots
    // often contain only `workspaces` metadata and no test runner. Treat
    // that as "no tests" rather than a failure that starts self-healing.
    if (adapter.language === "typescript" && !this.hasRunnableTypeScriptTests(testRoot)) {
      return {
        status: "skipped",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: "",
        exitCode: 0,
        stackTraces: [],
        summary: "No JavaScript/TypeScript test runner or test script is configured — skipping test execution.",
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
      const commands = this.buildRuntimeCommands(root, adapter.language, installDependencies);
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

  private hasProjectMarker(dir: string): boolean {
    return ["package.json", "requirements.txt", "pyproject.toml", "go.mod", "Cargo.toml"].some(
      (file) => fs.existsSync(path.join(dir, file))
    );
  }

  /**
   * True when dependencies have to be installed before the build can succeed.
   *
   * Checking only for a missing node_modules means install runs once and never
   * again. That is wrong the moment an agent adds a dependency: package.json
   * gains "@mui/material", nothing installs it, and every following build
   * fails with "Cannot find module" no matter how many times the code is
   * repaired. Comparing timestamps catches the edit.
   */
  private needsInstall(cwd: string): boolean {
    const manifest = path.join(cwd, "package.json");
    if (!fs.existsSync(manifest)) return false;

    // A workspace member's dependencies are usually hoisted to the repo root,
    // so accept an installed tree at this level or above it.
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
    if (this.hasRunnableTypeScriptTests(cwd)) return [cwd];

    const members = this.findProjectRoots(cwd).filter(
      (root) => root !== cwd && this.hasRunnableTypeScriptTests(root)
    );
    if (members.length === 0) return [cwd];

    this.audit.log(
      "agent",
      `ExecutionRunner: running tests from ${members.length} workspace member(s): ${members.join(", ")}`
    );
    return members;
  }

  private hasRunnableTypeScriptTests(cwd: string): boolean {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
      const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
      const testScript = pkg.scripts?.test;
      return !!(
        dependencies.vitest ||
        dependencies.jest ||
        dependencies["@jest/core"] ||
        (typeof testScript === "string" && testScript.trim() && !/no test specified/i.test(testScript))
      );
    } catch {
      return false;
    }
  }

  private buildRuntimeCommands(cwd: string, language: string, installDependencies: boolean): Array<{ command: string; args: string[] }> {
    if (language === "typescript") {
      const packagePath = path.join(cwd, "package.json");
      try {
        const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
        // Not lockfile-only: a freshly generated project has no lockfile yet,
        // and installing a pnpm workspace with npm leaves every member
        // package without node_modules (npm does not read
        // pnpm-workspace.yaml). The detector also reads workspace
        // declarations and walks upward for member packages.
        const packageManager = detectPackageManager(cwd, {
          exists: (p) => fs.existsSync(p),
          readFile: (p) => {
            try {
              return fs.readFileSync(p, "utf8");
            } catch {
              return undefined;
            }
          },
        });
        const commands: Array<{ command: string; args: string[] }> = [];
        if (installDependencies && this.needsInstall(cwd)) {
          commands.push({ command: packageManager, args: ["install"] });
        }
        if (pkg.scripts?.build && this.isFiniteBuildScript(pkg.scripts.build)) {
          commands.push({ command: packageManager, args: ["run", "build"] });
        }
        else if (pkg.scripts?.typecheck) commands.push({ command: packageManager, args: packageManager === "npm" ? ["run", "typecheck"] : ["run", "typecheck"] });
        else {
          const entry = ["server.js", "index.js", "src/index.js"].find((file) => fs.existsSync(path.join(cwd, file)));
          if (entry) commands.push({ command: "node", args: ["--check", entry] });
        }
        return commands;
      } catch {
        return [];
      }
    }
    if (language === "python") {
      const commands: Array<{ command: string; args: string[] }> = [];
      if (installDependencies && fs.existsSync(path.join(cwd, "requirements.txt"))) {
        commands.push({ command: "python", args: ["-m", "pip", "install", "-r", "requirements.txt"] });
      }
      commands.push({ command: "python", args: ["-m", "compileall", "-q", "."] });
      return commands;
    }
    if (language === "go") {
      // `go build ./...` compiles every package without producing binaries in
      // the source tree, and `go vet` catches the mistakes that compile but
      // are still wrong. Relying on `go test` to do this only works once tests
      // exist, which is never true for a freshly generated project.
      return [
        { command: "go", args: ["build", "./..."] },
        { command: "go", args: ["vet", "./..."] },
      ];
    }
    if (language === "rust") {
      // `cargo check` type-checks the whole crate and is markedly faster than
      // a full build because it skips code generation.
      return [{ command: "cargo", args: ["check", "--all-targets"] }];
    }
    return [];
  }

  /**
   * Reject build scripts that plainly launch a long-lived development server.
   * A generated project occasionally labels `vite`, `next dev`, or a watch
   * command as "build"; the Verifier must never wait on those indefinitely.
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

  /** Register a custom adapter (for extensibility). */
  registerAdapter(adapter: LanguageAdapter): void {
    this.adapters.push(adapter);
  }

  /** List all registered adapters. */
  listAdapters(): string[] {
    return this.adapters.map((a) => a.language);
  }
}
