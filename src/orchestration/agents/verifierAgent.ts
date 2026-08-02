import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { ExecutionRunner } from "../../execution/executionRunner";
import { SelfHealingLoop } from "../../execution/selfHealingLoop";
import { TestExecutionResult } from "../../execution/types";
import { getGenerationRecord } from "../../execution/generationContext";
import { SPEC_CHECK_SYSTEM, buildSpecCheckPrompt, parseSpecCheckSummary } from "../planCritique";
import { SmokeRunResult, detectSmokeTargets, formatSmokeReport, runSmokeTargets } from "../../execution/smokeRun";
import { CaptureResult, captureWebTargets } from "../../execution/browserCapture";
import { checkProjectReadme, formatReadmeReport } from "../../execution/readmeCheck";

/**
 * VerifierAgent — verifies that a generated project actually works.
 *
 * This is the "Runtime-Aware Verification" + "Self-Healing Loop" differentiator:
 *
 *   1. Detects the language adapter (TypeScript/Python) via ExecutionRunner
 *   2. Runs tests via the adapter (with user permission for each command)
 *   3. If tests fail, runs the SelfHealingLoop:
 *      a. Feeds error output to the LLM
 *      b. LLM generates multiple candidate fixes (parallel)
 *      c. Each candidate is applied + tested in parallel
 *      d. The first passing fix wins
 *   4. Reports the final result
 *
 * If no adapter is detected, falls back to the LLM-driven approach
 * (asking the LLM what commands to run).
 */
export class VerifierAgent extends Agent {
  readonly id = "verifier" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.cancellation?.throwIfCancelled();
    ctx.onProgress?.("verifying", "Verifier agent checking project…");

    const targetDir = ctx.targetDir ?? this.getWorkspaceRoot();

    // Create the execution runner and self-healing loop
    const runner = new ExecutionRunner(ctx.audit);
    const healing = new SelfHealingLoop(runner, ctx.llmFactory, ctx.modelRouter, ctx.guardrails, ctx.audit);

    // Bind the runCommand function (with permission prompts)
    const runCommand = async (command: string, args: string[], cwd: string) => {
      return ctx.tools.runCommand(command, args, cwd);
    };

    // Step 1: Run tests
    ctx.onProgress?.("verifying", "Running local runtime checks…");
    let runtime = await runner.runRuntimeChecks(targetDir, runCommand);
    let buildRepairSummary = "";
    if (runtime.status === "failed") {
      ctx.audit.log("agent", `Verifier runtime check failed — ${runtime.summary}`);

      // A compile error is the most repairable failure there is: the compiler
      // names the file, the line and the problem. Throwing here used to end
      // the run over a handful of type errors in freshly generated code.
      const repairEnabled = vscode.workspace
        .getConfiguration("aiCodingOS.runtimeVerification")
        .get<boolean>("repairBuildFailures", true);

      if (repairEnabled) {
        ctx.onProgress?.("healing", "Build failed — reading compiler errors…");
        const repair = await healing.healBuild(targetDir, runtime, runCommand, (phase, message) => {
          ctx.onProgress?.(phase, message);
        }, ctx.cancellation);
        runtime = repair.result;
        buildRepairSummary = repair.fixed
          ? `\n\n## Build repair\n- Compiler errors were fixed after ${repair.rounds} round(s).`
          : `\n\n## Build repair\n- Could not fix the build after ${repair.rounds} round(s).`;
        if (repair.fixed) {
          this.broadcast(ctx, "info", "Verifier: build repaired ✅");
        }
      }

      if (runtime.status === "failed") {
        this.broadcast(ctx, "finding", `Verifier: runtime verification failed — ${runtime.summary}`);
        throw new Error(`Runtime verification failed: ${runtime.summary}\n${`${runtime.stdout}\n${runtime.stderr}`.slice(-4000)}`);
      }
    }
    ctx.onProgress?.("verifying", "Running tests…");
    let result: TestExecutionResult;
    try {
      result = await runner.runTests(targetDir, {}, runCommand);
    } catch (e: any) {
      result = {
        status: "error",
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        stdout: "",
        stderr: String(e?.message ?? e),
        exitCode: 1,
        stackTraces: [],
        summary: `Test execution failed: ${e?.message ?? e}`,
        durationMs: 0,
      };
    }

