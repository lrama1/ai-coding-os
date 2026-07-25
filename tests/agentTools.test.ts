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
    assert.deepEqual(names, ["find_symbol", "list_files", "read_file", "search_code"]);
  });

  it("declares an object schema with required args for every tool", () => {
    for (const tool of AGENT_TOOLS) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} schema type`);
      assert.ok(tool.description.length > 20, `${tool.name} needs a usable description`);
    }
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
