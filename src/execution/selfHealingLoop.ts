import * as vscode from "vscode";
import * as path from "path";
import { ExecutionRunner } from "./executionRunner";
import { RuntimeCheckResult, StackCommand, StackFs, TestExecutionResult } from "./types";
import { detectEnvironmentProblem, diagnosticFiles, parseBuildDiagnostics, parseNpmWorkspaceLocation } from "./buildDiagnostics";
import { detectPackageManager } from "./packageManager";
import { CodeDiagnostic, buildDiagnosticsReport, filterRepairable } from "./diagnosticsReport";
import { AuditLog } from "../orchestration/auditLog";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { Guardrails } from "../orchestration/guardrails";
import { reconcileDiff } from "../orchestration/diffReconciler";
import {
  buildFormatCorrection,
  diagnoseEditBlocks,
  findEditBlockMarkerLine,
  parseEditBlocks,
  toDiffEntries,
  toFileCreations,
} from "../orchestration/editBlocks";
import { DiffEntry, FileCreation } from "../shared/types";
import { formatGenerationContext, getGenerationRecord } from "./generationContext";
import { RunCancellation } from "../orchestration/cancellation";
import { getFailurePatternStore } from "./failurePatternRegistry";
import { signatureFor } from "./failurePatterns";

/**
 * SelfHealingLoop — the "Self-Healing" differentiator.
 *
 * When tests fail, this module:
 *   1. Feeds the error output (stack traces, stdout/stderr) to the LLM
 *   2. Asks the LLM to propose MULTIPLE candidate fixes (parallel)
 *   3. Applies each candidate fix in a temporary copy
 *   4. Runs tests against each candidate in parallel
 *   5. Picks the first candidate that makes tests pass
 *   6. Returns the winning fix (or the best attempt if none pass)
 *
 * Recovery rounds use aiCodingOS.agents.maxRecoveryAttempts. Each round
 * generates up to 3 independently reasoned candidates.
 */

const CANDIDATES_PER_ROUND = 3;

/** Identity of a diagnostic, for comparing one build's errors with the next. */
function diagnosticKeys(diagnostics: CodeDiagnostic[]): Set<string> {
  return new Set(diagnostics.map((d) => `${d.filePath}:${d.line}:${d.column}:${d.message}`));
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((value) => b.has(value));
}

const BUILD_REPAIR_SYSTEM = `You are a build engineer fixing compiler errors in a freshly generated project.
The code is nearly correct — it was written file by file, so the mistakes are
almost always small disagreements between files: a name spelled differently on
each side, a missing import, a dependency absent from the project manifest.
Make the smallest change that makes the compiler correct, and prefer fixing the
file that is wrong over weakening the code that is right.
Work in whatever language the project is written in.
Output only SEARCH/REPLACE blocks.`;

interface CandidateFix {
  id: string;
  diffs: DiffEntry[];
  files: FileCreation[];
  reasoning: string;
  testResult?: TestExecutionResult;
  passed: boolean;
  /**
   * Snapshot of each touched file taken at apply time. `undefined` means the
   * file did not exist. Revert restores from this rather than from the
   * LLM-supplied `before`, which may only be a partial hunk.
   */
  snapshot?: Map<string, string | undefined>;
}

export class SelfHealingLoop {
  constructor(
    private runner: ExecutionRunner,
    private llmFactory: LlmClientFactory,
    private modelRouter: ModelRouter,
    _guardrails: Guardrails,
    private audit: AuditLog
  ) {}

  /**
   * The dependency-install command for whatever stack owns `cwd`.
   *
   * Build repair reaches for this when a failure is environmental (nothing
   * was ever installed). It must come from the detected adapter: `npm
   * install` in a .NET project fails for a reason that has nothing to do
   * with the problem, and the loop would then stop on the wrong evidence.
   */
  private async resolveInstallCommand(cwd: string): Promise<StackCommand | undefined> {
    const nodeFs = require("fs") as typeof import("fs");
    const shim: StackFs = {
      exists: (p) => nodeFs.existsSync(p),
      readFile: (p) => {
        try {
          return nodeFs.readFileSync(p, "utf8");
        } catch {
          return undefined;
        }
      },
    };
    const adapter = await this.runner.detectAdapter(cwd);
    const fromAdapter = adapter?.installCommand?.(cwd, shim);
    if (fromAdapter) return fromAdapter;
    // A JavaScript project is the one case where an install is worth trying
    // even without an adapter opinion, because a workspace member may have
    // no manifest of its own.
    if (shim.exists(require("path").join(cwd, "package.json"))) {
      return { command: detectPackageManager(cwd, shim), args: ["install"] };
    }
    return undefined;
  }