    // Step 2: If tests failed, run the self-healing loop
    let healingSummary = "";
    // A non-zero exit with no failing test means the harness itself is
    // unhappy — a build step inside the test script, a missing runner, an
    // unhandled rejection. Healing generates fixes for *failing tests*, so
    // with none to fix it burns rounds inventing edits to files that do not
    // exist and finishes exactly where it started.
    const hasRealTestFailures = result.failedTests > 0;
    if (result.status !== "passed" && result.status !== "skipped" && !hasRealTestFailures) {
      ctx.audit.log(
        "agent",
        `Verifier: test run reported ${result.status} with ${result.passedTests} passed and no failures — ` +
          `skipping self-healing (the failure is in the test command, not in a test)`
      );
      this.broadcast(
        ctx,
        "finding",
        `Verifier: the test command failed but no test failed (${result.summary}) — check the test script itself`
      );
    } else if (result.status !== "passed" && result.status !== "skipped") {
      ctx.onProgress?.("healing", `Tests failed (${result.failedTests} failures) — starting self-healing loop…`);
      const healResult = await healing.heal(targetDir, result, runCommand, (phase, message) => {
        ctx.onProgress?.(phase, message);
      }, ctx.cancellation);
      result = healResult.result;
      healingSummary = healResult.appliedFix
        ? `\n\n## Self-healing\n- Rounds: ${healResult.rounds}\n- Applied fix: ${healResult.appliedFix.id}\n- Reasoning: ${healResult.appliedFix.reasoning}\n- Final result: ${result.summary}`
        : `\n\n## Self-healing\n- Rounds: ${healResult.rounds}\n- No fix could make tests pass\n- Final result: ${result.summary}`;

      // Broadcast the healing result
      if (result.status === "passed") {
        this.broadcast(ctx, "info", `Verifier: self-healing succeeded ✅ — ${healResult.appliedFix?.reasoning ?? ""}`);
      } else {
        this.broadcast(ctx, "finding", `Verifier: self-healing could not fix all failures — ${result.summary}`);
        this.tell(ctx, "refactor", "request", "Self-healing could not fix all test failures. Please review and fix manually.");
      }
    } else if (result.status === "skipped") {
      // "tests passed ✅ — No language adapter detected" is a false all-clear:
      // teammates and the user read the tick, not the sentence after it.
      this.broadcast(ctx, "finding", `Verifier: no tests were run — ${result.summary}`);
    } else {
      this.broadcast(ctx, "info", `Verifier: tests passed ✅ — ${result.summary}`);
    }

    // Step 2.5: Smoke run — boot the app briefly and see if it lives.
    // Compiling clean and passing tests still leaves the class of failure
    // the user hits first: `npm run dev` crashes on startup. A failed build
    // never reaches this line (it throws above), so the app is buildable.
    ctx.cancellation?.throwIfCancelled();
    const smoke = await this.runSmokeCheck(ctx, targetDir);

    // Step 3: Build the result text
    const lines: string[] = [
      `## Verification results for ${targetDir}`,
      "",
      "### Runtime verification",
      `- Status: ${runtime.status}`,
      `- ${runtime.summary}`,
      ...runtime.checks.map((check) => `- ${check.status === "passed" ? "PASS" : "FAIL"}: ${check.command} (${check.cwd})`),
      "",
      "### Test execution",
      `- Status: ${result.status}`,
      `- ${result.summary}`,
      `- Duration: ${result.durationMs}ms`,
      "",
    ];

    if (result.testCases && result.testCases.length > 0) {
      lines.push("### Test cases");
      for (const tc of result.testCases.slice(0, 20)) {
        const icon = tc.status === "passed" ? "✅" : tc.status === "failed" ? "❌" : "⏭️";
        lines.push(`- ${icon} ${tc.suite ?? ""}::${tc.name}`);
      }
      if (result.testCases.length > 20) {
        lines.push(`- ... and ${result.testCases.length - 20} more`);
      }
    }

    if (result.stackTraces.length > 0) {
      lines.push("", "### Stack traces");
      for (const st of result.stackTraces.slice(0, 5)) {
        lines.push(`**${st.errorType}**: ${st.message}`);
        lines.push("```");
        lines.push(st.raw.slice(0, 500));
        lines.push("```");
      }
    }

    if (smoke && smoke.status !== "skipped") {
      lines.push("", ...formatSmokeReport(smoke));
    }

