import { strict as assert } from "assert";
import {
  diagnosticFiles,
  parseBuildDiagnostics,
  parseNpmWorkspaceLocation,
  stripAnsi,
} from "../src/execution/buildDiagnostics";

describe("stripAnsi", () => {
  it("removes colour codes", () => {
    assert.equal(stripAnsi("\u001b[32m✓ built\u001b[39m"), "✓ built");
  });

  it("leaves plain text alone", () => {
    assert.equal(stripAnsi("src/a.ts(1,1): error TS1: x"), "src/a.ts(1,1): error TS1: x");
  });
});

describe("parseBuildDiagnostics", () => {
  it("returns nothing for output with no diagnostics", () => {
    assert.deepEqual(parseBuildDiagnostics("✓ built in 1.65s\nrendering chunks..."), []);
  });

  it("parses the parenthesised tsc format", () => {
    const out = parseBuildDiagnostics(
      "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3' or its corresponding type declarations."
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      filePath: "src/db.ts",
      line: 3,
      column: 21,
      severity: "error",
      message: "Cannot find module 'sqlite3' or its corresponding type declarations.",
      source: "tsc",
      code: "TS2307",
    });
  });

  it("parses the pretty tsc format", () => {
    const out = parseBuildDiagnostics("src/index.ts:100:3 - error TS18048: 'server' is possibly 'undefined'.");
    assert.equal(out.length, 1);
    assert.equal(out[0].filePath, "src/index.ts");
    assert.equal(out[0].line, 100);
    assert.equal(out[0].code, "TS18048");
  });

  it("records warnings as warnings", () => {
    const out = parseBuildDiagnostics("src/a.ts(1,1): warning TS6133: 'x' is declared but never used.");
    assert.equal(out[0].severity, "warning");
  });

  it("joins the indented continuation of a message", () => {
    // Dropping these loses the half that says what the expected type was.
    const out = parseBuildDiagnostics(
      [
        "src/routes/answers.ts(54,40): error TS2345: Argument of type 'string | string[]' is not assignable to parameter of type 'string | undefined'.",
        "  Type 'string[]' is not assignable to type 'string'.",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.ok(out[0].message.includes("Argument of type"));
    assert.ok(out[0].message.includes("Type 'string[]' is not assignable to type 'string'."));
  });

  it("strips ANSI colour before matching", () => {
    const out = parseBuildDiagnostics("\u001b[96msrc/a.ts\u001b[0m(1,2): error TS1005: ';' expected.");
    assert.equal(out.length, 1);
    assert.equal(out[0].filePath, "src/a.ts");
  });

  it("strips an npm error prefix", () => {
    const out = parseBuildDiagnostics("npm error src/a.ts(1,2): error TS1005: ';' expected.");
    assert.equal(out.length, 1);
    assert.equal(out[0].filePath, "src/a.ts");
  });

  it("deduplicates repeated diagnostics", () => {
    const line = "src/a.ts(1,2): error TS1005: ';' expected.";
    assert.equal(parseBuildDiagnostics(`${line}\n${line}`).length, 1);
  });

  it("honours the item cap", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `src/a.ts(${i + 1},1): error TS1005: e${i}`);
    assert.equal(parseBuildDiagnostics(lines.join("\n"), { maxItems: 10 }).length, 10);
  });

  it("reads a whole failing build the way npm prints it", () => {
    const output = [
      "\u001b[32m✓ built in 1.65s\u001b[39m",
      "",
      "> @qa-app/server@1.0.0 build",
      "> tsc",
      "",
      "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3' or its corresponding type declarations.",
      "src/db.ts(30,34): error TS7006: Parameter 'error' implicitly has an 'any' type.",
      "src/index.ts(100,3): error TS18048: 'server' is possibly 'undefined'.",
      "src/middleware/validate.ts(150,27): error TS2353: Object literal may only specify known properties, and 'content' does not exist in type 'CreateQuestionInput'.",
      "src/routes/answers.ts(54,40): error TS2345: Argument of type 'string | string[]' is not assignable to parameter of type 'string | undefined'.",
      "  Type 'string[]' is not assignable to type 'string'.",
      "",
      "npm error Lifecycle script `build` failed with error:",
      "npm error code 2",
    ].join("\n");

    const out = parseBuildDiagnostics(output);
    assert.equal(out.length, 5);
    assert.deepEqual(diagnosticFiles(out), [
      "src/db.ts",
      "src/index.ts",
      "src/middleware/validate.ts",
      "src/routes/answers.ts",
    ]);
    assert.ok(out[4].message.includes("Type 'string[]' is not assignable"));
  });

  it("ignores npm's own error lines", () => {
    const out = parseBuildDiagnostics(
      ["npm error code 2", "npm error command failed", "npm error path d:\\proj\\server"].join("\n")
    );
    assert.deepEqual(out, []);
  });
});

