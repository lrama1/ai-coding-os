import { strict as assert } from "assert";
import {
  CodeDiagnostic,
  buildDiagnosticsReport,
  buildRepairPrompt,
  filterRepairable,
  missingDependencyName,
} from "../src/execution/diagnosticsReport";

function diag(overrides: Partial<CodeDiagnostic> = {}): CodeDiagnostic {
  return {
    filePath: "src/a.ts",
    line: 1,
    column: 1,
    severity: "error",
    message: "Type 'string' is not assignable to type 'number'.",
    source: "ts",
    code: "2322",
    ...overrides,
  };
}

describe("diagnosticsReport", () => {
  describe("missingDependencyName", () => {
    it("detects a bare package specifier", () => {
      const d = diag({ message: "Cannot find module 'react' or its corresponding type declarations." });
      assert.equal(missingDependencyName(d), "react");
    });

    it("keeps the scope for scoped packages", () => {
      assert.equal(missingDependencyName(diag({ message: "Cannot find module '@types/node/fs'." })), "@types/node");
    });

    it("strips subpaths from deep imports", () => {
      assert.equal(missingDependencyName(diag({ message: "Cannot find module 'lodash/debounce'." })), "lodash");
    });

    it("does not treat a broken relative import as a missing package", () => {
      assert.equal(missingDependencyName(diag({ message: "Cannot find module './helpers/nope'." })), undefined);
    });

    it("returns undefined for unrelated errors", () => {
      assert.equal(missingDependencyName(diag()), undefined);
    });

    it("detects a missing Python module", () => {
      assert.equal(
        missingDependencyName(diag({ message: "ModuleNotFoundError: No module named 'requests'" })),
        "requests"
      );
    });

    it("reduces a Python submodule to its package", () => {
      assert.equal(
        missingDependencyName(diag({ message: "No module named 'sqlalchemy.orm'" })),
        "sqlalchemy"
      );
    });

    it("detects a missing mypy stub", () => {
      assert.equal(
        missingDependencyName(
          diag({ message: 'Cannot find implementation or library stub for module named "yaml"' })
        ),
        "yaml"
      );
    });

    it("keeps a Go import path whole", () => {
      // Go modules are domain-qualified; the first path segment is not the module.
      assert.equal(
        missingDependencyName(
          diag({ message: "no required module provides package github.com/gin-gonic/gin" })
        ),
        "github.com/gin-gonic/gin"
      );
    });

    it("detects a missing Rust crate", () => {
      assert.equal(
        missingDependencyName(
          diag({ message: "failed to resolve: use of undeclared crate or module `serde`" })
        ),
        "serde"
      );
    });
  });

  describe("filterRepairable", () => {
    it("drops warnings", () => {
      const { repairable } = filterRepairable([diag(), diag({ severity: "warning", line: 5 })]);
      assert.equal(repairable.length, 1);
      assert.equal(repairable[0].line, 1);
    });

    it("separates uninstalled packages from real errors", () => {
      const { repairable, missingDependencies } = filterRepairable([
        diag(),
        diag({ line: 2, message: "Cannot find module 'react'." }),
        diag({ line: 3, message: "Cannot find module 'express'." }),
      ]);
      assert.equal(repairable.length, 1);
      assert.deepEqual(missingDependencies, ["express", "react"]);
    });

    it("keeps a broken relative import as repairable", () => {
      const { repairable, missingDependencies } = filterRepairable([
        diag({ message: "Cannot find module './missing'." }),
      ]);
      assert.equal(repairable.length, 1);
      assert.deepEqual(missingDependencies, []);
    });

    it("deduplicates identical diagnostics", () => {
      const { repairable } = filterRepairable([diag(), diag(), diag()]);
      assert.equal(repairable.length, 1);
    });

    it("keeps the same message reported at different positions", () => {
      const { repairable } = filterRepairable([diag(), diag({ line: 9 })]);
      assert.equal(repairable.length, 2);
    });
  });

  describe("buildDiagnosticsReport", () => {
    it("returns empty text when there is nothing to repair", () => {
      const report = buildDiagnosticsReport([diag({ severity: "warning" })]);
      assert.equal(report.text, "");
      assert.equal(report.totalErrors, 0);
      assert.equal(report.truncated, false);
    });

    it("groups diagnostics under a file heading", () => {
      const report = buildDiagnosticsReport([
        diag({ filePath: "src/a.ts", line: 3 }),
        diag({ filePath: "src/b.ts", line: 7 }),
      ]);
      assert.ok(report.text.includes("### src/a.ts"));
      assert.ok(report.text.includes("### src/b.ts"));
      assert.ok(report.text.includes("line 3"));
      assert.ok(report.text.includes("line 7"));
      assert.equal(report.totalErrors, 2);
    });

    it("includes source and code labels", () => {
      assert.ok(buildDiagnosticsReport([diag({ source: "ts", code: "2322" })]).text.includes("(ts 2322)"));
    });

    it("sorts diagnostics within a file by position", () => {
      const report = buildDiagnosticsReport([diag({ line: 20 }), diag({ line: 4 }), diag({ line: 4, column: 2 })]);
      assert.deepEqual(
        report.included.map((d) => `${d.line}:${d.column}`),
        ["4:1", "4:2", "20:1"]
      );
    });

    it("caps diagnostics per file and says how many were hidden", () => {
      const many = Array.from({ length: 15 }, (_, i) => diag({ line: i + 1 }));
      const report = buildDiagnosticsReport(many, { maxPerFile: 3 });
      assert.equal(report.included.length, 3);
      assert.ok(report.text.includes("…and 12 more error(s) in this file"));
      assert.equal(report.truncated, true);
      assert.equal(report.totalErrors, 15);
    });

    it("caps the total across files", () => {
      const report = buildDiagnosticsReport(
        [
          diag({ filePath: "src/a.ts", line: 1 }),
          diag({ filePath: "src/a.ts", line: 2 }),
          diag({ filePath: "src/b.ts", line: 1 }),
        ],
        { maxItems: 2 }
      );
      assert.equal(report.included.length, 2);
      assert.ok(report.text.includes("showing 2"));
      assert.ok(!report.text.includes("### src/b.ts"));
    });

    it("tells the agent not to rewrite imports for uninstalled packages", () => {
      const report = buildDiagnosticsReport([diag(), diag({ line: 2, message: "Cannot find module 'react'." })]);
      assert.deepEqual(report.missingDependencies, ["react"]);
      assert.ok(report.text.includes("`react`"));
      assert.ok(report.text.includes("do not rewrite those imports"));
    });

    it("omits the dependency note when every import resolves", () => {
      assert.ok(!buildDiagnosticsReport([diag()]).text.includes("do not rewrite those imports"));
    });

    it("uses a singular heading for one error", () => {
      assert.ok(buildDiagnosticsReport([diag()]).text.includes("(1 error)"));
    });
  });

  describe("buildRepairPrompt", () => {
    it("embeds the report and the original request", () => {
      const report = buildDiagnosticsReport([diag()]);
      const prompt = buildRepairPrompt(report, "Add a health check endpoint");
      assert.ok(prompt.includes(report.text));
      assert.ok(prompt.includes("Add a health check endpoint"));
    });

    it("constrains the agent to a minimal fix", () => {
      const prompt = buildRepairPrompt(buildDiagnosticsReport([diag()]), "anything");
      assert.ok(prompt.includes("Change as little as possible"));
      assert.ok(prompt.includes("do not restart it"));
    });
  });
});