    // Documentation check: the scaffold prompt promises a detailed root
    // README, but that is prompt-enforced and soft. Verify it mechanically
    // and surface a missing/thin README rather than letting it go silent.
    const readme = checkProjectReadme(targetDir, {
      exists: (p) => fs.existsSync(p),
      readFile: (p) => {
        try {
          return fs.readFileSync(p, "utf8");
        } catch {
          return undefined;
        }
      },
    });
    lines.push("", ...formatReadmeReport(readme));
    if (!readme.ok) {
      this.broadcast(ctx, "finding", `Verifier: ${readme.summary}`);
      this.tell(
        ctx,
        "scaffold",
        "request",
        `The generated project is missing required documentation: ${readme.problems.join(" ")} Add a detailed root README.md with Overview, Installation, Running Locally, and Deployment (AWS + Azure) sections.`
      );
    }

    if (healingSummary) {
      lines.push(healingSummary);
    }
    if (buildRepairSummary) {
      lines.push(buildRepairSummary);
    }

    // Step 4: check the finished project against its acceptance criteria.
    // "It compiles and the tests pass" is not the spec: a project that
    // builds cleanly but implements half the request used to pass every
    // gate. This is the only step that compares the output to the request.
    ctx.cancellation?.throwIfCancelled();
    const specSummary = await this.checkAcceptanceCriteria(ctx, targetDir);
    if (specSummary) lines.push(specSummary);

    const text = lines.join("\n");
    ctx.audit.log("agent", `Verifier completed (${result.status}) — ${result.summary}`);

