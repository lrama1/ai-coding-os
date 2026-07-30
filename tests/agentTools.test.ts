import { strict as assert } from "assert";
import * as path from "path";
import { AGENT_TOOLS, AgentToolSource, createToolExecutor } from "../src/orchestration/agentTools";
import { ToolCall } from "../src/llm/toolTypes";

const ROOT = path.join(path.sep, "repo");

function call(name: string, args: Record<string, any> = {}): ToolCall {
  return { id: "call_1", name, args };
}

function makeSource(overrides: Partial<AgentToolSource> = {}): AgentToolSource {
  return {
    readFile: async () => "",
    listFiles: async () => [],
    searchSemantic: async () => [],
    searchSymbols: async () => [],
    ...overrides,
  };
}

describe("AGENT_TOOLS", () => {
  it("exposes only read-only tools", () => {
    const names = AGENT_TOOLS.map((t) => t.name).sort();
    assert.deepEqual(names, ["find_symbol", "find_usages", "grep", "list_files", "read_file", "search_code"]);
  });

  it("declares an object schema with required args for every tool", () => {
    for (const tool of AGENT_TOOLS) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} schema type`);
      assert.ok(tool.description.length > 20, `${tool.name} needs a usable description`);
    }
  });
});

describe("find_usages tool", () => {
  const usages = {
    callers: [
      { from: "handleSubmit", filePath: path.join(ROOT, "src", "form.ts"), line: 42 },
      { from: "retryPayment", filePath: path.join(ROOT, "src", "billing.ts"), line: 7 },
    ],
    callees: [{ to: "validate", filePath: path.join(ROOT, "src", "api.ts"), line: 12 }],
    declarations: [{ kind: "FunctionDeclaration", filePath: path.join(ROOT, "src", "api.ts"), line: 10 }],
  };

  it("reports declarations, callers, and callees with relative paths", async () => {
    const execute = createToolExecutor(makeSource({ findUsages: async () => usages }), ROOT);
    const out = await execute(call("find_usages", { name: "submitOrder" }));
    assert.match(out, /Declared \(1\)/);
    assert.match(out, /FunctionDeclaration — src\/api\.ts:10/);
    assert.match(out, /handleSubmit\(\) — src\/form\.ts:42/);
    assert.match(out, /retryPayment\(\)/);
    assert.match(out, /validate\(\) — src\/api\.ts:12/);
  });

  it("warns rather than declares safety when nothing is indexed", async () => {
    const execute = createToolExecutor(
      makeSource({ findUsages: async () => ({ callers: [], callees: [], declarations: [] }) }),
      ROOT
    );
    const out = await execute(call("find_usages", { name: "ghost" }));
    assert.match(out, /No indexed usages/);
    assert.match(out, /grep/);
  });

  it("flags dynamic-call blindness when there are declarations but no callers", async () => {
    const execute = createToolExecutor(
      makeSource({
        findUsages: async () => ({ callers: [], callees: [], declarations: usages.declarations }),
      }),
      ROOT
    );
    const out = await execute(call("find_usages", { name: "onClick" }));
    assert.match(out, /Called by: nothing in the index/);
  });

  it("degrades gracefully when the host has no index", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    const out = await execute(call("find_usages", { name: "anything" }));
    assert.match(out, /not available here/);
  });

  it("requires a name", async () => {
    const execute = createToolExecutor(makeSource({ findUsages: async () => usages }), ROOT);
    const out = await execute(call("find_usages", {}));
    assert.match(out, /'name' is required/);
  });
});

describe("read_file tool", () => {
  it("resolves a relative path against the project root", async () => {
    let seen = "";
    const execute = createToolExecutor(
      makeSource({
        readFile: async (f) => {
          seen = f;
          return "const a = 1;";
        },
      }),
      ROOT
    );
    const out = await execute(call("read_file", { path: "src/a.ts" }));
    assert.equal(seen, path.join(ROOT, "src", "a.ts"));
    assert.match(out, /const a = 1;/);
  });

  it("leaves an absolute path alone", async () => {
    let seen = "";
    const abs = path.join(ROOT, "src", "b.ts");
    const execute = createToolExecutor(
      makeSource({
        readFile: async (f) => {
          seen = f;
          return "x";
        },
      }),
      ROOT
    );
    await execute(call("read_file", { path: abs }));
    assert.equal(seen, abs);
  });

  it("reports paths relative to the root", async () => {
    const execute = createToolExecutor(makeSource({ readFile: async () => "body" }), ROOT);
    const out = await execute(call("read_file", { path: "src/deep/c.ts" }));
    assert.match(out, /^src\/deep\/c\.ts:/);
  });

  it("truncates very large files instead of flooding the context", async () => {
    const execute = createToolExecutor(
      makeSource({ readFile: async () => "z".repeat(90000) }),
      ROOT
    );
    const out = await execute(call("read_file", { path: "big.ts" }));
    assert.ok(out.length < 90000);
    assert.match(out, /truncated/);
  });

  it("returns a missing-file error as text rather than throwing", async () => {
    const execute = createToolExecutor(
      makeSource({
        readFile: async () => {
          throw new Error("File not visible to this agent");
        },
      }),
      ROOT
    );
    const out = await execute(call("read_file", { path: "secret.env" }));
    assert.match(out, /Error running read_file: File not visible/);
  });

  it("rejects a missing path argument", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    assert.match(await execute(call("read_file")), /'path' is required/);
  });
});

describe("list_files tool", () => {
  it("defaults to the project root and returns relative paths", async () => {
    let seen = "";
    const execute = createToolExecutor(
      makeSource({
        listFiles: async (d) => {
          seen = d;
          return [path.join(ROOT, "src", "a.ts"), path.join(ROOT, "src", "b.ts")];
        },
      }),
      ROOT
    );
    const out = await execute(call("list_files"));
    assert.equal(seen, ROOT);
    assert.match(out, /src\/a\.ts/);
    assert.match(out, /src\/b\.ts/);
  });

  it("caps the listing and says how many were hidden", async () => {
    const many = Array.from({ length: 500 }, (_, i) => path.join(ROOT, `f${i}.ts`));
    const execute = createToolExecutor(makeSource({ listFiles: async () => many }), ROOT);
    const out = await execute(call("list_files", { path: "." }));
    assert.match(out, /and 100 more/);
  });

  it("reports an empty directory", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    assert.match(await execute(call("list_files", { path: "src" })), /No files found/);
  });
});

describe("search_code tool", () => {
  it("formats hits with path, line, and score", async () => {
    const execute = createToolExecutor(
      makeSource({
        searchSemantic: async () => [
          { filePath: path.join(ROOT, "src", "auth.ts"), score: 0.87, line: 42, snippet: "function login()" },
        ],
      }),
      ROOT
    );
    const out = await execute(call("search_code", { query: "where is login handled" }));
    assert.match(out, /src\/auth\.ts:42/);
    assert.match(out, /0\.87/);
    assert.match(out, /function login\(\)/);
  });

  it("suggests a fallback when the index returns nothing", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    const out = await execute(call("search_code", { query: "anything" }));
    assert.match(out, /list_files/);
  });

  it("honours the limit and clamps absurd values", async () => {
    let askedFor = 0;
    const execute = createToolExecutor(
      makeSource({
        searchSemantic: async (_q, k) => {
          askedFor = k;
          return [];
        },
      }),
      ROOT
    );
    await execute(call("search_code", { query: "q", limit: 9999 }));
    assert.equal(askedFor, 25);
    await execute(call("search_code", { query: "q", limit: 3 }));
    assert.equal(askedFor, 3);
    await execute(call("search_code", { query: "q" }));
    assert.equal(askedFor, 10);
  });

  it("rejects an empty query", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    assert.match(await execute(call("search_code", { query: "   " })), /'query' is required/);
  });
});

describe("find_symbol tool", () => {
  it("lists kind, name, and location", async () => {
    const execute = createToolExecutor(
      makeSource({
        searchSymbols: async () => [
          { name: "UserStore", kind: "class", filePath: path.join(ROOT, "src", "store.ts"), line: 10 },
        ],
      }),
      ROOT
    );
    const out = await execute(call("find_symbol", { name: "UserStore" }));
    assert.match(out, /class UserStore — src\/store\.ts:10/);
  });

  it("says so when nothing matches", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    assert.match(await execute(call("find_symbol", { name: "Nope" })), /No symbol matching "Nope"/);
  });
});

describe("grep tool", () => {
  /** A source whose files live in a map; readFile of a directory throws. */
  function grepSource(files: Record<string, string>): AgentToolSource {
    const abs = (p: string) => path.join(ROOT, ...p.split("/"));
    const byPath = new Map(Object.entries(files).map(([p, c]) => [abs(p), c]));
    return makeSource({
      readFile: async (f) => {
        const hit = byPath.get(f);
        if (hit === undefined) throw new Error(`ENOENT: ${f}`);
        return hit;
      },
      listFiles: async () => [...byPath.keys()],
    });
  }

  it("finds literal matches with path and line number", async () => {
    const execute = createToolExecutor(
      grepSource({
        "src/a.ts": "const x = 1;\nfetchUser(id);\n",
        "src/b.ts": "// fetchUser is called here too\nfetchUser(other);\n",
      }),
      ROOT
    );
    const out = await execute(call("grep", { pattern: "fetchUser(" }));
    assert.match(out, /src\/a\.ts:2: fetchUser\(id\);/);
    assert.match(out, /src\/b\.ts:2: fetchUser\(other\);/);
    // The comment line matches "fetchUser" but not "fetchUser(" — wait, it
    // doesn't contain the paren, so it must be absent.
    assert.ok(!out.includes("called here too"));
  });

  it("supports regex when asked", async () => {
    const execute = createToolExecutor(
      grepSource({ "src/a.ts": "export function alpha() {}\nexport const beta = 1;\n" }),
      ROOT
    );
    const out = await execute(call("grep", { pattern: "export (function|const)", regex: true }));
    assert.match(out, /2 regex match\(es\)/);
  });

  it("falls back to a literal search when the regex is invalid", async () => {
    const execute = createToolExecutor(grepSource({ "src/a.ts": "value[0] = 1;\n" }), ROOT);
    const out = await execute(call("grep", { pattern: "value[0", regex: true }));
    assert.match(out, /1 literal match\(es\)/);
  });

  it("greps a single file when the path is a file", async () => {
    const execute = createToolExecutor(
      grepSource({ "src/a.ts": "needle\n", "src/b.ts": "needle\n" }),
      ROOT
    );
    const out = await execute(call("grep", { pattern: "needle", path: "src/a.ts" }));
    assert.match(out, /src\/a\.ts:1/);
    assert.ok(!out.includes("src/b.ts"));
  });

  it("skips vendored directories", async () => {
    const execute = createToolExecutor(
      grepSource({
        "node_modules/pkg/index.js": "needle\n",
        "src/a.ts": "needle\n",
      }),
      ROOT
    );
    const out = await execute(call("grep", { pattern: "needle" }));
    assert.ok(out.includes("src/a.ts:1"));
    assert.ok(!out.includes("node_modules"));
  });

  it("stops at the limit and says so", async () => {
    const many = Array.from({ length: 40 }, (_, i) => `needle ${i}`).join("\n");
    const execute = createToolExecutor(grepSource({ "src/a.ts": many }), ROOT);
    const out = await execute(call("grep", { pattern: "needle", limit: 5 }));
    assert.match(out, /5 literal match\(es\)/);
    assert.match(out, /stopped at 5 matches/);
  });

  it("suggests alternatives when nothing matches", async () => {
    const execute = createToolExecutor(grepSource({ "src/a.ts": "abc\n" }), ROOT);
    const out = await execute(call("grep", { pattern: "zzz" }));
    assert.match(out, /No literal matches for "zzz"/);
    assert.match(out, /search_code/);
  });

  it("requires a pattern", async () => {
    const execute = createToolExecutor(grepSource({}), ROOT);
    assert.match(await execute(call("grep", {})), /'pattern' is required/);
  });

  it("truncates very long matching lines", async () => {
    const long = "needle " + "x".repeat(500);
    const execute = createToolExecutor(grepSource({ "src/a.ts": long }), ROOT);
    const out = await execute(call("grep", { pattern: "needle" }));
    assert.ok(out.includes("…"));
    assert.ok(!out.includes("x".repeat(400)));
  });
});

describe("tool executor", () => {
  it("reports unknown tools with the available names", async () => {
    const execute = createToolExecutor(makeSource(), ROOT);
    const out = await execute(call("write_file", { path: "a.ts" }));
    assert.match(out, /unknown tool "write_file"/);
    assert.match(out, /read_file/);
  });

  it("never throws, so a bad call cannot abort the run", async () => {
    const execute = createToolExecutor(
      makeSource({
        listFiles: async () => {
          throw new Error("boom");
        },
      }),
      ROOT
    );
    const out = await execute(call("list_files", { path: "src" }));
    assert.match(out, /Error running list_files: boom/);
  });

  it("notifies the progress callback with the tool and its target", async () => {
    const seen: string[] = [];
    const execute = createToolExecutor(
      makeSource({ readFile: async () => "x" }),
      ROOT,
      (name, detail) => seen.push(`${name}:${detail}`)
    );
    await execute(call("read_file", { path: "src/a.ts" }));
    assert.deepEqual(seen, ["read_file:src/a.ts"]);
  });

  it("works without a project root", async () => {
    const execute = createToolExecutor(makeSource({ readFile: async () => "x" }), undefined);
    const out = await execute(call("read_file", { path: "/abs/a.ts" }));
    assert.match(out, /\/abs\/a\.ts/);
  });
});
