import { strict as assert } from "assert";
import {
  ContextSource,
  assembleContext,
  excerptAround,
  importNeighbours,
} from "../src/orchestration/contextAssembler";

function source(
  files: Record<string, string>,
  semantic: Array<{ filePath: string; score: number; line?: number }> = []
): ContextSource {
  return {
    listFiles: async () => Object.keys(files),
    readFile: async (p) => {
      if (files[p] === undefined) throw new Error("ENOENT");
      return files[p];
    },
    searchSemantic: async () => semantic,
    searchSymbols: async () => [],
  };
}

describe("importNeighbours", () => {
  const all = new Set(["src/app.ts", "src/util.ts", "src/lib/index.ts", "src/types.ts"]);

  it("resolves relative imports incl. index and .js-style specifiers", () => {
    const content = `import { a } from "./util";\nimport { b } from "./lib";\nimport { c } from "./types.js";\n`;
    assert.deepEqual(importNeighbours("src/app.ts", content, all).sort(), [
      "src/lib/index.ts",
      "src/types.ts",
      "src/util.ts",
    ]);
  });

  it("ignores package imports and unknown files", () => {
    const content = `import express from "express";\nimport { x } from "./missing";\n`;
    assert.deepEqual(importNeighbours("src/app.ts", content, all), []);
  });

  it("resolves ../ traversal", () => {
    const content = `import { t } from "../types";\n`;
    assert.deepEqual(importNeighbours("src/lib/index.ts", content, all), ["src/types.ts"]);
  });
});

describe("excerptAround", () => {
  const content = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");

  it("returns a window containing the target line", () => {
    const ex = excerptAround(content, 100);
    assert.ok(ex.startLine <= 100 && ex.endLine >= 100);
    assert.ok(ex.text.includes("line 100"));
  });

  it("clamps at file boundaries", () => {
    const start = excerptAround(content, 1);
    assert.equal(start.startLine, 1);
    const end = excerptAround(content, 200);
    assert.ok(end.endLine <= 200);
  });

  it("snaps to a nearby blank line when one exists", () => {
    const withBlank = ["a", "b", "", "function target() {", "  body();", "}", "", "z"].join("\n");
    const ex = excerptAround(withBlank, 5, 4);
    // Must not start mid-function when the blank line above is within reach.
    assert.ok(ex.text.includes("function target()"));
  });
});

describe("assembleContext — excerpts and neighbours", () => {
  it("includes an excerpt of a file too large for the per-file cap", async () => {
    const big =
      Array.from({ length: 300 }, (_, i) =>
        i === 150 ? "function theRelevantOne() { return 42; }" : `// filler line ${i}`
      ).join("\n") + "\n" + "x".repeat(20000);
    const res = await assembleContext({
      prompt: "the relevant one",
      root: "/r",
      budgetTokens: 3000,
      source: source({ "big.ts": big }, [{ filePath: "big.ts", score: 0.9, line: 151 }]),
    });
    assert.ok(res.includedFiles.includes("big.ts"));
    assert.ok(res.text.includes("excerpt"));
    assert.ok(res.text.includes("theRelevantOne"));
    assert.ok(!res.text.includes("x".repeat(1000)), "the whole file must not be included");
  });

  it("still skips an oversized file when the index gave no line", async () => {
    const big = "y".repeat(40000);
    const res = await assembleContext({
      prompt: "anything",
      root: "/r",
      budgetTokens: 3000,
      source: source({ "big.ts": big }, [{ filePath: "big.ts", score: 0.9 }]),
    });
    assert.ok(!res.includedFiles.includes("big.ts"));
    assert.ok(res.omittedFiles.includes("big.ts"));
  });

  it("pulls in the import neighbours of the top semantic hit", async () => {
    const files = {
      "src/hit.ts": `import { Shape } from "./types";\nexport function useShape(s: Shape) { return s; }\n`,
      "src/types.ts": "export interface Shape { kind: string }\n",
      "src/unrelated.ts": "export const nothing = 0;\n",
    };
    const res = await assembleContext({
      prompt: "use shape",
      root: "/r",
      budgetTokens: 4000,
      source: source(files, [{ filePath: "src/hit.ts", score: 0.9, line: 2 }]),
    });
    const hitAt = res.includedFiles.indexOf("src/hit.ts");
    const typesAt = res.includedFiles.indexOf("src/types.ts");
    const unrelatedAt = res.includedFiles.indexOf("src/unrelated.ts");
    assert.ok(hitAt >= 0);
    assert.ok(typesAt >= 0, "the imported types file should be included");
    // The neighbour outranks a cold file even though neither matched.
    if (unrelatedAt >= 0) assert.ok(typesAt < unrelatedAt);
  });
});
