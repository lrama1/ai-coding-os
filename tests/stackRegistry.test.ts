import { strict as assert } from "assert";
import { StackRegistry, BUILT_IN_ADAPTERS, stacks } from "../src/execution/stackRegistry";
import { parseBuildDiagnostics } from "../src/execution/buildDiagnostics";
import { missingDependencyName } from "../src/execution/diagnosticsReport";
import {
  DiagnosticRule,
  LanguageAdapter,
  RuntimeCommandContext,
  StackCommand,
  StackFs,
  TestExecutionResult,
} from "../src/execution/types";

/** Minimal adapter for testing registry mechanics. */
function fakeAdapter(over: Partial<LanguageAdapter> & { language: string }): LanguageAdapter {
  return {
    detectEnvironment: async () => 0,
    buildTestCommand: () => ({ command: "true", args: [] }),
    parseExecutionResult: () => emptyResult(),
    ...over,
  };
}

function emptyResult(): TestExecutionResult {
  return {
    status: "skipped",
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    stdout: "",
    stderr: "",
    exitCode: 0,
    stackTraces: [],
    summary: "",
    durationMs: 0,
  };
}

const memFs = (files: Record<string, string>): StackFs => ({
  exists: (p) => Object.prototype.hasOwnProperty.call(files, p.replace(/\\/g, "/")),
  readFile: (p) => files[p.replace(/\\/g, "/")],
});

describe("StackRegistry — built-ins", () => {
  it("registers the shipped stacks", () => {
    assert.deepEqual(stacks.languages(), ["typescript", "python", "go", "rust", "dotnet", "java"]);
  });

  it("marks only TypeScript as the verified tier", () => {
    // The tier is a user-facing promise: verified means pre-approval shadow
    // typecheck AND a real call graph. Only TS has both.
    assert.equal(stacks.tierOf("typescript"), "verified");
    for (const lang of ["python", "go", "rust", "dotnet", "java"]) {
      assert.equal(stacks.tierOf(lang), "executed", lang);
    }
  });

  it("reports no tier for an unknown language", () => {
    assert.equal(stacks.tierOf("cobol"), undefined);
  });

  it("collects every stack's project markers", () => {
    const markers = stacks.projectMarkers();
    for (const m of ["package.json", "requirements.txt", "pyproject.toml", "go.mod", "Cargo.toml", "*.csproj", "pom.xml", "build.gradle"]) {
      assert.ok(markers.includes(m), `missing marker ${m}`);
    }
  });

  it("separates literal marker names from extension globs", () => {
    // .NET names its project file after the project, so it can only be found
    // by extension — a literal-name lookup would never match it.
    assert.ok(stacks.projectMarkerNames().includes("package.json"));
    assert.ok(!stacks.projectMarkerNames().some((m) => m.includes("*")));
    assert.ok(stacks.projectMarkerExtensions().includes(".csproj"));
    assert.ok(stacks.projectMarkerExtensions().includes(".sln"));
  });

  it("finds a project root by extension glob when given a directory listing", () => {
    const join = (a: string, b: string) => `${a}/${b}`;
    const fs = memFs({});
    assert.equal(
      stacks.hasProjectMarker("/app", fs, join, () => ["Api.csproj", "Program.cs"]),
      true
    );
    // Without a listing the glob cannot be evaluated — must not throw.
    assert.equal(stacks.hasProjectMarker("/app", fs, join), false);
    assert.equal(stacks.hasProjectMarker("/app", fs, join, () => ["README.md"]), false);
  });

  it("collects indexable extensions plus the common config set", () => {
    const exts = stacks.indexableExtensions();
    for (const e of [".ts", ".tsx", ".py", ".go", ".rs", ".cs", ".java", ".kt", ".md", ".json"]) {
      assert.ok(exts.includes(e), `missing extension ${e}`);
    }
  });

  it("deduplicates extensions contributed by two stacks", () => {
    const exts = stacks.indexableExtensions();
    assert.equal(exts.filter((e) => e === ".json").length, 1);
  });

  it("collects per-stack build directories to exclude", () => {
    const dirs = stacks.excludedDirNames();
    // Each of these belongs to exactly one stack; all must survive the union.
    // "obj" matters especially: .NET puts one under EVERY project and it
    // holds generated copies of the sources. "target" is shared by Rust and
    // Maven, which is exactly why the union must dedupe rather than clash.
    for (const d of ["node_modules", "target", "vendor", "__pycache__", "obj", "bin", "build", ".gradle"]) {
      assert.ok(dirs.includes(d), `missing excluded dir ${d}`);
    }
    assert.equal(dirs.filter((d) => d === "target").length, 1, "target must appear once");
  });

  it("every built-in adapter declares markers and extensions", () => {
    // A stack with no markers is invisible to project-root detection, and one
    // with no extensions is never indexed — both fail silently at runtime.
    for (const adapter of BUILT_IN_ADAPTERS) {
      assert.ok((adapter.projectMarkers?.length ?? 0) > 0, `${adapter.language} has no projectMarkers`);
      assert.ok((adapter.indexableExtensions?.length ?? 0) > 0, `${adapter.language} has no indexableExtensions`);
    }
  });

  it("every built-in adapter can build its verification commands", () => {
    for (const adapter of BUILT_IN_ADAPTERS) {
      assert.ok(adapter.buildRuntimeCommands, `${adapter.language} declares no buildRuntimeCommands`);
    }
  });
});