describe("parseBuildDiagnostics — Go", () => {
  it("parses go build errors", () => {
    const out = parseBuildDiagnostics(
      ["# example.com/m", "./main.go:6:2: undefined: fmt.Printz"].join("\n")
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      filePath: "./main.go",
      line: 6,
      column: 2,
      severity: "error",
      message: "undefined: fmt.Printz",
      source: "go",
    });
  });

  it("parses go vet findings", () => {
    const out = parseBuildDiagnostics(
      "./handler.go:22:9: fmt.Printf format %d has arg s of wrong type string"
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "go");
  });

  it("handles an absolute path", () => {
    const out = parseBuildDiagnostics("/home/u/app/main.go:1:1: syntax error");
    assert.equal(out[0].filePath, "/home/u/app/main.go");
  });
});

describe("parseBuildDiagnostics — Rust", () => {
  it("joins a cargo header with the location that follows", () => {
    const out = parseBuildDiagnostics(
      [
        "error[E0308]: mismatched types",
        "  --> src/main.rs:4:18",
        "   |",
        "4  |     let x: i32 = \"hello\";",
        "   |            ---   ^^^^^^^ expected `i32`, found `&str`",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      filePath: "src/main.rs",
      line: 4,
      column: 18,
      severity: "error",
      message: "mismatched types",
      source: "cargo",
      code: "E0308",
    });
  });

  it("parses a cargo error with no error code", () => {
    const out = parseBuildDiagnostics(["error: expected `;`", " --> src/lib.rs:9:5"].join("\n"));
    assert.equal(out.length, 1);
    assert.equal(out[0].code, undefined);
  });

  it("records cargo warnings", () => {
    const out = parseBuildDiagnostics(
      ["warning: unused variable: `x`", " --> src/lib.rs:3:9"].join("\n")
    );
    assert.equal(out[0].severity, "warning");
  });

  it("drops a summary error that never gets a location", () => {
    // "could not compile ... due to 2 previous errors" must not attach itself
    // to the next diagnostic that does have one.
    const out = parseBuildDiagnostics(
      [
        "error[E0425]: cannot find value `y`",
        " --> src/main.rs:7:13",
        "",
        "error: could not compile `demo` (bin \"demo\") due to 1 previous error",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].message, "cannot find value `y`");
  });

  it("parses several cargo errors in one run", () => {
    const out = parseBuildDiagnostics(
      [
        "error[E0433]: failed to resolve: use of undeclared crate or module `serde`",
        " --> src/main.rs:1:5",
        "",
        "error[E0308]: mismatched types",
        " --> src/main.rs:10:20",
      ].join("\n")
    );
    assert.equal(out.length, 2);
    assert.deepEqual(out.map((d) => d.line), [1, 10]);
  });
});

describe("parseBuildDiagnostics — Python", () => {
  it("parses a compileall syntax error", () => {
    const out = parseBuildDiagnostics(
      [
        "*** Error compiling './app/main.py'...",
        '  File "./app/main.py", line 12',
        "    def foo(:",
        "           ^",
        "SyntaxError: invalid syntax",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      filePath: "./app/main.py",
      line: 12,
      column: 1,
      severity: "error",
      message: "SyntaxError: invalid syntax",
      source: "python",
    });
  });

  it("parses mypy output", () => {
    const out = parseBuildDiagnostics(
      'app/models.py:31:5: error: Incompatible return value type (got "int", expected "str")'
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].filePath, "app/models.py");
    assert.equal(out[0].line, 31);
    assert.equal(out[0].column, 5);
    assert.equal(out[0].source, "python");
  });

  it("parses mypy output with no column", () => {
    const out = parseBuildDiagnostics("app/models.py:31: error: Name 'foo' is not defined");
    assert.equal(out.length, 1);
    assert.equal(out[0].column, 1);
  });

  it("skips mypy note lines", () => {
    const out = parseBuildDiagnostics(
      [
        "app/a.py:1:1: error: Incompatible types",
        "app/a.py:1:1: note: Consider using a different annotation",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].severity, "error");
  });

  it("does not emit an exception line with no preceding location", () => {
    assert.deepEqual(parseBuildDiagnostics("ValueError: something went wrong"), []);
  });

  it("parses a traceback ending in an exception", () => {
    const out = parseBuildDiagnostics(
      [
        "Traceback (most recent call last):",
        '  File "app/run.py", line 4, in <module>',
        "    from .missing import thing",
        "ModuleNotFoundError: No module named 'missing'",
      ].join("\n")
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].filePath, "app/run.py");
    assert.ok(out[0].message.includes("No module named"));
  });
});

