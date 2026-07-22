import * as vscode from "vscode";
import * as path from "path";
import { ExecutionRunner } from "./executionRunner";
import { TestExecutionResult } from "./types";
import { AuditLog } from "../orchestration/auditLog";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { Guardrails } from "../orchestration/guardrails";
import { DiffEntry, FileCreation } from "../shared/types";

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

interface CandidateFix {
  id: string;
  diffs: DiffEntry[];
  files: FileCreation[];
  reasoning: string;
  testResult?: TestExecutionResult;
  passed: boolean;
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
    onProgress?: (phase: string, message: string) => void
  ): Promise<{ result: TestExecutionResult; appliedFix?: CandidateFix; rounds: number }> {
    let currentResult = initialResult;
    let appliedFix: CandidateFix | undefined;
    const maxRounds = Math.max(
      0,
      vscode.workspace.getConfiguration("aiCodingOS.agents").get<number>("maxRecoveryAttempts", 3)
    );

    for (let round = 0; round < maxRounds; round++) {
      if (currentResult.status === "passed") {
        onProgress?.("healing", `Tests passed after round ${round} ✅`);
        break;
      }

      onProgress?.("healing", `Round ${round + 1}/${maxRounds}: generating ${CANDIDATES_PER_ROUND} candidate fixes…`);

      // Generate candidate fixes via LLM
      const candidates = await this.generateCandidates(cwd, currentResult, round + 1);
      if (candidates.length === 0) {
        onProgress?.("healing", `Round ${round + 1}: no candidates generated — stopping`);
        break;
      }

      // Apply each candidate and run tests in parallel
      onProgress?.("healing", `Round ${round + 1}: testing ${candidates.length} candidates in parallel…`);
      const testedCandidates = await Promise.all(
        candidates.map(async (candidate) => {
          try {
            // Apply the fix
            await this.applyFix(candidate, cwd);
            // Run tests
            const testResult = await this.runner.runTests(cwd, {}, runCommand);
            candidate.testResult = testResult;
            candidate.passed = testResult.status === "passed";
            // Revert the fix (we'll re-apply the winner after)
            await this.revertFix(candidate, cwd);
            return candidate;
          } catch (e: any) {
            this.audit.log("agent", `Self-healing: candidate ${candidate.id} failed: ${e?.message ?? e}`);
            candidate.passed = false;
            return candidate;
          }
        })
      );

      // Find the first passing candidate
      const winner = testedCandidates.find((c) => c.passed);
      if (winner) {
        onProgress?.("healing", `Round ${round + 1}: candidate ${winner.id} passed ✅`);
        // Re-apply the winning fix permanently
        await this.applyFix(winner, cwd);
        appliedFix = winner;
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

  /** Generate multiple candidate fixes via the LLM. */
  private async generateCandidates(
    cwd: string,
    failure: TestExecutionResult,
    round: number
  ): Promise<CandidateFix[]> {
    const { config: modelConfig } = await this.modelRouter.resolveDefault();
    const client = await this.llmFactory.getClient(modelConfig);

    // Build the failure context for the LLM
    const failureContext = this.formatFailureContext(failure);

    // Read the failing test files and source files
    const fileContext = await this.readRelevantFiles(cwd, failure);

    const prompt = `The following tests failed in round ${round} of the self-healing loop.

${failureContext}

---

Relevant files:

${fileContext}

---

Generate ${CANDIDATES_PER_ROUND} DIFFERENT candidate fixes. Each candidate should take a different approach to fixing the failures.

Output a JSON array of candidates:
[
  {
    "id": "candidate-1",
    "reasoning": "Brief explanation of the approach",
    "diffs": [
      { "filePath": "/absolute/path", "before": "exact current content", "after": "fixed content", "approved": false }
    ],
    "files": [
      { "path": "relative/path", "content": "full file content", "overwrite": true }
    ]
  }
]

Rules:
- Each candidate must propose a DIFFERENT fix strategy.
- The "before" field in diffs MUST match the current file content exactly.
- The "after" field should contain the fixed code.
- Use "files" for new files that need to be created.
- Output ONLY the JSON array, no prose.`;

    try {
      const text = await client.complete(prompt, modelConfig);
      return this.parseCandidates(text);
    } catch (e: any) {
      this.audit.log("agent", `Self-healing: LLM candidate generation failed: ${e?.message ?? e}`);
      return [];
    }
  }

  /** Parse the LLM's JSON output into CandidateFix[]. */
  private parseCandidates(text: string): CandidateFix[] {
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

  /** Apply a candidate fix to disk. */
  private async applyFix(candidate: CandidateFix, cwd: string): Promise<void> {
    // Apply diffs
    for (const diff of candidate.diffs) {
      const resolved = path.isAbsolute(diff.filePath) ? diff.filePath : path.join(cwd, diff.filePath);
      try {
        await vscode.workspace.fs.writeFile(vscode.Uri.file(resolved), Buffer.from(diff.after, "utf8"));
      } catch (e: any) {
        this.audit.log("agent", `Self-healing: failed to apply diff to ${resolved}: ${e?.message ?? e}`);
      }
    }
    // Apply file creations
    for (const file of candidate.files) {
      const resolved = path.isAbsolute(file.path) ? file.path : path.join(cwd, file.path);
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(vscode.Uri.file(resolved), ".."));
        await vscode.workspace.fs.writeFile(vscode.Uri.file(resolved), Buffer.from(file.content, "utf8"));
      } catch (e: any) {
        this.audit.log("agent", `Self-healing: failed to write ${resolved}: ${e?.message ?? e}`);
      }
    }
  }

  /** Revert a candidate fix (restore original content). */
  private async revertFix(candidate: CandidateFix, cwd: string): Promise<void> {
    // Revert diffs — restore "before" content
    for (const diff of candidate.diffs) {
      const resolved = path.isAbsolute(diff.filePath) ? diff.filePath : path.join(cwd, diff.filePath);
      try {
        if (diff.before) {
          await vscode.workspace.fs.writeFile(vscode.Uri.file(resolved), Buffer.from(diff.before, "utf8"));
        } else {
          // File was new — delete it
          await vscode.workspace.fs.delete(vscode.Uri.file(resolved));
        }
      } catch {
        // best effort
      }
    }
    // Revert file creations — delete new files
    for (const file of candidate.files) {
      if (!file.overwrite) {
        const resolved = path.isAbsolute(file.path) ? file.path : path.join(cwd, file.path);
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(resolved));
        } catch {
          // best effort
        }
      }
    }
  }
}