describe("StackRegistry — detection", () => {
  it("picks the highest-confidence adapter", async () => {
    const registry = new StackRegistry([
      fakeAdapter({ language: "low", detectEnvironment: async () => 0.3 }),
      fakeAdapter({ language: "high", detectEnvironment: async () => 0.9 }),
    ]);
    const best = await registry.detect("/proj");
    assert.equal(best?.adapter.language, "high");
  });

  it("breaks ties in favour of the earlier adapter (registration order is priority)", async () => {
    const registry = new StackRegistry([
      fakeAdapter({ language: "first", detectEnvironment: async () => 0.5 }),
      fakeAdapter({ language: "second", detectEnvironment: async () => 0.5 }),
    ]);
    assert.equal((await registry.detect("/proj"))?.adapter.language, "first");
  });

  it("returns undefined when no adapter claims the directory", async () => {
    const registry = new StackRegistry([fakeAdapter({ language: "none" })]);
    assert.equal(await registry.detect("/proj"), undefined);
  });

  it("a throwing detector does not break detection for other stacks", async () => {
    const registry = new StackRegistry([
      fakeAdapter({
        language: "broken",
        detectEnvironment: async () => {
          throw new Error("boom");
        },
      }),
      fakeAdapter({ language: "fine", detectEnvironment: async () => 0.4 }),
    ]);
    assert.equal((await registry.detect("/proj"))?.adapter.language, "fine");
  });
});

describe("StackRegistry — diagnostic rules", () => {
  it("orders rules by priority, lowest first", () => {
    const rule = (source: string, priority: number): DiagnosticRule => ({
      source,
      priority,
      match: () => undefined,
    });
    const registry = new StackRegistry([
      fakeAdapter({ language: "late", diagnosticRules: () => [rule("late", 90)] }),
      fakeAdapter({ language: "early", diagnosticRules: () => [rule("early", 10)] }),
    ]);
    assert.deepEqual(registry.diagnosticRules().map((r) => r.source), ["early", "late"]);
  });

  it("returns fresh rule objects each call so multi-line state cannot leak", () => {
    // cargo's rule holds a pending header between lines; sharing it across
    // two parses would attach one build's error to the next build's location.
    const first = stacks.diagnosticRules();
    const second = stacks.diagnosticRules();
    assert.notEqual(first[0], second[0]);
  });

  it("an adapter that throws while building rules is skipped", () => {
    const registry = new StackRegistry([
      fakeAdapter({
        language: "broken",
        diagnosticRules: () => {
          throw new Error("boom");
        },
      }),
    ]);
    assert.deepEqual(registry.diagnosticRules(), []);
  });

  it("a newly registered stack is parsed without touching the parser", () => {
    // This is the whole point of the refactor: a stack's diagnostics work as
    // soon as its adapter declares them.
    const registry = new StackRegistry([
      fakeAdapter({
        language: "java",
        diagnosticRules: () => [
          {
            source: "javac",
            priority: 15,
            match: (line) => {
              const m = line.match(/^\[ERROR\]\s+(.+?\.java):\[(\d+),(\d+)\]\s+(.*)$/);
              if (!m) return undefined;
              return {
                filePath: m[1],
                line: Number(m[2]),
                column: Number(m[3]),
                severity: "error" as const,
                message: m[4],
              };
            },
          },
        ],
      }),
    ]);
    const out = parseBuildDiagnostics(
      "[ERROR] /app/src/main/java/App.java:[12,34] cannot find symbol",
      { registry }
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "javac");
    assert.equal(out[0].line, 12);
    assert.equal(out[0].column, 34);
  });
});

