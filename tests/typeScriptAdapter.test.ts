import { strict as assert } from "assert";
import { TypeScriptAdapter } from "../src/execution/typeScriptAdapter";

const adapter = new TypeScriptAdapter();

/** What `tsx --test` prints for a passing suite. */
const nodePassing = [
  "> stack-overflow-qa-server@1.0.0 test",
  "> tsx --test test/**/*.test.ts",
  "",
  "✔ API completes question and answer CRUD (68.105ms)",
  "✔ API maps invalid request bodies to validation responses (9.729ms)",
  "✔ API returns not-found responses for missing questions (5.774ms)",
  "ℹ tests 3",
  "ℹ suites 0",
  "ℹ pass 3",
  "ℹ fail 0",
  "ℹ cancelled 0",
  "ℹ skipped 0",
  "ℹ todo 0",
  "ℹ duration_ms 319.9098",
].join("\n");

const nodeFailing = [
  "✔ API completes question and answer CRUD (68.105ms)",
  "✖ API returns not-found responses for missing questions (5.774ms)",
  "ℹ tests 2",
  "ℹ pass 1",
  "ℹ fail 1",
  "ℹ skipped 0",
].join("\n");

const nodeTap = ["# tests 4", "# pass 2", "# fail 1", "# skipped 1"].join("\n");

describe("TypeScriptAdapter.parseExecutionResult (node:test text output)", () => {
  it("reads the tally instead of counting words", () => {
    const r = adapter.parseExecutionResult(nodePassing, "", 0, 320);
    assert.equal(r.status, "passed");
    assert.equal(r.passedTests, 3);
    assert.equal(r.failedTests, 0);
  });

  it("reports real failures as failed, not as a broken test command", () => {
    // Counting words gave failedTests 0, which the verifier reads as
    // "the harness is unhappy" and refuses to start self-healing.
    const r = adapter.parseExecutionResult(nodeFailing, "", 1, 100);
    assert.equal(r.status, "failed");
    assert.equal(r.passedTests, 1);
    assert.equal(r.failedTests, 1);
  });

  it("understands the TAP form of the summary", () => {
    const r = adapter.parseExecutionResult(nodeTap, "", 1, 100);
    assert.equal(r.status, "failed");
    assert.equal(r.passedTests, 2);
    assert.equal(r.failedTests, 1);
    assert.equal(r.skippedTests, 1);
  });

  it("still trusts the exit code when there is no tally to read", () => {
    const r = adapter.parseExecutionResult("Ran everything, 0 failed\n", "", 0, 10);
    assert.equal(r.status, "passed");
  });

  it("prefers vitest JSON when it is present", () => {
    const vitestJson = JSON.stringify({
      testResults: [
        {
          name: "src/App.test.tsx",
          assertionResults: [
            { fullName: "renders", status: "passed" },
            { fullName: "explodes", status: "failed", failureMessages: ["Error: boom\n    at src/App.tsx:3"] },
          ],
        },
      ],
    });
    const r = adapter.parseExecutionResult(vitestJson, "", 1, 50);
    assert.equal(r.status, "failed");
    assert.equal(r.passedTests, 1);
    assert.equal(r.failedTests, 1);
  });
});