  /**
   * Run the self-healing loop.
   *
   * @param cwd Project directory
   * @param initialResult The initial test execution result (must be "failed")
   * @param runCommand Function to run commands (with permission prompts)
   * @param targetDir Optional target directory for file writes
   * @returns The final test result and any applied fixes
   */
  async heal(
    cwd: string,
    initialResult: TestExecutionResult,
    runCommand: (command: string, args: string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
    onProgress?: (phase: string, message: string) => void,
    cancellation?: RunCancellation
  ): Promise<{ result: TestExecutionResult; appliedFix?: CandidateFix; rounds: number }> {
    let currentResult = initialResult;
    let appliedFix: CandidateFix | undefined;
    const maxRounds = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.agents").get<number>("maxRecoveryAttempts", 3)
    );

    for (let round = 0; round < maxRounds; round++) {
      cancellation?.throwIfCancelled();
      if (currentResult.status === "passed") {
        onProgress?.("healing", `Tests passed after round ${round} ✅`);
        break;
      }

      onProgress?.("healing", `Round ${round + 1}/${maxRounds}: generating ${CANDIDATES_PER_ROUND} candidate fixes…`);

      // Generate candidate fixes via LLM
      const candidates = await this.generateCandidates(cwd, currentResult, round + 1, cancellation?.signal);
      if (candidates.length === 0) {
        onProgress?.("healing", `Round ${round + 1}: no candidates generated — stopping`);
        break;
      }

      // Apply and test candidates one at a time. They must NOT run in
      // parallel: every candidate writes into the same working directory, so
      // concurrent apply/test/revert cycles overwrite each other and the test
      // results become meaningless. Stop as soon as one passes.
      onProgress?.("healing", `Round ${round + 1}: testing ${candidates.length} candidates…`);
      const testedCandidates: CandidateFix[] = [];
      let appliedAnything = false;
      for (const candidate of candidates) {
        cancellation?.throwIfCancelled();
        try {
          const outcome = await this.applyFix(candidate, cwd);
          if (outcome.applied === 0) {
            // Every edit was rejected, so the working tree is unchanged and
            // the suite would reproduce the same failures. Skip the run.
            this.audit.log(
              "agent",
              `Self-healing: candidate ${candidate.id} applied no changes (${outcome.rejected} edit(s) rejected) — not running tests`
            );
            candidate.passed = false;
            await this.revertFix(candidate, cwd);
            testedCandidates.push(candidate);
            continue;
          }
          appliedAnything = true;
          const testResult = await this.runner.runTests(cwd, {}, runCommand);
          candidate.testResult = testResult;
          candidate.passed = testResult.status === "passed";
          // Revert so the next candidate starts from a clean tree.
          await this.revertFix(candidate, cwd);
        } catch (e: any) {
          this.audit.log("agent", `Self-healing: candidate ${candidate.id} failed: ${e?.message ?? e}`);
          candidate.passed = false;
          await this.revertFix(candidate, cwd);
        }
        testedCandidates.push(candidate);
        if (candidate.passed) break;
      }

      // Nothing in this round could be applied to the files as they actually
      // are. The model is working from a stale or invented picture of the
      // project, and another round asks the same question with the same
      // inputs — it will invent the same paths again.
      if (!appliedAnything) {
        onProgress?.(
          "healing",
          `Round ${round + 1}: no candidate could be applied to the current files — stopping`
        );
        this.audit.log(
          "agent",
          `Self-healing: round ${round + 1} produced ${candidates.length} candidate(s), none applicable — stopping`
        );
        break;
      }

      // Find the first passing candidate
      const winner = testedCandidates.find((c) => c.passed);
      if (winner) {
        onProgress?.("healing", `Round ${round + 1}: candidate ${winner.id} passed ✅`);
        // Re-apply the winning fix permanently
        await this.applyFix(winner, cwd);
        appliedFix = winner;
        this.recordHealingLesson(initialResult, winner);
        currentResult = winner.testResult!;
        break;
      }

      // No winner — use the candidate with the fewest failures
      const best = testedCandidates.reduce((a, b) =>
        (a.testResult?.failedTests ?? Infinity) < (b.testResult?.failedTests ?? Infinity) ? a : b
      );
      onProgress?.("healing", `Round ${round + 1}: best candidate ${best.id} had ${best.testResult?.failedTests ?? "?"} failures — continuing`);

      // Apply the best candidate as the starting point for the next round
      await this.applyFix(best, cwd);
      appliedFix = best;
      currentResult = best.testResult ?? currentResult;
    }

    return { result: currentResult, appliedFix, rounds: maxRounds };
  }

  /**
   * Persist what this healing round learned, keyed by error class.
   *
   * Only successful fixes are recorded — a failed repair is not a lesson.
   * The trigger is the error type/message head (stable across projects);
   * the remedy is the candidate's own reasoning, which the model wrote
   * while looking at the actual fix.
   */
  private recordHealingLesson(failure: TestExecutionResult, winner: CandidateFix): void {
    try {
      const errorClass = failure.errorType ?? failure.stackTraces[0]?.errorType;
      const message = failure.stackTraces[0]?.message ?? "";
      if (!errorClass || !winner.reasoning || winner.reasoning.length < 12) return;
      // Generic assertion failures are project-specific; remembering "the
      // expected value was wrong" helps nobody. Only structural error
      // classes carry across projects.
      if (/^assert/i.test(errorClass)) return;
      const trigger = message.slice(0, 80).trim();
      getFailurePatternStore().recordLesson({
        id: signatureFor(`${errorClass}-${trigger.slice(0, 30) || "generic"}`),
        triggers: [errorClass, ...(trigger.length >= 12 ? [trigger] : [])],
        problem: `${errorClass}: ${trigger || "runtime/test failure"}`,
        remedy: winner.reasoning.slice(0, 300),
        appliesTo: ["testRepair"],
      });
      this.audit.log("agent", `Failure-pattern memory: recorded lesson for ${errorClass}`);
    } catch {
      // Learning must never break healing.
    }
  }