describe("StackRegistry — missing dependencies", () => {
  it("still recognises each built-in stack's wording", () => {
    const cases: Array<[string, string]> = [
      ["Cannot find module 'react'", "react"],
      ["No module named 'flask'", "flask"],
      ["no required module provides package github.com/gin-gonic/gin", "github.com/gin-gonic/gin"],
      ["use of undeclared crate or module `serde`", "serde"],
    ];
    for (const [message, expected] of cases) {
      const got = missingDependencyName({
        filePath: "a",
        line: 1,
        column: 1,
        severity: "error",
        message,
      });
      assert.equal(got, expected, message);
    }
  });

  it("reduces a Python submodule to its installable package", () => {
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "No module named 'sqlalchemy.orm'",
    });
    assert.equal(got, "sqlalchemy");
  });

  it("keeps a scoped npm package whole", () => {
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "Cannot find module '@mui/material/Button'",
    });
    assert.equal(got, "@mui/material");
  });

  it("treats an unresolved RELATIVE import as a real bug, not a missing package", () => {
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "Cannot find module './missing'",
    });
    assert.equal(got, undefined);
  });

  it("uses a new stack's patterns once registered", () => {
    const registry = new StackRegistry([
      fakeAdapter({
        language: "java",
        missingDependencyPatterns: () => [/package ([\w.]+) does not exist/i],
      }),
    ]);
    const got = missingDependencyName(
      { filePath: "a", line: 1, column: 1, severity: "error", message: "package org.springframework.boot does not exist" },
      registry
    );
    // No custom normalizer, so the shared default applies (no slashes here).
    assert.equal(got, "org.springframework.boot");
  });
});

describe("LanguageAdapter — runtime commands", () => {
  it("Go and Rust compile without needing a manifest read", () => {
    const go = stacks.get("go")!;
    const rust = stacks.get("rust")!;
    const ctx: RuntimeCommandContext = { cwd: "/p", installDependencies: true, fs: memFs({}) };
    assert.deepEqual(go.buildRuntimeCommands!(ctx).map((c: StackCommand) => c.args[0]), ["build", "vet"]);
    assert.deepEqual(rust.buildRuntimeCommands!(ctx)[0].args[0], "check");
  });

  it("Python installs requirements only when the file exists", () => {
    const py = stacks.get("python")!;
    const withReq = py.buildRuntimeCommands!({
      cwd: "/p",
      installDependencies: true,
      fs: memFs({ "/p/requirements.txt": "flask" }),
    });
    assert.equal(withReq.length, 2);
    assert.ok(withReq[0].args.includes("pip"));

    const without = py.buildRuntimeCommands!({ cwd: "/p", installDependencies: true, fs: memFs({}) });
    assert.equal(without.length, 1);
    assert.ok(without[0].args.includes("compileall"));
  });

  it("Python skips the install when the user disallowed it", () => {
    const py = stacks.get("python")!;
    const cmds = py.buildRuntimeCommands!({
      cwd: "/p",
      installDependencies: false,
      fs: memFs({ "/p/requirements.txt": "flask" }),
    });
    assert.equal(cmds.length, 1);
    assert.ok(cmds[0].args.includes("compileall"));
  });

  it("TypeScript contributes nothing without a package.json", () => {
    const ts = stacks.get("typescript")!;
    assert.deepEqual(
      ts.buildRuntimeCommands!({ cwd: "/p", installDependencies: false, fs: memFs({}) }),
      []
    );
  });

  it("TypeScript prefers a finite build script and rejects a dev server", () => {
    const ts = stacks.get("typescript")!;
    const build = ts.buildRuntimeCommands!({
      cwd: "/p",
      installDependencies: false,
      fs: memFs({ "/p/package.json": JSON.stringify({ scripts: { build: "tsc -p ." } }) }),
    });
    assert.deepEqual(build.map((c) => c.args.join(" ")), ["run build"]);

    // "build": "vite" serves forever — the verifier must never wait on it.
    const server = ts.buildRuntimeCommands!({
      cwd: "/p",
      installDependencies: false,
      fs: memFs({ "/p/package.json": JSON.stringify({ scripts: { build: "vite", typecheck: "tsc --noEmit" } }) }),
    });
    assert.deepEqual(server.map((c) => c.args.join(" ")), ["run typecheck"]);
  });
});

describe("LanguageAdapter — hasRunnableTests", () => {
  it("accepts vitest, jest, or a real test script", () => {
    const ts = stacks.get("typescript")!;
    const cases = [
      JSON.stringify({ devDependencies: { vitest: "^1" } }),
      JSON.stringify({ devDependencies: { jest: "^29" } }),
      JSON.stringify({ scripts: { test: "node --test" } }),
    ];
    for (const content of cases) {
      assert.equal(ts.hasRunnableTests!("/p", memFs({ "/p/package.json": content })), true, content);
    }
  });

  it("rejects npm's placeholder test script", () => {
    // A generated workspace root with only this is "no tests", not a failure
    // that should start the healing loop.
    const ts = stacks.get("typescript")!;
    const content = JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    });
    assert.equal(ts.hasRunnableTests!("/p", memFs({ "/p/package.json": content })), false);
  });

  it("rejects a manifest-only workspace root", () => {
    const ts = stacks.get("typescript")!;
    const content = JSON.stringify({ workspaces: ["client", "server"] });
    assert.equal(ts.hasRunnableTests!("/p", memFs({ "/p/package.json": content })), false);
  });
});
