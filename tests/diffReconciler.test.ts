import { strict as assert } from "assert";
import { reconcileDiff } from "../src/orchestration/diffReconciler";

const diff = (before: string, after: string) => ({
  filePath: "src/foo.ts",
  before,
  after,
  approved: true,
});

describe("reconcileDiff", () => {
  it("treats an empty before as a file creation", () => {
    const r = reconcileDiff(undefined, diff("", "const x = 1;\n"));
    assert.deepEqual(r, { content: "const x = 1;\n", mode: "create" });
  });

  it("rewrites the whole file when before matches the full content", () => {
    const current = "const x = 1;\n";
    const r = reconcileDiff(current, diff(current, "const x = 2;\n"));
    assert.deepEqual(r, { content: "const x = 2;\n", mode: "rewrite" });
  });

  it("splices a partial hunk without destroying the rest of the file", () => {
    const current = ["import a from 'a';", "", "function keep() {}", "", "const x = 1;", "", "function alsoKeep() {}"].join("\n");
    const r = reconcileDiff(current, diff("const x = 1;", "const x = 2;"));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "splice");
    assert.ok(r.content.includes("function keep() {}"));
    assert.ok(r.content.includes("function alsoKeep() {}"));
    assert.ok(r.content.includes("const x = 2;"));
    assert.ok(!r.content.includes("const x = 1;"));
  });

  it("rejects a before that does not exist in the file", () => {
    const r = reconcileDiff("const x = 1;\n", diff("const y = 9;", "const y = 10;"));
    assert.ok("error" in r);
    if (!("error" in r)) return;
    assert.match(r.error, /does not match the file/);
  });

  it("rejects an ambiguous before that appears more than once", () => {
    const current = "const x = 1;\nconst x = 1;\n";
    const r = reconcileDiff(current, diff("const x = 1;", "const x = 2;"));
    assert.ok("error" in r);
    if (!("error" in r)) return;
    assert.match(r.error, /more than once/);
  });

  it("rejects an edit to a file that does not exist", () => {
    const r = reconcileDiff(undefined, diff("const x = 1;", "const x = 2;"));
    assert.ok("error" in r);
    if (!("error" in r)) return;
    assert.match(r.error, /does not exist/);
  });

  it("matches across CRLF and LF line endings", () => {
    const current = "line one\r\nline two\r\nline three\r\n";
    const r = reconcileDiff(current, diff("line two", "line 2"));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "splice");
    assert.ok(r.content.includes("line 2"));
    assert.ok(r.content.includes("line one"));
    assert.ok(r.content.includes("line three"));
  });
});