  /**
   * Repair a failing build.
   *
   * Compile errors were previously fatal: the verifier ran `npm run build`,
   * got 26 type errors, and threw. That is the most fixable failure there is
   * — the compiler names the file, the line, and the problem — and it was the
   * one failure with no loop around it. Tests had self-healing; builds had
   * nothing.
   *
   * Unlike the test loop this generates ONE fix per round rather than three
   * candidates. Compile errors are deterministic, and each candidate would
   * cost a full install-and-build cycle to evaluate.
   */
  async healBuild(
    cwd: string,
    initial: RuntimeCheckResult,
    runCommand: (command: string, args: string[], cwd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
    onProgress?: (phase: string, message: string) => void,
    cancellation?: RunCancellation
  ): Promise<{ result: RuntimeCheckResult; rounds: number; fixed: boolean }> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.agents");
    const maxRounds = Math.max(0, cfg.get<number>("maxRecoveryAttempts", 3));

    let current = initial;
    let previousKeys: Set<string> | undefined;

    for (let round = 0; round < maxRounds; round++) {
      cancellation?.throwIfCancelled();
      const output = `${current.stdout}\n${current.stderr}`;
      // A generous cap: the count drives the "is this improving?" check, and a
      // cap low enough to saturate makes every round look identical.
      const parsed = parseBuildDiagnostics(output, { maxItems: 5000 });
      // The failing check knows where it ran, so relative compiler paths
      // resolve correctly even in a monorepo with several packages — but a
      // workspace-mode build (`npm run build --workspace=x`) runs from the
      // ROOT while the compiler prints paths relative to the failing
      // PACKAGE, which may be nested two levels down (packages/renderer).
      // npm names that package exactly; trust it over directory probing.
      const failedCheck = [...current.checks].reverse().find((c) => c.status === "failed");
      let buildRoot = failedCheck?.cwd ?? cwd;
      const workspaceLocation = parseNpmWorkspaceLocation(output);
      if (workspaceLocation && path.resolve(workspaceLocation) !== path.resolve(buildRoot)) {
        try {
          await vscode.workspace.fs.stat(vscode.Uri.file(workspaceLocation));
          this.audit.log(
            "agent",
            `Build repair: failing workspace member is ${workspaceLocation} (from npm error location)`
          );
          buildRoot = workspaceLocation;
        } catch {
          // npm printed a location that does not exist here (foreign CI
          // output pasted into a script?) — keep the check's cwd.
        }
      }

      const located = await this.locateDiagnostics(buildRoot, parsed);
      const { repairable, missingDependencies } = filterRepairable(located);
      if (repairable.length === 0 && missingDependencies.length === 0) {
        // No compiler diagnostics at all. Before giving up, check whether the
        // failure is the environment rather than the code: a missing tool
        // ("'vite' is not recognized") or an uninstalled workspace member
        // produces zero diagnostics, and the remedy is an install, not an
        // edit. This is once-per-heal — if the install does not clear it,
        // repeating the install will not either.
        const env = round === 0 ? detectEnvironmentProblem(output) : undefined;
        if (env) {
          // The install command belongs to the STACK: running `npm install`
          // in a .NET or Python project would fail for a reason unrelated to
          // the actual problem.
          const installStep = await this.resolveInstallCommand(cwd);
          if (!installStep) {
            onProgress?.("healing", `Build failed on the environment (${env.detail}) but no install command is known for this project — stopping`);
            this.audit.log("agent", `Build repair: environment problem (${env.detail}) with no known install command`);
            break;
          }
          const label = `${installStep.command} ${installStep.args.join(" ")}`.trim();
          this.audit.log("agent", `Build repair: environment problem (${env.detail}); running ${label} at the project root`);
          onProgress?.("healing", `Build failed on the environment, not the code (${env.detail}) — running ${label}…`);
          const install = await runCommand(installStep.command, installStep.args, cwd);
          if (install.exitCode !== 0) {
            onProgress?.("healing", `${label} failed — stopping`);
            this.audit.log("agent", `Build repair: ${label} failed (${install.stderr.slice(-500)})`);
            break;
          }
          onProgress?.("healing", "Dependencies installed — re-running build…");
          const next = await this.runner.runRuntimeChecks(cwd, runCommand);
          if (next.status !== "failed") {
            this.audit.log("agent", `Build repair: fixed by ${label} (environment, not code)`);
            onProgress?.("healing", "Build fixed by installing dependencies ✅");
            return { result: next, rounds: round + 1, fixed: true };
          }
          // The install helped or changed the failure; loop again with the
          // fresh output, which may now contain real compiler diagnostics.
          current = next;
          continue;
        }
        onProgress?.("healing", "Build failed but no compiler diagnostics could be read — stopping");
        this.audit.log("agent", "Build repair: no diagnostics parsed from build output");
        break;
      }

      const keys = diagnosticKeys(repairable);
      // Identical diagnostics twice running means the last round changed
      // nothing that mattered.
      if (previousKeys && sameSet(previousKeys, keys)) {
        onProgress?.("healing", `Round ${round + 1}: the same ${keys.size} error(s) remain — stopping`);
        break;
      }
      previousKeys = keys;

      onProgress?.(
        "healing",
        `Round ${round + 1}/${maxRounds}: repairing ${repairable.length} compiler error(s)…`
      );

      const candidate = await this.generateBuildFix(buildRoot, repairable, missingDependencies, round + 1, cancellation?.signal);
      if (!candidate) {
        onProgress?.("healing", `Round ${round + 1}: no fix proposed — stopping`);
        break;
      }

      const outcome = await this.applyFix(candidate, buildRoot, { allowOverwrite: false });
      if (outcome.applied === 0) {
        // Nothing reached disk, so rebuilding would reproduce the same
        // errors at the cost of a full install-and-compile cycle.
        onProgress?.(
          "healing",
          `Round ${round + 1}: the proposed fix did not match the files on disk — stopping`
        );
        this.audit.log(
          "agent",
          `Build repair: round ${round + 1} applied nothing (${outcome.rejected} edit(s) rejected) — stopping`
        );
        break;
      }

      onProgress?.("healing", `Round ${round + 1}: re-running build…`);
      const next = await this.runner.runRuntimeChecks(cwd, runCommand);

      if (next.status !== "failed") {
        this.audit.log("agent", `Build repair: build fixed after ${round + 1} round(s)`);
        onProgress?.("healing", `Build fixed after ${round + 1} round(s) ✅`);
        this.recordBuildLesson(repairable, missingDependencies);
        return { result: next, rounds: round + 1, fixed: true };
      }

      const nextErrors = filterRepairable(
        parseBuildDiagnostics(`${next.stdout}\n${next.stderr}`, { maxItems: 5000 })
      ).repairable;

      // Error COUNT is not a progress signal in a multi-stage build. Fixing
      // the client's two errors lets the build reach the server, which may
      // then report eight of its own — the fix worked, the total went up.
      // Only a round that resolves nothing AND adds problems is a regression.
      const nextKeys = diagnosticKeys(nextErrors);
      const resolved = [...keys].filter((k) => !nextKeys.has(k)).length;
      if (resolved === 0 && nextKeys.size > keys.size) {
        this.audit.log(
          "agent",
          `Build repair: round ${round + 1} fixed nothing and added ${nextKeys.size - keys.size} error(s); reverting`
        );
        onProgress?.("healing", `Round ${round + 1} made things worse — reverting`);
        await this.revertFix(candidate, buildRoot);
        break;
      }
      if (resolved > 0) {
        this.audit.log(
          "agent",
          `Build repair: round ${round + 1} applied ${outcome.applied} edit(s); ` +
            `${resolved} of ${keys.size} error(s) no longer reported, ${nextKeys.size} now reported`
        );
      } else {
        this.audit.log(
          "agent",
          `Build repair: round ${round + 1} applied ${outcome.applied} edit(s) but resolved nothing; ` +
            `${nextKeys.size} error(s) reported`
        );
      }

      current = next;
    }

    return { result: current, rounds: maxRounds, fixed: false };
  }

