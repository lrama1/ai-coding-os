import { strict as assert } from "assert";
import { parseEditBlocks, toDiffEntries, toFileCreations } from "../src/orchestration/editBlocks";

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
});
