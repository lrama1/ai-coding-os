import { strict as assert } from "assert";
import {
  assembleContext,
  buildRetrievalQuery,
  estimateTokens,
  extractIdentifiers,
  rankFiles,
  ContextSource,
} from "../src/orchestration/contextAssembler";

/** In-memory ContextSource for tests. */
function makeSource(
  files: Record<string, string>,
  opts: { semantic?: Array<{ filePath: string; score: number }>; symbols?: string[] } = {}
): ContextSource {
  return {
    listFiles: async () => Object.keys(files),
    readFile: async (f) => {
      if (!(f in files)) throw new Error("not found");
      return files[f];
    },
    searchSemantic: async () => opts.semantic ?? [],
    searchSymbols: async () => (opts.symbols ?? []).map((filePath) => ({ filePath })),
  };
}

describe("extractIdentifiers", () => {
  it("pulls identifiers and drops common words", () => {
    const ids = extractIdentifiers("Please update the getUserProfile function in the auth code");
    assert.ok(ids.includes("getUserProfile"));
    assert.ok(!ids.includes("Please"));
    assert.ok(!ids.some((i) => i.toLowerCase() === "function"));
  });

  it("ranks camelCase above plain words", () => {
    const ids = extractIdentifiers("rename handleSubmit inside the dashboard");
    assert.equal(ids[0], "handleSubmit");
  });

  it("deduplicates case-insensitively", () => {
    const ids = extractIdentifiers("Widget widget WIDGET");
    assert.equal(ids.length, 1);
  });
});

describe("buildRetrievalQuery", () => {
  it("keeps the task and drops prepended upstream output", () => {
    const prompt = [
      "Upstream results:",
      "Planned 40 file(s) and wrote 40.",
      "",
      "---",
      "",
      "Task:",
      "Implement the React frontend under client/.",
    ].join("\n");
    const query = buildRetrievalQuery(prompt);
    assert.equal(query, "Implement the React frontend under client/.");
    assert.ok(!query.includes("Upstream"));
  });

  it("strips edit blocks so their contents are not searched", () => {
    const prompt = [
      "Upstream results:",
      "FILE: client/src/theme.ts",
      "<<<<<<< SEARCH",
      "const primary = 1565;",
      "=======",
      "const primary = 20074;",
      ">>>>>>> REPLACE",
      "",
      "---",
      "",
      "Task:",
      "Add tests for the theme.",
    ].join("\n");
    const query = buildRetrievalQuery(prompt);
    assert.equal(query, "Add tests for the theme.");
  });

  it("removes edit blocks that appear without an upstream preamble", () => {
    const prompt = [
      "Fix the failing build.",
      "<<<<<<< SEARCH",
      "noEmit: true",
      "=======",
      "composite: true",
      ">>>>>>> REPLACE",
    ].join("\n");
    const query = buildRetrievalQuery(prompt);
    assert.ok(query.startsWith("Fix the failing build."));
    assert.ok(!query.includes("composite"));
  });

  it("drops absolute paths so directory names are not treated as symbols", () => {
    const query = buildRetrievalQuery(
      "Files were written to d:\\MyStuff\\git-innovation\\full-stack-29 for review"
    );
    assert.ok(!query.includes("MyStuff"));
    assert.ok(query.includes("Files were written to"));
    assert.ok(query.includes("for review"));
  });

  it("never returns an empty query", () => {
    const prompt = "<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE";
    assert.ok(buildRetrievalQuery(prompt).length > 0);
  });

  it("caps the query length", () => {
    assert.ok(buildRetrievalQuery("word ".repeat(5000)).length <= 2000);
  });

  it("leaves an ordinary prompt alone", () => {
    const prompt = "Rename handleSubmit in the dashboard component.";
    assert.equal(buildRetrievalQuery(prompt), prompt);
  });
});