  /**
   * Persist which compiler-error classes were successfully repaired.
   * Codes (TS2307, E0308…) are stable across projects; a code the repairer
   * has beaten before is worth flagging to the scaffolder that causes it.
   */
  private recordBuildLesson(repaired: CodeDiagnostic[], missingDependencies: string[]): void {
    try {
      if (missingDependencies.length > 0) {
        getFailurePatternStore().recordLesson({
          id: "missing-manifest-dependency",
          triggers: ["Cannot find module", "TS2307", "ModuleNotFoundError"],
          problem: "Generated code imported packages that were never declared in the dependency manifest.",
          remedy: "Declare every imported external package in the manifest at generation time (plus @types/* for JS-only packages in TypeScript).",
          appliesTo: ["scaffold", "buildRepair"],
        });
      }
      // The most frequent diagnostic code in the repaired set is the class signal.
      const codes = new Map<string, number>();
      for (const d of repaired) {
        if (d.code) codes.set(String(d.code), (codes.get(String(d.code)) ?? 0) + 1);
      }
      const top = [...codes.entries()].sort((a, b) => b[1] - a[1])[0];
      if (top && top[1] >= 3) {
        const [code, count] = top;
        const example = repaired.find((d) => String(d.code) === code);
        getFailurePatternStore().recordLesson({
          id: signatureFor(`build-${code}`),
          triggers: [code],
          problem: `Freshly generated projects repeatedly fail compilation with ${code} (e.g. \"${(example?.message ?? "").slice(0, 90)}\").`,
          remedy: `Guard against ${code} at generation time — this class has needed ${count} repairs in a single build before.`,
          appliesTo: ["scaffold"],
        });
      }
    } catch {
      // Learning must never break healing.
    }
  }