    return { text };
  }

  /**
   * Boot every detected app entrypoint, probe it, and kill it.
   *
   * Never throws and never blocks approval on its own — a smoke failure is
   * reported as a finding (with the crash output) so the user and the
   * refactor agent can see exactly what died on startup. Skipped for
   * projects with no long-lived entrypoint (CLIs, libraries).
   */
  private async runSmokeCheck(ctx: AgentRunContext, targetDir: string): Promise<SmokeRunResult | undefined> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.runtimeVerification");
    if (!cfg.get<boolean>("smokeRun", true)) return undefined;
    const timeoutMs = Math.max(3000, cfg.get<number>("smokeRunTimeoutMs", 30000));

    try {
      const targets = detectSmokeTargets(targetDir, {
        exists: (p) => fs.existsSync(p),
        readFile: (p) => {
          try {
            return fs.readFileSync(p, "utf8");
          } catch {
            return undefined;
          }
        },
        listDirs: (p) => {
          try {
            return fs
              .readdirSync(p, { withFileTypes: true })
              .filter((e) => e.isDirectory())
              .map((e) => path.join(p, e.name));
          } catch {
            return [];
          }
        },
        // Names only: needed for stacks whose entry manifest name varies
        // (`Api.csproj`), where there is no fixed file to probe for.
        listFiles: (p) => {
          try {
            return fs
              .readdirSync(p, { withFileTypes: true })
              .filter((e) => e.isFile())
              .map((e) => e.name);
          } catch {
            return [];
          }
        },
      });
      if (targets.length === 0) return undefined;

      ctx.onProgress?.("verifying", `Smoke run: starting ${targets.length} app(s) to confirm they boot…`);
      // Persist evidence (full logs + probe records) under the generated
      // project's .ai-coding dir so the user can open proof that each app
      // actually booted and answered. A timestamped folder keeps runs apart.
      const artifactRoot = path.join(
        targetDir,
        ".ai-coding",
        "verification",
        new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
      );
      const result = await runSmokeTargets(targets, {
        timeoutMs,
        signal: ctx.cancellation?.signal,
        artifactDir: artifactRoot,
        keepAlive: true,
        onProgress: (message) => ctx.onProgress?.("verifying", message),
      });

      // Visual verification: screenshot every app that answered its probe.
      // This is what turns "HTTP 200" into proof the page actually rendered.
      // Apps are still alive (keepAlive) so the browser can load them.
      try {
        const capture = await this.runBrowserCapture(ctx, result);
        if (capture.length > 0) result.capture = capture;
      } finally {
        result.killAll?.();
      }

      if (result.status === "failed") {
        this.broadcast(ctx, "finding", `Verifier: smoke run failed — ${result.summary}`);
        this.tell(
          ctx,
          "refactor",
          "request",
          `The app builds and its tests pass but it does not start: ${result.summary}. Startup output is in the verifier report.`
        );
      } else if (result.status === "passed") {
        this.broadcast(ctx, "info", `Verifier: smoke run passed ✅ — ${result.summary}`);
      }
      ctx.audit.log("agent", `Smoke run ${result.status}: ${result.summary}`);
      return result;
    } catch (e: any) {
      ctx.audit.log("agent", `Smoke run errored (${e?.message ?? e}) — continuing without it`);
      return undefined;
    }
  }

  /**
   * Screenshot every app that answered its probe, using the system's own
   * Chrome/Edge over CDP (no browser download). Runs while smoke processes
   * are still alive. Never throws and never blocks approval — a missing
   * browser or a failed capture is reported, not fatal.
   */
  private async runBrowserCapture(ctx: AgentRunContext, smoke: SmokeRunResult): Promise<CaptureResult[]> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.runtimeVerification");
    if (!cfg.get<boolean>("screenshots", true)) return [];

    // Capture any target that answered an HTTP probe — that is the set of
    // apps with a page worth rendering. Uses each check's own probeUrl.
    const targets = smoke.checks
      .filter((c) => c.status === "passed" && c.probeUrl && c.artifactDir)
      .map((c) => ({ label: c.label, url: c.probeUrl!, artifactDir: c.artifactDir! }));
    if (targets.length === 0) return [];

    ctx.onProgress?.("verifying", `Capturing screenshots for ${targets.length} app(s)…`);
    try {
      const results = await captureWebTargets(targets, { signal: ctx.cancellation?.signal });
      const ok = results.filter((r) => r.status === "captured").length;
      const withErrors = results.filter((r) => r.consoleLines.some((l) => l.startsWith("[pageerror]") || l.startsWith("[console.error]"))).length;
      if (ok > 0) {
        this.broadcast(
          ctx,
          withErrors > 0 ? "finding" : "info",
          `Verifier: captured ${ok} screenshot(s)${withErrors > 0 ? ` — ⚠ ${withErrors} page(s) logged console errors (see report)` : " ✅"}`
        );
      }
      ctx.audit.log("agent", `Browser capture: ${ok}/${results.length} captured, ${withErrors} with console errors`);
      return results;
    } catch (e: any) {
      ctx.audit.log("agent", `Browser capture errored (${e?.message ?? e}) — continuing without it`);
      return [];
    }
  }

  /**
   * Compare the real project against the acceptance criteria extracted at
   * plan time. Runs with read-only tools so MET/UNMET verdicts are grounded
   * in the actual files rather than the model's memory of the plan. Never
   * throws — a failed spec check costs the report section, not the run.
   */
  private async checkAcceptanceCriteria(ctx: AgentRunContext, targetDir: string): Promise<string> {
    const enabled = vscode.workspace
      .getConfiguration("aiCodingOS.runtimeVerification")
      .get<boolean>("specCheck", true);
    if (!enabled) return "";

    const record = getGenerationRecord(targetDir);
    if (!record?.acceptanceCriteria || record.acceptanceCriteria.length === 0) return "";

    try {
      ctx.onProgress?.("verifying", `Checking ${record.acceptanceCriteria.length} acceptance criteria against the project…`);
      const answer = await this.completeWithTools(
        ctx,
        SPEC_CHECK_SYSTEM,
        buildSpecCheckPrompt(record.request, record.acceptanceCriteria)
      );
      const { met, unmet, partial } = parseSpecCheckSummary(answer);
      const total = record.acceptanceCriteria.length;

      if (unmet > 0 || partial > 0) {
        this.broadcast(
          ctx,
          "finding",
          `Verifier: spec check — ${met}/${total} criteria met, ${unmet} unmet, ${partial} partial. See the verification report.`
        );
        // The refactor agent is the one who can close the gap; say so on the
        // bus rather than burying it in the report.
        this.tell(
          ctx,
          "refactor",
          "request",
          `The generated project does not fully satisfy the request: ${unmet} acceptance criteria unmet, ${partial} partial. Details in the verifier report.`
        );
      } else if (met > 0) {
        this.broadcast(ctx, "info", `Verifier: spec check — all ${met} acceptance criteria met ✅`);
      }
      ctx.audit.log("agent", `Verifier spec check: ${met} met, ${unmet} unmet, ${partial} partial of ${total}`);

      return `\n\n### Spec check (${met}/${total} criteria met)\n${answer.trim()}`;
    } catch (e: any) {
      ctx.audit.log("agent", `Verifier spec check failed: ${e?.message ?? e}`);
      return "";
    }
  }

  private getWorkspaceRoot(): string {
    const vscode = require("vscode");
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders[0]?.uri.fsPath ?? ".";
  }
}