describe("parseBuildDiagnostics — mixed output", () => {
  it("keeps each language's diagnostics apart in a monorepo build", () => {
    const out = parseBuildDiagnostics(
      [
        "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3'.",
        "./cmd/main.go:6:2: undefined: fmt.Printz",
        "error[E0308]: mismatched types",
        " --> src/main.rs:4:18",
        "api/app.py:9:1: error: Name 'foo' is not defined",
      ].join("\n")
    );
    assert.deepEqual(out.map((d) => d.source), ["tsc", "go", "cargo", "python"]);
  });
});

describe("diagnosticFiles", () => {
  it("returns each file once, in the order first seen", () => {
    const out = parseBuildDiagnostics(
      ["b.ts(1,1): error TS1: x", "a.ts(1,1): error TS1: y", "b.ts(2,1): error TS1: z"].join("\n")
    );
    assert.deepEqual(diagnosticFiles(out), ["b.ts", "a.ts"]);
  });

  it("returns nothing for no diagnostics", () => {
    assert.deepEqual(diagnosticFiles([]), []);
  });
});

describe("parseNpmWorkspaceLocation", () => {
  it("reads the failing workspace member's directory", () => {
    const output = [
      "npm error Lifecycle script `build` failed with error:",
      "npm error code 1",
      "npm error path d:\\proj\\packages\\questionnaire-renderer",
      "npm error workspace @questionnaire/renderer@0.1.0",
      "npm error location d:\\proj\\packages\\questionnaire-renderer",
      "npm error command failed",
    ].join("\n");
    assert.equal(parseNpmWorkspaceLocation(output), "d:\\proj\\packages\\questionnaire-renderer");
  });

  it("takes the LAST location when several lifecycle hops fail", () => {
    const output = [
      "npm error location d:\\proj",
      "some build output",
      "npm error location d:\\proj\\packages\\renderer",
    ].join("\n");
    assert.equal(parseNpmWorkspaceLocation(output), "d:\\proj\\packages\\renderer");
  });

  it("understands the ERR! spelling and strips ANSI", () => {
    const output = "\u001b[31mnpm ERR! location /home/u/proj/packages/lib\u001b[39m";
    assert.equal(parseNpmWorkspaceLocation(output), "/home/u/proj/packages/lib");
  });

  it("returns undefined when npm printed no location", () => {
    assert.equal(parseNpmWorkspaceLocation("tsc exited with 2 errors"), undefined);
  });

  it("does not confuse 'npm error path' or prose mentioning location", () => {
    const output = ["npm error path d:\\proj\\pkg", "the location of the error is unknown"].join("\n");
    assert.equal(parseNpmWorkspaceLocation(output), undefined);
  });

  it("parses the real questionnaire-renderer failure output", () => {
    // Abbreviated from the actual failed run (tsup DTS build, TS6059).
    const output = [
      "> @questionnaire/renderer@0.1.0 build",
      "> tsup",
      "src/QuestionnaireRenderer.tsx(7,8): error TS6059: File 'd:/proj/packages/questionnaire-schema/src/index.ts' is not under 'rootDir' 'src'. 'rootDir' is expected to contain all source files.",
      "npm error Lifecycle script `build` failed with error:",
      "npm error code 1",
      "npm error location d:\\proj\\packages\\questionnaire-renderer",
      "npm error command failed",
    ].join("\n");
    assert.equal(parseNpmWorkspaceLocation(output), "d:\\proj\\packages\\questionnaire-renderer");
    const diags = parseBuildDiagnostics(output);
    assert.equal(diags.length, 1);
    assert.equal(diags[0].code, "TS6059");
    assert.equal(diags[0].filePath, "src/QuestionnaireRenderer.tsx");
  });
});