  /** Ask for one minimal fix for the current compiler errors. */
  private async generateBuildFix(
    buildRoot: string,
    repairable: CodeDiagnostic[],
    missingDependencies: string[],
    round: number,
    signal?: AbortSignal
  ): Promise<CandidateFix | undefined> {
    const { config: modelConfig } = await this.modelRouter.resolveDefault();
    const client = await this.llmFactory.getClient(modelConfig);

    const report = buildDiagnosticsReport(repairable, { maxItems: 40, maxPerFile: 10 });
    const sourceFiles = await this.readFilesForDiagnostics(buildRoot, repairable);
    const manifests = await this.readPackageManifests(buildRoot);
    // What the generator knew: the request and the export-contract manifest.
    // Without it, "two files disagree about a type" is a coin toss; with it,
    // the manifest says which side is right.
    const generation = getGenerationRecord(buildRoot);
    const generationSection = generation ? `${formatGenerationContext(generation)}\n\n---\n\n` : "";
    // Lessons from previous runs that match THIS failure output — the store
    // has seen "vite is not recognized" before and knows it's an install
    // problem, not a code problem.
    const knownPatterns = getFailurePatternStore().promptSection("buildRepair", report.text);
    const patternSection = knownPatterns ? `${knownPatterns}\n\n---\n\n` : "";

    const dependencyNote =
      missingDependencies.length > 0
        ? `\n\nThese modules are imported but not installed: ${missingDependencies.join(", ")}.\n` +
          `The correct fix is to declare them in the project's dependency manifest — package.json,\n` +
          `requirements.txt, pyproject.toml, go.mod or Cargo.toml, whichever this project uses.\n` +
          `For TypeScript, a package that ships no types of its own also needs its @types package\n` +
          `in devDependencies. Dependencies are reinstalled before the build is retried, so editing\n` +
          `the manifest is enough. Do NOT rewrite the imports or swap in a different library.\n` +
          `One exception: if a specifier is a path alias for code inside this repository rather than\n` +
          `a published package, it belongs in the tsconfig "paths" mapping, not in the manifest.`
        : "";

    const prompt = `${generationSection}${patternSection}Round ${round}: the project fails to compile. Fix the errors below.

${report.text}${dependencyNote}

---

Source files:

${sourceFiles}

${manifests}

---

Fix every error you can. Rules:
- Change as little as possible. The code is nearly right; do not restructure it.
- Fix the cause, not the symptom. Do not silence an error by weakening a type,
  suppressing the check, or loosening the compiler configuration, unless there
  is genuinely no alternative.
- When two files disagree about a type or a name, decide which one is right and
  correct the other. Do not weaken both until they compile.
- Express every change as a SEARCH/REPLACE block. Never wrap code in JSON.

FILE: src/foo.ts
<<<<<<< SEARCH
the exact existing lines
=======
the corrected lines
>>>>>>> REPLACE

- The SEARCH section must match the file verbatim and appear exactly once.
  A single line such as "  }" or a bare "\`\`\`" fence almost never does —
  include the surrounding lines until the whole block is unique.
- Leave SEARCH empty to create a new file.
- Write the markers exactly: "<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE".
- Output only blocks, with no commentary.`;

    try {
      const send = async (userPrompt: string): Promise<string> =>
        client.completeWithSystem
          ? await client.completeWithSystem(BUILD_REPAIR_SYSTEM, userPrompt, modelConfig, signal)
          : await client.complete(`${BUILD_REPAIR_SYSTEM}\n\n---\n\n${userPrompt}`, modelConfig, undefined, signal);

      let text = await send(prompt);
      let blocks = parseEditBlocks(text);

      // The agents get a format retry; this pass did not, so a reply wrapped
      // in a code fence threw away the whole round.
      if (blocks.length === 0 && text.trim() !== "") {
        const problems = diagnoseEditBlocks(text);
        this.audit.log(
          "agent",
          `Build repair: round ${round} answer was not in edit-block format (${problems.join("; ")}); retrying`
        );
        text = await send(`${prompt}\n\n---\n\n${buildFormatCorrection(problems)}`);
        blocks = parseEditBlocks(text);
      }

      const diffs = toDiffEntries(blocks.filter((b) => b.search !== ""));
      const newFiles = toFileCreations(blocks);
      if (diffs.length === 0 && newFiles.length === 0) {
        this.audit.log("agent", `Build repair: round ${round} produced no parseable edits`);
        return undefined;
      }
      this.audit.log(
        "agent",
        `Build repair: round ${round} proposed ${diffs.length} edit(s) and ${newFiles.length} new file(s)`
      );
      return { id: `build-fix-${round}`, diffs, files: newFiles, reasoning: "compiler error repair", passed: false };
    } catch (e: any) {
      if (signal?.aborted) throw e;
      this.audit.log("agent", `Build repair: LLM call failed: ${e?.message ?? e}`);
      return undefined;
    }
  }

