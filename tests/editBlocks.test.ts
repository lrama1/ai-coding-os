import { strict as assert } from "assert";
import {
  buildFormatCorrection,
  diagnoseEditBlocks,
  findEditBlockMarkerLine,
  parseEditBlocks,
  summarizeEditBlocks,
  toDiffEntries,
  toFileCreations,
} from "../src/orchestration/editBlocks";

describe("parseEditBlocks", () => {
  it("parses an edit block into a search/replace pair", () => {
    const text = [
      "Here is the change:",
      "",
      "FILE: src/foo.ts",
      "<<<<<<< SEARCH",
      "const x = 1;",
      "=======",
      "const x = 2;",
      ">>>>>>> REPLACE",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 1);
    assert.deepEqual(blocks[0], {
      filePath: "src/foo.ts",
      search: "const x = 1;",
      replace: "const x = 2;",
    });
  });

  it("treats an empty SEARCH section as a file creation", () => {
    const text = ["FILE: src/new.ts", "<<<<<<< SEARCH", "=======", "export const a = 1;", ">>>>>>> REPLACE"].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks[0].search, "");
    assert.equal(blocks[0].replace, "export const a = 1;");
    assert.deepEqual(toFileCreations(blocks), [
      { path: "src/new.ts", content: "export const a = 1;", overwrite: false },
    ]);
  });

  it("parses multiple blocks across different files", () => {
    const text = [
      "FILE: a.ts",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "A",
      ">>>>>>> REPLACE",
      "",
      "some prose in between",
      "",
      "FILE: b.ts",
      "<<<<<<< SEARCH",
      "b",
      "=======",
      "B",
      ">>>>>>> REPLACE",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks.map((b) => b.filePath), ["a.ts", "b.ts"]);
  });

  it("keeps completed blocks when the response is truncated mid-block", () => {
    const text = [
      "FILE: a.ts",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "A",
      ">>>>>>> REPLACE",
      "",
      "FILE: b.ts",
      "<<<<<<< SEARCH",
      "b",
      "=======",
      "B was cut off here",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].filePath, "a.ts");
  });

  it("preserves indentation and internal blank lines", () => {
    const text = [
      "FILE: src/foo.ts",
      "<<<<<<< SEARCH",
      "  if (x) {",
      "    return 1;",
      "  }",
      "=======",
      "  if (x) {",
      "",
      "    return 2;",
      "  }",
      ">>>>>>> REPLACE",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks[0].search, "  if (x) {\n    return 1;\n  }");
    assert.equal(blocks[0].replace, "  if (x) {\n\n    return 2;\n  }");
  });

  it("does not require escaping of quotes, braces or backslashes", () => {
    const content = 'const re = /a\\n"b"/;\nconst obj = { "k": `v${x}` };';
    const text = ["FILE: src/foo.ts", "<<<<<<< SEARCH", "=======", content, ">>>>>>> REPLACE"].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks[0].replace, content);
  });

  it("tolerates surrounding code fences and decorated paths", () => {
    const text = [
      "```",
      "FILE: `src/foo.ts`",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "A",
      ">>>>>>> REPLACE",
      "```",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].filePath, "src/foo.ts");
  });

  it("accepts the path on the SEARCH marker line", () => {
    const text = ["<<<<<<< SEARCH src/foo.ts", "a", "=======", "A", ">>>>>>> REPLACE"].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].filePath, "src/foo.ts");
  });

  it("discards a block whose divider is missing", () => {
    const text = ["FILE: a.ts", "<<<<<<< SEARCH", "a", ">>>>>>> REPLACE"].join("\n");
    assert.deepEqual(parseEditBlocks(text), []);
  });

  it("returns nothing for prose with no blocks", () => {
    assert.deepEqual(parseEditBlocks("I could not find the file you mentioned."), []);
  });

  it("converts blocks to diff entries", () => {
    const blocks = parseEditBlocks(
      ["FILE: a.ts", "<<<<<<< SEARCH", "a", "=======", "A", ">>>>>>> REPLACE"].join("\n")
    );
    assert.deepEqual(toDiffEntries(blocks), [
      { filePath: "a.ts", before: "a", after: "A", approved: false },
    ]);
  });

  it("excludes non-creation blocks from file creations", () => {
    const blocks = parseEditBlocks(
      [
        "FILE: a.ts",
        "<<<<<<< SEARCH",
        "a",
        "=======",
        "A",
        ">>>>>>> REPLACE",
        "FILE: b.ts",
        "<<<<<<< SEARCH",
        "=======",
        "B",
        ">>>>>>> REPLACE",
      ].join("\n")
    );
    assert.deepEqual(toFileCreations(blocks), [{ path: "b.ts", content: "B", overwrite: false }]);
  });

  // Regression (spongebob-expert2, 2026-08): a repair answer echoed the
  // divider inside its own REPLACE section. The parser has to accept the
  // line as content — only ">>>>>>> REPLACE" closes a block — so detection
  // lives downstream in findEditBlockMarkerLine.
  it("captures a stray divider echoed inside the REPLACE section", () => {
    const text = [
      "FILE: server/pyproject.toml",
      "<<<<<<< SEARCH",
      "select = [\"E\", \"F\", \"I\", \"UP\", \"B\"]",
      "=======",
      "select = [\"E\", \"F\", \"I\", \"UP\", \"B\"]",
      "=======",
      ">>>>>>> REPLACE",
    ].join("\n");
    const blocks = parseEditBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].replace, 'select = ["E", "F", "I", "UP", "B"]\n=======');
    assert.equal(findEditBlockMarkerLine(blocks[0].replace), "=======");
  });
});

