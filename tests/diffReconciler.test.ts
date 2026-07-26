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

  it("calls an empty-before write over an existing file a rewrite, not a create", () => {
    const r = reconcileDiff('{"scripts":{"build":"tsc"}}\n', diff("", '{"name":"x"}\n'));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "rewrite");
  });

  it("still creates when the existing file is empty", () => {
    const r = reconcileDiff("   \n", diff("", "const x = 1;\n"));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "create");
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
    assert.match(r.error, /appears 2 times/);
    assert.match(r.error, /include more surrounding lines/);
  });

  it("ignores mid-line coincidences when a whole-line match is unique", () => {
    // "  }" also occurs inside "  })" and "  };", but only one line IS "  }".
    const current = ["fn(() => {", "  })", "if (a) {", "  }", "const o = {", "  };"].join("\n");
    const r = reconcileDiff(current, diff("  }", "  } // done"));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "splice");
    assert.ok(r.content.includes("  } // done"));
    assert.ok(r.content.includes("  })"));
    assert.ok(r.content.includes("  };"));
  });

  it("still rejects when several whole-line matches remain", () => {
    const current = ["if (a) {", "  }", "if (b) {", "  }"].join("\n");
    const r = reconcileDiff(current, diff("  }", "  } // done"));
    assert.ok("error" in r);
  });

  it("reports where the next block should start searching", () => {
    const current = "alpha\nbeta\ngamma\n";
    const r = reconcileDiff(current, diff("beta", "BETA"));
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.matchEnd, current.indexOf("beta") + "BETA".length);
  });

  it("uses the previous block's position to disambiguate repeated text", () => {
    // A README with the same fenced command in two sections.
    const current = [
      "## Development",
      "```bash",
      "npm run dev",
      "```",
      "## Production",
      "```bash",
      "npm run dev",
      "```",
    ].join("\n");
    const before = "```bash\nnpm run dev\n```";
    const second = current.lastIndexOf(before);

    const r = reconcileDiff(current, diff(before, "```bash\nnpm start\n```"), { searchFrom: second });
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "splice");
    // The Development section is untouched; only the second one changed.
    assert.ok(r.content.startsWith("## Development\n```bash\nnpm run dev\n```"));
    assert.ok(r.content.includes("npm start"));
  });

  it("ignores searchFrom when it would rule out the only match", () => {
    const current = "alpha\nbeta\ngamma\n";
    const r = reconcileDiff(current, diff("beta", "BETA"), { searchFrom: 999 });
    assert.ok("content" in r);
    if (!("content" in r)) return;
    assert.equal(r.mode, "splice");
  });

  it("still rejects an ambiguous block when searchFrom cannot narrow it", () => {
    const current = "const x = 1;\nconst x = 1;\nconst x = 1;\n";
    const r = reconcileDiff(current, diff("const x = 1;", "const x = 2;"), { searchFrom: 0 });
    assert.ok("error" in r);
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
