import * as vscode from "vscode";
import * as path from "path";
import { ExecutionRunner } from "./executionRunner";
import { TestExecutionResult } from "./types";
import { AuditLog } from "../orchestration/auditLog";
import { LlmClientFactory } from "../llm/llmClient";
import { ModelRouter } from "../llm/modelRouter";
import { Guardrails } from "../orchestration/guardrails";
import { reconcileDiff } from "../orchestration/diffReconciler";
import { parseEditBlocks, toDiffEntries, toFileCreations } from "../orchestration/editBlocks";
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

      // Apply and test candidates one at a time. They must NOT run in
      // parallel: every candidate writes into the same working directory, so
      // concurrent apply/test/revert cycles overwrite each other and the test
      // results become meaningless. Stop as soon as one passes.
      onProgress?.("healing", `Round ${round + 1}: testing ${candidates.length} candidates…`);
      const testedCandidates: CandidateFix[] = [];
      for (const candidate of candidates) {
        try {
          await this.applyFix(candidate, cwd);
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
- The SEARCH section MUST match the current file content verbatim, and must
  appear exactly once in that file. Keep it as small as possible.
- Leave SEARCH empty to create a new file.
- Write the markers exactly: "<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE".
- Do NOT escape anything. Write code exactly as it should appear on disk.`;

    try {
      const text = await client.complete(prompt, modelConfig);
      return this.parseCandidates(text);
    } catch (e: any) {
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

  /** Apply a candidate fix to disk, snapshotting each file first so it can be reverted. */
  private async applyFix(candidate: CandidateFix, cwd: string): Promise<void> {
    const snapshot = new Map<string, string | undefined>();
    candidate.snapshot = snapshot;

    const read = async (uri: vscode.Uri): Promise<string | undefined> => {
      try {
        return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
      } catch {
        return undefined;
      }
    };

    // Apply diffs
    for (const diff of candidate.diffs) {
      const resolved = path.isAbsolute(diff.filePath) ? diff.filePath : path.join(cwd, diff.filePath);
      const uri = vscode.Uri.file(resolved);
      try {
        const current = await read(uri);
        if (!snapshot.has(resolved)) snapshot.set(resolved, current);
        // Reconcile so a partial hunk splices in place instead of replacing
        // the entire file with the hunk.
        const reconciled = reconcileDiff(current, diff);
        if ("error" in reconciled) {
          this.audit.log("agent", `Self-healing: skipped diff to ${resolved}: ${reconciled.error}`);
          continue;
        }
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(reconciled.content, "utf8"));
      } catch (e: any) {
        this.audit.log("agent", `Self-healing: failed to apply diff to ${resolved}: ${e?.message ?? e}`);
      }
    }
    // Apply file creations
    for (const file of candidate.files) {
      const resolved = path.isAbsolute(file.path) ? file.path : path.join(cwd, file.path);
      const uri = vscode.Uri.file(resolved);
      try {
        if (!snapshot.has(resolved)) snapshot.set(resolved, await read(uri));
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
        await vscode.workspace.fs.writeFile(uri, Buffer.from(file.content, "utf8"));
      } catch (e: any) {
        this.audit.log("agent", `Self-healing: failed to write ${resolved}: ${e?.message ?? e}`);
      }
    }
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