describe("findEditBlockMarkerLine", () => {
  it("finds a bare divider line", () => {
    assert.equal(findEditBlockMarkerLine("a = 1\n=======\n"), "=======");
  });

  it("finds SEARCH and REPLACE markers", () => {
    assert.equal(findEditBlockMarkerLine("x\n<<<<<<< SEARCH"), "<<<<<<< SEARCH");
    assert.equal(findEditBlockMarkerLine(">>>>>>> REPLACE"), ">>>>>>> REPLACE");
  });

  it("returns undefined for ordinary content", () => {
    assert.equal(findEditBlockMarkerLine("a = 1\nb = \"==\"\n# ===== comment"), undefined);
  });

  it("ignores short runs of '=' that are not the divider", () => {
    assert.equal(findEditBlockMarkerLine("x ===\ny ===="), undefined);
  });
});

describe("diagnoseEditBlocks", () => {
  it("reports a missing SEARCH marker for a prose answer", () => {
    const problems = diagnoseEditBlocks("I would change the timeout to 30 seconds.");
    assert.ok(problems.some((p) => p.includes("<<<<<<< SEARCH")));
  });

  it("identifies a JSON answer", () => {
    const problems = diagnoseEditBlocks('[{"filePath": "a.ts", "before": "", "after": "x"}]');
    assert.ok(problems.some((p) => p.includes("JSON")));
  });

  it("identifies a code-fence answer", () => {
    const problems = diagnoseEditBlocks("Here you go:\n\n```ts\nconst x = 1;\n```\n");
    assert.ok(problems.some((p) => p.includes("code fences")));
  });

  it("does not blame code fences when the answer was JSON", () => {
    const problems = diagnoseEditBlocks('```json\n[{"filePath": "a.ts"}]\n```');
    assert.ok(problems.some((p) => p.includes("JSON")));
    assert.ok(!problems.some((p) => p.includes("code fences")));
  });

  it("reports a missing FILE line", () => {
    const text = ["<<<<<<< SEARCH", "a", "=======", "A", ">>>>>>> REPLACE"].join("\n");
    const problems = diagnoseEditBlocks(text);
    assert.ok(problems.some((p) => p.includes("FILE:")));
  });

  it("reports a missing divider", () => {
    const text = ["FILE: a.ts", "<<<<<<< SEARCH", "a", ">>>>>>> REPLACE"].join("\n");
    const problems = diagnoseEditBlocks(text);
    assert.ok(problems.some((p) => p.includes("=======")));
  });

  it("reports an unclosed block, which is what truncation looks like", () => {
    const text = ["FILE: a.ts", "<<<<<<< SEARCH", "a", "=======", "A"].join("\n");
    const problems = diagnoseEditBlocks(text);
    assert.ok(problems.some((p) => p.includes(">>>>>>> REPLACE")));
  });

  it("always gives the model something actionable", () => {
    for (const text of ["", "?", "FILE: a.ts", "<<<<<<< SEARCH\n=======\n>>>>>>> REPLACE"]) {
      assert.ok(diagnoseEditBlocks(text).length > 0, `no diagnosis for ${JSON.stringify(text)}`);
    }
  });
});