describe("rankFiles", () => {
  it("puts semantically relevant files first", () => {
    const ranked = rankFiles(
      ["a.ts", "b.ts", "c.ts"],
      new Map([["c.ts", 0.9]]),
      new Set()
    );
    assert.equal(ranked[0], "c.ts");
  });

  it("ranks symbol hits above unmatched files", () => {
    const ranked = rankFiles(["a.ts", "b.ts"], new Map(), new Set(["b.ts"]));
    assert.equal(ranked[0], "b.ts");
  });

  it("applies the caller's boost", () => {
    const ranked = rankFiles(
      ["src/app.ts", "src/app.test.ts"],
      new Map(),
      new Set(),
      (f) => (f.includes(".test.") ? 10 : 0)
    );
    assert.equal(ranked[0], "src/app.test.ts");
  });

  it("excludes vendored and binary files", () => {
    const ranked = rankFiles(
      ["src/a.ts", "node_modules/x/index.js", "logo.png", "package-lock.json"],
      new Map(),
      new Set()
    );
    assert.deepEqual(ranked, ["src/a.ts"]);
  });

  it("preserves listing order among equally scored files", () => {
    const ranked = rankFiles(["a.ts", "b.ts", "c.ts"], new Map(), new Set());
    assert.deepEqual(ranked, ["a.ts", "b.ts", "c.ts"]);
  });
});

describe("assembleContext", () => {
  it("includes whole files rather than truncating them", async () => {
    const body = "export function f() {\n  return 1;\n}\n".repeat(20);
    const source = makeSource({ "src/a.ts": body });
    const result = await assembleContext({
      prompt: "explain f",
      root: "/repo",
      source,
      budgetTokens: 10000,
    });
    assert.deepEqual(result.includedFiles, ["src/a.ts"]);
    assert.ok(result.text.includes(body));
  });

  it("stops once the token budget is exhausted", async () => {
    const big = "x".repeat(4000); // ~1000 tokens each
    const source = makeSource({ "a.ts": big, "b.ts": big, "c.ts": big });
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source,
      budgetTokens: 2500,
    });
    assert.deepEqual(result.includedFiles, ["a.ts", "b.ts"]);
    assert.deepEqual(result.omittedFiles, ["c.ts"]);
    assert.ok(result.estimatedTokens <= 2500);
  });

  it("prefers semantically relevant files when the budget is tight", async () => {
    const big = "y".repeat(4000);
    const source = makeSource(
      { "a.ts": big, "b.ts": big, "c.ts": big },
      { semantic: [{ filePath: "c.ts", score: 0.95 }] }
    );
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source,
      budgetTokens: 1200,
    });
    assert.deepEqual(result.includedFiles, ["c.ts"]);
  });

  it("skips a single file too large to be worth the whole budget", async () => {
    const huge = "z".repeat(400000);
    const source = makeSource({ "huge.ts": huge, "small.ts": "const a = 1;" });
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source,
      budgetTokens: 10000,
    });
    assert.ok(!result.includedFiles.includes("huge.ts"));
    assert.ok(result.includedFiles.includes("small.ts"));
  });

  it("always lists the project files even when bodies do not fit", async () => {
    const huge = "z".repeat(400000);
    const source = makeSource({ "huge.ts": huge });
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source,
      budgetTokens: 3000,
    });
    assert.equal(result.includedFiles.length, 0);
    assert.ok(result.text.includes("- huge.ts"));
  });

  it("reports an empty workspace clearly", async () => {
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source: makeSource({}),
      budgetTokens: 10000,
    });
    assert.match(result.text, /No existing files/);
  });

  it("survives an index that throws", async () => {
    const source: ContextSource = {
      listFiles: async () => ["a.ts"],
      readFile: async () => "const a = 1;",
      searchSemantic: async () => {
        throw new Error("index unavailable");
      },
      searchSymbols: async () => {
        throw new Error("symbols unavailable");
      },
    };
    const result = await assembleContext({
      prompt: "anything",
      root: "/repo",
      source,
      budgetTokens: 10000,
    });
    assert.deepEqual(result.includedFiles, ["a.ts"]);
  });
});

describe("estimateTokens", () => {
  it("approximates four characters per token", () => {
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("a".repeat(400)), 100);
  });
});
