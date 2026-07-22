import * as vscode from "vscode";
import { ExecutionRunner } from "./executionRunner";
import { TestExecutionResult, TestCase } from "./types";
import { AuditLog } from "../orchestration/auditLog";

/**
 * TestControllerIntegration — bridges the ExecutionRunner with VS Code's
 * native TestController API.
 *
 * This gives the user a native test explorer experience:
 *   - Tests appear in VS Code's Testing sidebar
 *   - Pass/fail status with inline decorations
 *   - Click to navigate to the test source
 *   - Run/re-run individual tests or all tests
 *
 * The actual execution still goes through ExecutionRunner (child_process),
 * but the results are mirrored into the TestController for UI display.
 */
export class TestControllerIntegration implements vscode.Disposable {
  private controller: vscode.TestController;
  private itemMap = new Map<string, vscode.TestItem>();

  constructor(
    _ctx: vscode.ExtensionContext,
    private runner: ExecutionRunner,
    private audit: AuditLog
  ) {
    this.controller = vscode.tests.createTestController(
      "aiCodingOS.tests",
      "AI Coding OS Tests"
    );

    // Create a run profile for running tests
    this.controller.createRunProfile(
      "Run",
      vscode.TestRunProfileKind.Run,
      (request, token) => this.runHandler(request, token),
      true
    );

    // Refresh handler — populate the test tree
    this.controller.refreshHandler = async () => {
      await this.refreshTests();
    };

    _ctx.subscriptions.push(this.controller);
  }

  /** Refresh the test tree from the workspace. */
  async refreshTests(): Promise<void> {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) return;

    // Clear existing items
    const existingIds: string[] = [];
    this.controller.items.forEach((item) => existingIds.push(item.id));
    for (const id of existingIds) {
      this.controller.items.delete(id);
    }
    this.itemMap.clear();

    for (const folder of workspaceFolders) {
      await this.discoverTests(folder.uri.fsPath);
    }
  }

  /** Discover tests in a directory and populate the TestController. */
  private async discoverTests(_cwd: string): Promise<void> {
    try {
      const adapter = await this.runner.detectAdapter(_cwd);
      if (!adapter) return;

      // Run a quick test discovery (dry run or just list tests)
      // For now, we run the full test suite and use the results to populate
      const result = await this.runner.runTests(_cwd, {}, undefined);
      if (result.testCases) {
        this.populateTestItems(_cwd, result.testCases);
      }
    } catch (e: any) {
      this.audit.log("agent", `TestController: discovery failed: ${e?.message ?? e}`);
    }
  }

  /** Populate VS Code TestItems from parsed test cases. */
  private populateTestItems(_cwd: string, testCases: TestCase[]): void {
    for (const tc of testCases) {
      const id = tc.suite ? `${tc.suite}::${tc.name}` : tc.name;
      if (this.itemMap.has(id)) continue;

      const uri = tc.file ? vscode.Uri.file(tc.file) : undefined;
      const item = this.controller.createTestItem(id, tc.name, uri);
      this.itemMap.set(id, item);

      // Add to a parent suite item if applicable
      if (tc.suite) {
        let parent = this.itemMap.get(tc.suite);
        if (!parent) {
          parent = this.controller.createTestItem(tc.suite, tc.suite);
          this.itemMap.set(tc.suite, parent);
          this.controller.items.add(parent);
        }
        parent.children.add(item);
      } else {
        this.controller.items.add(item);
      }
    }
  }

  /** VS Code run handler — called when the user clicks "Run Tests". */
  private async runHandler(
    request: vscode.TestRunRequest,
    _token: vscode.CancellationToken
  ): Promise<void> {
    const run = this.controller.createTestRun(request, "AI Coding OS Run", false);
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders) {
      run.end();
      return;
    }

    const cwd = workspaceFolders[0].uri.fsPath;

    // Mark requested tests as enqueued
    const tests = request.include ?? Array.from(this.itemMap.values());
    for (const test of tests) {
      run.enqueued(test);
    }

    // Run the tests
    for (const test of tests) {
      run.started(test);
    }

    try {
      const result = await this.runner.runTests(
        cwd,
        {
          testFilter: tests.length === 1 ? tests[0].label : undefined,
        },
        undefined // Will use default runCommand — but we need permission
      );

      // Update test items with results
      for (const tc of result.testCases ?? []) {
        const id = tc.suite ? `${tc.suite}::${tc.name}` : tc.name;
        const item = this.itemMap.get(id);
        if (!item) continue;
        if (tc.status === "passed") {
          run.passed(item, tc.durationMs);
        } else if (tc.status === "failed") {
          const message = new vscode.TestMessage(tc.errorMessage || "Test failed");
          if (tc.file && tc.line) {
            message.location = new vscode.Location(
              vscode.Uri.file(tc.file),
              new vscode.Position(tc.line - 1, 0)
            );
          }
          run.failed(item, new vscode.TestMessage(tc.errorMessage || "Test failed"), tc.durationMs);
        } else if (tc.status === "skipped") {
          run.skipped(item);
        }
      }
    } catch (e: any) {
      for (const test of tests) {
        run.errored(test, new vscode.TestMessage(e?.message ?? String(e)));
      }
    }

    run.end();
  }

  /**
   * Update the test explorer with results from an ExecutionRunner run.
   * Called after the self-healing loop or verifier runs tests.
   */
  updateResults(cwd: string, result: TestExecutionResult): void {
    if (!result.testCases) return;
    this.populateTestItems(cwd, result.testCases);

    // Create a run to show the results
    const run = this.controller.createTestRun(
      new vscode.TestRunRequest(),
      `AI Coding OS — ${result.summary}`,
      false
    );

    for (const tc of result.testCases) {
      const id = tc.suite ? `${tc.suite}::${tc.name}` : tc.name;
      const item = this.itemMap.get(id);
      if (!item) continue;
      if (tc.status === "passed") {
        run.passed(item, tc.durationMs);
      } else if (tc.status === "failed") {
        const message = new vscode.TestMessage(tc.errorMessage || "Test failed");
        if (tc.file && tc.line) {
          message.location = new vscode.Location(
            vscode.Uri.file(tc.file),
            new vscode.Position(tc.line - 1, 0)
          );
        }
        run.failed(item, message, tc.durationMs);
      } else if (tc.status === "skipped") {
        run.skipped(item);
      }
    }

    run.end();
  }

  dispose(): void {
    this.controller.dispose();
  }
}