  /**
   * Rewrite compiler-reported paths so they resolve from the build root.
   *
   * A workspace build runs `tsc` inside the failing package, so the compiler
   * prints "src/App.tsx" while the file is actually at "client/src/App.tsx".
   * Left alone, the repair pass can read none of the files it is meant to fix
   * — and worse, any edit it proposes lands at the wrong path. Probing the
   * immediate subdirectories recovers the real location.
   */
  private async locateDiagnostics(
    buildRoot: string,
    diagnostics: CodeDiagnostic[]
  ): Promise<CodeDiagnostic[]> {
    if (diagnostics.length === 0) return diagnostics;

    const SKIP_DIRS = ["node_modules", ".git", "dist", "build", "out", "target", ".venv", "venv", "coverage"];
    const candidateDirs: string[] = [buildRoot];
    try {
      for (const [name, kind] of await vscode.workspace.fs.readDirectory(vscode.Uri.file(buildRoot))) {
        if (kind !== vscode.FileType.Directory) continue;
        if (SKIP_DIRS.includes(name)) continue;
        const child = path.join(buildRoot, name);
        candidateDirs.push(child);
        // Workspace members commonly live one level deeper (packages/x,
        // apps/x). One extra level of probing covers them; deeper nesting
        // is rare enough that the npm-location fast path handles it.
        try {
          for (const [sub, subKind] of await vscode.workspace.fs.readDirectory(vscode.Uri.file(child))) {
            if (subKind !== vscode.FileType.Directory || SKIP_DIRS.includes(sub)) continue;
            candidateDirs.push(path.join(child, sub));
          }
        } catch {
          // Unreadable child — skip its subdirectories.
        }
      }
    } catch {
      // Unreadable root; fall back to the root itself.
    }

    const exists = async (p: string): Promise<boolean> => {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.file(p));
        return true;
      } catch {
        return false;
      }
    };

    const resolved = new Map<string, string>();
    for (const rel of diagnosticFiles(diagnostics)) {
      if (resolved.has(rel)) continue;
      if (path.isAbsolute(rel)) {
        resolved.set(rel, rel);
        continue;
      }
      for (const dir of candidateDirs) {
        const full = path.join(dir, rel);
        if (await exists(full)) {
          resolved.set(rel, path.relative(buildRoot, full).split(path.sep).join("/"));
          break;
        }
      }
      if (!resolved.has(rel)) {
        this.audit.log("agent", `Build repair: could not locate ${rel} under ${buildRoot}`);
      }
    }

    return diagnostics.map((d) => {
      const mapped = resolved.get(d.filePath);
      return mapped && mapped !== d.filePath ? { ...d, filePath: mapped } : d;
    });
  }

  /** Read the files the compiler complained about, resolved against the build root. */
  private async readFilesForDiagnostics(buildRoot: string, diagnostics: CodeDiagnostic[]): Promise<string> {
    const parts: string[] = [];
    for (const rel of diagnosticFiles(diagnostics).slice(0, 12)) {
      const resolved = path.isAbsolute(rel) ? rel : path.join(buildRoot, rel);
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(resolved));
        // Whole file, not a slice: a partial file produces SEARCH text that
        // does not match, and the edit is rejected.
        parts.push(`### ${rel}\n\`\`\`\n${Buffer.from(bytes).toString("utf8")}\n\`\`\``);
      } catch {
        this.audit.log("agent", `Build repair: could not read ${resolved}`);
      }
    }
    return parts.join("\n\n") || "(No source files could be read)";
  }

  /** Include the dependency manifest so a missing package can actually be added. */
  private async readPackageManifests(buildRoot: string): Promise<string> {
    const parts: string[] = [];
    const seen = new Set<string>();
    // Whichever manifests this stack uses; the parent is checked too so a
    // monorepo's workspace root is visible alongside the failing package.
    const names = [
      "package.json",
      "requirements.txt",
      "pyproject.toml",
      "go.mod",
      "Cargo.toml",
      "tsconfig.json",
    ];
    for (const dir of [buildRoot, path.dirname(buildRoot)]) {
      for (const name of names) {
        const file = path.join(dir, name);
        if (seen.has(file)) continue;
        seen.add(file);
        try {
          const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(file));
          parts.push(`### ${file}\n\`\`\`\n${Buffer.from(bytes).toString("utf8")}\n\`\`\``);
        } catch {
          // Not present at this level; most will not be.
        }
      }
    }
    return parts.length > 0 ? `\nProject manifests:\n\n${parts.join("\n\n")}` : "";
  }

  /** Generate multiple candidate fixes via the LLM. */
  private async generateCandidates(
    cwd: string,
    failure: TestExecutionResult,
    round: number,
    signal?: AbortSignal
  ): Promise<CandidateFix[]> {
    const { config: modelConfig } = await this.modelRouter.resolveDefault();
    const client = await this.llmFactory.getClient(modelConfig);

    // Build the failure context for the LLM
    const failureContext = this.formatFailureContext(failure);

    // Read the failing test files and source files
    const fileContext = await this.readRelevantFiles(cwd, failure);
    // Stack traces name only a handful of files, so without a listing the
    // model falls back on convention and edits files that were never
    // generated (server/src/routes/*.ts against a hexagonal layout). Every
    // such edit is rejected on apply and the round is wasted.
    const projectFiles = await this.listProjectFiles(cwd);
    // The generator's request and manifest, when this project was just
    // scaffolded: a failing assertion can mean the code is wrong OR the test
    // is wrong, and only the original intent says which.
    const generation = getGenerationRecord(cwd);
    const generationSection = generation ? `${formatGenerationContext(generation)}\n\n---\n\n` : "";
    // Remedies from previous sessions whose triggers match this failure.
    const knownPatterns = getFailurePatternStore().promptSection("testRepair", failureContext);
    const patternSection = knownPatterns ? `${knownPatterns}\n\n---\n\n` : "";

    const prompt = `${generationSection}${patternSection}The following tests failed in round ${round} of the self-healing loop.

${failureContext}

---

Files that exist in the project:

${projectFiles}

---

Relevant files:

${fileContext}

---

Generate ${CANDIDATES_PER_ROUND} DIFFERENT candidate fixes. Each candidate should take a different approach to fixing the failures.

Separate candidates with a CANDIDATE: line and express every change as a
SEARCH/REPLACE block. Never wrap code in JSON.

CANDIDATE: candidate-1
REASONING: brief explanation of this approach
FILE: src/foo.ts
<<<<<<< SEARCH
const timeout = 100;
=======
const timeout = 5000;
>>>>>>> REPLACE

CANDIDATE: candidate-2
REASONING: a different approach
FILE: src/bar.ts
<<<<<<< SEARCH
=======
export const retries = 3;
>>>>>>> REPLACE

Rules:
- Each candidate must propose a DIFFERENT fix strategy.
- Only edit files listed under "Files that exist in the project". Do not
  guess at a conventional layout — this project may not use one.
- The SEARCH section MUST match the current file content verbatim, and must
  appear exactly once in that file. Include as many surrounding lines as it
  takes to make it unique — a single line such as "  }" or a bare "\`\`\`"
  fence will match several places and the edit will be rejected.
- Leave SEARCH empty to create a new file.
- Write the markers exactly: "<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE".
- Do NOT escape anything. Write code exactly as it should appear on disk.`;

    try {
      const text = await client.complete(prompt, modelConfig, undefined, signal);
      return this.parseCandidates(text);
    } catch (e: any) {
      if (signal?.aborted) throw e;
      this.audit.log("agent", `Self-healing: LLM candidate generation failed: ${e?.message ?? e}`);
      return [];
    }
  }

  /** Parse the LLM output into CandidateFix[]. Prefers edit blocks, falls back to JSON. */
  private parseCandidates(text: string): CandidateFix[] {
    const fromBlocks = this.parseCandidateSections(text);
    if (fromBlocks.length > 0) return fromBlocks;

    const json = this.extractJson(text);
    if (!json) return [];
    try {
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((c: any) => c && typeof c.id === "string")
        .map((c: any) => ({
          id: c.id,
          diffs: (c.diffs ?? []).filter((d: any) => d && typeof d.filePath === "string"),
          files: (c.files ?? []).filter((f: any) => f && typeof f.path === "string" && typeof f.content === "string"),
          reasoning: c.reasoning ?? "",
          passed: false,
        }));
    } catch {
      return [];
    }
  }

  /**
   * Split the response on CANDIDATE: markers and parse each section's
   * SEARCH/REPLACE blocks.
   */
  private parseCandidateSections(text: string): CandidateFix[] {
    const sections: Array<{ id: string; reasoning: string; lines: string[] }> = [];
    let current: { id: string; reasoning: string; lines: string[] } | undefined;

    for (const line of text.split(/\r?\n/)) {
      const header = line.match(/^\s*CANDIDATE\s*:\s*(.+?)\s*$/i);
      if (header) {
        current = { id: header[1].trim(), reasoning: "", lines: [] };
        sections.push(current);
        continue;
      }
      if (!current) continue;
      const reasoning = line.match(/^\s*REASONING\s*:\s*(.*)$/i);
      if (reasoning) {
        current.reasoning = reasoning[1].trim();
        continue;
      }
      current.lines.push(line);
    }

    return sections
      .map((s) => {
        const blocks = parseEditBlocks(s.lines.join("\n"));
        return {
          id: s.id,
          diffs: toDiffEntries(blocks.filter((b) => b.search !== "")),
          files: toFileCreations(blocks),
          reasoning: s.reasoning,
          passed: false,
        };
      })
      .filter((c) => c.diffs.length > 0 || c.files.length > 0);
  }

  private extractJson(text: string): string | undefined {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) return fenced[1].trim();
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start >= 0 && end > start) return text.slice(start, end + 1);
    return undefined;
  }

  /** Format the failure context for LLM injection. */
  private formatFailureContext(failure: TestExecutionResult): string {
    const lines: string[] = [
      `## Test Results`,
      `Status: ${failure.status}`,
      `Passed: ${failure.passedTests}, Failed: ${failure.failedTests}, Skipped: ${failure.skippedTests}`,
      `Summary: ${failure.summary}`,
      `Error type: ${failure.errorType ?? "unknown"}`,
      "",
      "## Failed test cases",
    ];

    const failed = (failure.testCases ?? []).filter((tc) => tc.status === "failed" || tc.status === "error");
    for (const tc of failed.slice(0, 10)) {
      lines.push(`- ${tc.suite ?? ""}::${tc.name} (${tc.file ?? ""}:${tc.line ?? "?"})`);
      if (tc.errorMessage) lines.push(`  Error: ${tc.errorMessage.slice(0, 500)}`);
    }

    if (failure.stackTraces.length > 0) {
      lines.push("", "## Stack traces");
      for (const st of failure.stackTraces.slice(0, 5)) {
        lines.push(`### ${st.errorType}: ${st.message}`);
        lines.push("```");
        lines.push(st.raw.slice(0, 1000));
        lines.push("```");
      }
    }

    lines.push("", "## stdout (last 2000 chars)");
    lines.push(failure.stdout.slice(-2000));
    if (failure.stderr) {
      lines.push("", "## stderr (last 2000 chars)");
      lines.push(failure.stderr.slice(-2000));
    }

    return lines.join("\n");
  }

  /**
   * List the source files that actually exist under the project.
   *
   * Cheap, and it is the difference between a repair that lands and one that
   * targets an imagined path.
   */
  private async listProjectFiles(cwd: string, limit = 400): Promise<string> {
    const skip = new Set([
      "node_modules", ".git", "dist", "build", "out", "coverage",
      "__pycache__", ".venv", "venv", "target", ".next", ".cache",
    ]);
    const found: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (found.length >= limit || depth > 8) return;
      let entries: [string, vscode.FileType][];
      try {
        entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dir));
      } catch {
        return;
      }
      for (const [name, type] of entries) {
        if (found.length >= limit) return;
        if (name.startsWith(".") && name !== ".env.example") continue;
        if (skip.has(name)) continue;
        const full = path.join(dir, name);
        if (type === vscode.FileType.Directory) {
          await walk(full, depth + 1);
        } else if (type === vscode.FileType.File) {
          found.push(path.relative(cwd, full).split(path.sep).join("/"));
        }
      }
    };

    await walk(cwd, 0);
    if (found.length === 0) return "(Could not list the project files.)";
    const shown = found.sort();
    return shown.length >= limit
      ? `${shown.join("\n")}\n… (listing truncated at ${limit} files)`
      : shown.join("\n");
  }

  /** Read files relevant to the test failures. */
  private async readRelevantFiles(_cwd: string, failure: TestExecutionResult): Promise<string> {
    const parts: string[] = [];
    const files = new Set<string>();

    // Collect file paths from test cases and stack traces
    for (const tc of failure.testCases ?? []) {
      if (tc.file) files.add(tc.file);
    }
    for (const st of failure.stackTraces) {
      for (const frame of st.frames) {
        if (frame.file && !frame.file.includes("node_modules") && !frame.file.includes("/usr/")) {
          files.add(frame.file);
        }
      }
    }

    // Read each file (max 10)
    for (const filePath of Array.from(files).slice(0, 10)) {
      try {
        const content = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
        const text = Buffer.from(content).toString("utf8");
        parts.push(`### ${filePath}\n\`\`\`\n${text.slice(0, 3000)}\n\`\`\``);
      } catch {
        // skip
      }
    }

    return parts.join("\n\n") || "(No relevant files could be read)";
  }

  /**
   * Apply a candidate fix to disk, snapshotting each file first so it can be
   * reverted.
   *
   * Returns what actually landed. A candidate whose every edit was rejected
   * leaves the tree byte-identical, so testing it is guaranteed to reproduce
   * the failure it was meant to fix — the caller needs to know that rather
   * than spending a full test run finding out.
   */
  private async applyFix(
    candidate: CandidateFix,
    cwd: string,
    opts: { allowOverwrite?: boolean } = {}
  ): Promise<{ applied: number; rejected: number }> {
    const snapshot = new Map<string, string | undefined>();
    candidate.snapshot = snapshot;
    let applied = 0;
    let rejected = 0;

    const read = async (uri: vscode.Uri): Promise<string | undefined> => {
      try {
        return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
      } catch {
        return undefined;
      }
    };

    // Apply diffs
    // Where the previous block for each file finished, so repeated text in a
    // file with several edits stays unambiguous.
    const consumedUpTo = new Map<string, number>();
    for (const diff of candidate.diffs) {
      const resolved = path.isAbsolute(diff.filePath) ? diff.filePath : path.join(cwd, diff.filePath);
      const uri = vscode.Uri.file(resolved);
      try {
        const current = await read(uri);
        if (!snapshot.has(resolved)) snapshot.set(resolved, current);
        // A marker line in the payload means the model echoed the edit-block
        // format into its own answer; splicing it corrupts the file (this is
        // how a generated pyproject.toml ended with a stray "=======").
        const marker = findEditBlockMarkerLine(diff.after);
        if (marker) {
          rejected++;
          this.audit.log(
            "agent",
            `Self-healing: skipped diff to ${resolved}: the replacement contains the edit-block marker "${marker}" as a bare line`
          );
          continue;
        }
        // Reconcile so a partial hunk splices in place instead of replacing
        // the entire file with the hunk.
        const reconciled = reconcileDiff(current, diff, { searchFrom: consumedUpTo.get(resolved) });
        if ("error" in reconciled) {
          rejected++;
          this.audit.log("agent", `Self-healing: skipped diff to ${resolved}: ${reconciled.error}`);
          continue;
        }
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(reconciled.content, "utf8"));
        // A rewrite replaces the whole file, so any offset recorded by an
        // earlier splice no longer refers to anything.
        if (reconciled.matchEnd === undefined) consumedUpTo.delete(resolved);
        else consumedUpTo.set(resolved, reconciled.matchEnd);
        applied++;
      } catch (e: any) {
        rejected++;
        this.audit.log("agent", `Self-healing: failed to apply diff to ${resolved}: ${e?.message ?? e}`);
      }
    }
    // Apply file creations
    for (const file of candidate.files) {
      const resolved = path.isAbsolute(file.path) ? file.path : path.join(cwd, file.path);
      const uri = vscode.Uri.file(resolved);
      try {
        const current = await read(uri);
        // An empty SEARCH section means "create a new file". When the file
        // already exists the model got it wrong, and writing anyway replaces
        // the whole file with a partial one — that is how a package.json lost
        // its scripts mid-repair and broke every later build.
        if (current !== undefined && opts.allowOverwrite === false) {
          rejected++;
          this.audit.log(
            "agent",
            `Self-healing: refused to overwrite existing ${resolved} with a file-creation block`
          );
          continue;
        }
        if (!snapshot.has(resolved)) snapshot.set(resolved, current);
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(file.content, "utf8"));
        applied++;
      } catch (e: any) {
        rejected++;
        this.audit.log("agent", `Self-healing: failed to write ${resolved}: ${e?.message ?? e}`);
      }
    }
    return { applied, rejected };
  }

  /** Revert a candidate fix by restoring the snapshot taken in applyFix. */
  private async revertFix(candidate: CandidateFix, _cwd: string): Promise<void> {
    const snapshot = candidate.snapshot;
    if (!snapshot) return;
    for (const [resolved, original] of snapshot) {
      const uri = vscode.Uri.file(resolved);
      try {
        if (original === undefined) {
          // File did not exist before the fix — remove it.
          await vscode.workspace.fs.delete(uri);
        } else {
          await vscode.workspace.fs.writeFile(uri, Buffer.from(original, "utf8"));
        }
      } catch {
        // best effort
      }
    }
    candidate.snapshot = undefined;
  }
}