describe("buildFormatCorrection", () => {
  it("lists every problem and restates the format", () => {
    const correction = buildFormatCorrection(["no FILE line", "no divider"]);
    assert.ok(correction.includes("- no FILE line"));
    assert.ok(correction.includes("- no divider"));
    assert.ok(correction.includes("<<<<<<< SEARCH"));
    assert.ok(correction.includes("======="));
    assert.ok(correction.includes(">>>>>>> REPLACE"));
  });

  it("tells the model to keep its approach, since only the format was wrong", () => {
    const correction = buildFormatCorrection(["no divider"]);
    assert.ok(correction.includes("Do not change your approach"));
  });

  it("produces output that the parser can read back", () => {
    // The example embedded in the correction must itself be a valid block,
    // otherwise it teaches the model the wrong shape.
    const example = buildFormatCorrection([]).split("Rules:")[0];
    const blocks = parseEditBlocks(example);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].filePath, "path/to/file.ts");
  });
});

describe("summarizeEditBlocks", () => {
  it("replaces a block with a one-line reference", () => {
    const text = [
      "I updated the constant:",
      "",
      "FILE: src/foo.ts",
      "<<<<<<< SEARCH",
      "const x = 1;",
      "=======",
      "const x = 2;",
      ">>>>>>> REPLACE",
    ].join("\n");
    const out = summarizeEditBlocks(text);
    assert.ok(out.includes("I updated the constant:"));
    assert.ok(out.includes("[edit block omitted: src/foo.ts]"));
    assert.ok(!out.includes("const x = 1;"));
    assert.ok(!out.includes("const x = 2;"));
  });

  it("removes the FILE line along with the block it introduced", () => {
    const text = ["FILE: a.ts", "<<<<<<< SEARCH", "a", "=======", "A", ">>>>>>> REPLACE"].join("\n");
    const out = summarizeEditBlocks(text);
    assert.equal(out, "[edit block omitted: a.ts]");
  });

  it("summarizes every block in a multi-file answer", () => {
    const text = [
      "FILE: a.ts",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "A",
      ">>>>>>> REPLACE",
      "FILE: b.ts",
      "<<<<<<< SEARCH",
      "b",
      "=======",
      "B",
      ">>>>>>> REPLACE",
    ].join("\n");
    const out = summarizeEditBlocks(text);
    assert.ok(out.includes("[edit block omitted: a.ts]"));
    assert.ok(out.includes("[edit block omitted: b.ts]"));
  });

  it("keeps prose that surrounds the blocks", () => {
    const text = [
      "Before text.",
      "FILE: a.ts",
      "<<<<<<< SEARCH",
      "a",
      "=======",
      "A",
      ">>>>>>> REPLACE",
      "After text.",
    ].join("\n");
    const out = summarizeEditBlocks(text);
    assert.ok(out.includes("Before text."));
    assert.ok(out.includes("After text."));
  });

  it("leaves an answer with no blocks untouched apart from trimming", () => {
    assert.equal(summarizeEditBlocks("Just an explanation."), "Just an explanation.");
  });

  it("does not swallow a FILE line that introduces no block", () => {
    const out = summarizeEditBlocks("FILE: notes.md\nSome commentary.");
    assert.ok(out.includes("FILE: notes.md"));
    assert.ok(out.includes("Some commentary."));
  });

  it("drops the body of a block that was cut off mid-stream", () => {
    const text = ["FILE: a.ts", "<<<<<<< SEARCH", "secret", "=======", "replacement"].join("\n");
    const out = summarizeEditBlocks(text);
    assert.ok(!out.includes("secret"));
    assert.ok(!out.includes("replacement"));
    assert.ok(out.includes("[edit block omitted: a.ts]"));
  });

  it("strips the file content from a creation block", () => {
    const text = ["FILE: new.ts", "<<<<<<< SEARCH", "=======", "export const a = 1;", ">>>>>>> REPLACE"].join("\n");
    const out = summarizeEditBlocks(text);
    assert.ok(!out.includes("export const a = 1;"));
    assert.ok(out.includes("[edit block omitted: new.ts]"));
  });
});
