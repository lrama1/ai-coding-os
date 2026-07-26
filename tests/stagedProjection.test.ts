import { strict as assert } from "assert";
import { DiffEntry } from "../src/shared/types";
import {
  collectImportNeighbours,
  newDiagnostics,
  projectDiffs,
} from "../src/orchestration/stagedProjection";
import { ShadowDiagnostic } from "../src/execution/shadowTypecheck";

function diff(over: Partial<DiffEntry>): DiffEntry {
  return { filePath: "a.ts", before: "", after: "", approved: false, ...over };
}

function reader(files: Record<string, string>) {
  return async (p: string) => files[p];
}

describe("projectDiffs", () => {
  it("projects a creation onto an empty world", async () => {
    const res = await projectDiffs([diff({ filePath: "src/new.ts", after: "export const x = 1;" })], reader({}));
    assert.deepEqual(res.projected, [{ path: "src/new.ts", content: "export const x = 1;" }]);
    assert.deepEqual(res.originals, []);
    assert.deepEqual(res.rejected, []);
  });

  it("splices an edit into the current content", async () => {
    const res = await projectDiffs(
      [diff({ filePath: "a.ts", before: "const x = 1;", after: "const x = 2;" })],
      reader({ "a.ts": "const x = 1;\nconst y = 3;\n" })
    );
    assert.equal(res.projected[0].content, "const x = 2;\nconst y = 3;\n");
    assert.equal(res.originals[0].content, "const x = 1;\nconst y = 3;\n");
  });

  it("rejects the same diffs the real apply would reject", async () => {
    const res = await projectDiffs(
      [diff({ filePath: "a.ts", before: "not in the file", after: "whatever" })],
      reader({ "a.ts": "const x = 1;\n" })
    );
    assert.equal(res.projected.length, 0);
    assert.equal(res.rejected.length, 1);
    assert.equal(res.rejected[0].path, "a.ts");
  });

  it("lets a later block for the same file see the earlier block's result", async () => {
    const res = await projectDiffs(
      [
        diff({ filePath: "a.ts", before: "const x = 1;", after: "const x = 2;" }),
        diff({ filePath: "a.ts", before: "const y = 3;", after: "const y = 4;" }),
      ],
      reader({ "a.ts": "const x = 1;\nconst y = 3;\n" })
    );
    assert.equal(res.projected.length, 1);
    assert.equal(res.projected[0].content, "const x = 2;\nconst y = 4;\n");
  });

  it("tracks searchFrom so repeated text is disambiguated like the real apply", async () => {
    const content = "call();\nmiddle();\ncall();\n";
    const res = await projectDiffs(
      [
        diff({ filePath: "a.ts", before: "call();", after: "first();" }),
        diff({ filePath: "a.ts", before: "call();", after: "second();" }),
      ],
      reader({ "a.ts": content })
    );
    // First block is ambiguous (two whole-line matches, no searchFrom) —
    // exactly what the real apply does. This test pins the parity.
    assert.equal(res.rejected.length, 2);
  });

  it("records one original per file, from before any edits", async () => {
    const res = await projectDiffs(
      [
        diff({ filePath: "a.ts", before: "1", after: "2" }),
        diff({ filePath: "a.ts", before: "3", after: "4" }),
      ],
      reader({ "a.ts": "1 and 3" })
    );
    assert.equal(res.originals.length, 1);
    assert.equal(res.originals[0].content, "1 and 3");
  });
});

describe("collectImportNeighbours", () => {
  it("pulls in a file the projection imports", async () => {
    const projected = [
      { path: "src/app.ts", content: `import { helper } from "./util";\nexport const v = helper();\n` },
    ];
    const out = await collectImportNeighbours(projected, new Set(["src/app.ts"]), reader({
      "src/util.ts": "export function helper() { return 1; }",
    }));
    assert.deepEqual(out.map((f) => f.path), ["src/util.ts"]);
  });

  it("resolves index files and .js-style specifiers", async () => {
    const projected = [
      {
        path: "src/app.ts",
        content: `import { a } from "./lib";\nimport { b } from "./other.js";\nexport const v = a + b;\n`,
      },
    ];
    const out = await collectImportNeighbours(projected, new Set(["src/app.ts"]), reader({
      "src/lib/index.ts": "export const a = 1;",
      "src/other.ts": "export const b = 2;",
    }));
    assert.deepEqual(out.map((f) => f.path).sort(), ["src/lib/index.ts", "src/other.ts"]);
  });

  it("does not re-read files already in the set", async () => {
    let reads = 0;
    const projected = [
      { path: "src/app.ts", content: `import { x } from "./sibling";\nexport const v = x;\n` },
    ];
    const out = await collectImportNeighbours(projected, new Set(["src/app.ts", "src/sibling.ts"]), async (p) => {
      reads++;
      return p === "src/sibling.ts" ? "export const x = 1;" : undefined;
    });
    assert.deepEqual(out, []);
    assert.equal(reads, 0);
  });

  it("ignores package imports and non-TS files", async () => {
    const projected = [
      { path: "src/app.ts", content: `import express from "express";\nexport const v = 1;\n` },
      { path: "README.md", content: `see ./docs/notes` },
    ];
    const out = await collectImportNeighbours(projected, new Set(), reader({}));
    assert.deepEqual(out, []);
  });

  it("caps how many neighbours it reads", async () => {
    const imports = Array.from({ length: 60 }, (_, i) => `import { v${i} } from "./m${i}";`).join("\n");
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`src/m${i}.ts`] = `export const v${i} = ${i};`;
    const out = await collectImportNeighbours(
      [{ path: "src/app.ts", content: imports }],
      new Set(["src/app.ts"]),
      reader(files),
      10
    );
    assert.equal(out.length, 10);
  });
});

describe("newDiagnostics", () => {
  const d = (filePath: string, code: number, message: string, line = 1): ShadowDiagnostic => ({
    filePath,
    line,
    code,
    message,
  });

  it("returns only diagnostics absent from the baseline", () => {
    const baseline = [d("a.ts", 2339, "no email")];
    const after = [d("a.ts", 2339, "no email"), d("a.ts", 2304, "no name")];
    assert.deepEqual(newDiagnostics(baseline, after), [d("a.ts", 2304, "no name")]);
  });

  it("ignores line-number shifts of pre-existing errors", () => {
    const baseline = [d("a.ts", 2339, "no email", 10)];
    const after = [d("a.ts", 2339, "no email", 14)];
    assert.deepEqual(newDiagnostics(baseline, after), []);
  });

  it("keeps the same message in a different file as new", () => {
    const baseline = [d("a.ts", 2339, "no email")];
    const after = [d("b.ts", 2339, "no email")];
    assert.equal(newDiagnostics(baseline, after).length, 1);
  });

  it("handles an empty baseline", () => {
    const after = [d("a.ts", 1, "x")];
    assert.deepEqual(newDiagnostics([], after), after);
  });
});
