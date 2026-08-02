import { strict as assert } from "assert";
import {
  PlannedFile,
  buildFilePrompt,
  comparablePath,
  formatManifest,
  isContractFile,
  orderPlanIntoLayers,
  parseScaffoldPlan,
  pickGeneratedFile,
  validateGeneratedContent,
} from "../src/orchestration/scaffoldPlan";

function file(over: Partial<PlannedFile> = {}): PlannedFile {
  return { path: "a.ts", purpose: "", exports: [], dependsOn: [], ...over };
}

describe("parseScaffoldPlan", () => {
  it("parses a plain JSON array", () => {
    const plan = parseScaffoldPlan(
      JSON.stringify([{ path: "src/a.ts", purpose: "does a", exports: ["a"], dependsOn: [] }])
    );
    assert.equal(plan.files.length, 1);
    assert.deepEqual(plan.files[0], {
      path: "src/a.ts",
      purpose: "does a",
      exports: ["a"],
      dependsOn: [],
    });
  });

  it("parses a fenced JSON block", () => {
    const plan = parseScaffoldPlan('```json\n[{"path":"a.ts"}]\n```');
    assert.equal(plan.files.length, 1);
  });

  it("parses an object wrapper with a files key", () => {
    const plan = parseScaffoldPlan('{"files":[{"path":"a.ts"}],"notes":"heads up"}');
    assert.equal(plan.files.length, 1);
    assert.equal(plan.notes, "heads up");
  });

  it("ignores prose around the JSON", () => {
    const plan = parseScaffoldPlan('Here is the plan:\n[{"path":"a.ts"}]\nLet me know.');
    assert.equal(plan.files.length, 1);
  });

  it("returns nothing for unparseable output", () => {
    assert.deepEqual(parseScaffoldPlan("I could not plan this.").files, []);
    assert.deepEqual(parseScaffoldPlan("[not json").files, []);
  });

  it("supplies defaults for missing fields", () => {
    const plan = parseScaffoldPlan('[{"path":"a.ts"}]');
    assert.equal(plan.files[0].purpose, "");
    assert.deepEqual(plan.files[0].exports, []);
    assert.deepEqual(plan.files[0].dependsOn, []);
  });

  it("normalizes separators and leading ./", () => {
    const plan = parseScaffoldPlan('[{"path":"./src\\\\lib\\\\a.ts"}]');
    assert.equal(plan.files[0].path, "src/lib/a.ts");
  });

  it("rejects absolute paths and directory traversal", () => {
    const plan = parseScaffoldPlan(
      '[{"path":"/etc/passwd"},{"path":"C:/Windows/x.ts"},{"path":"../../escape.ts"},{"path":"ok.ts"}]'
    );
    assert.deepEqual(
      plan.files.map((f) => f.path),
      ["ok.ts"]
    );
  });

  it("drops entries with no usable path", () => {
    const plan = parseScaffoldPlan('[{"purpose":"orphan"},{"path":""},{"path":"src/"},{"path":"a.ts"}]');
    assert.equal(plan.files.length, 1);
  });

  it("keeps the first of a duplicated path", () => {
    const plan = parseScaffoldPlan('[{"path":"a.ts","purpose":"first"},{"path":"a.ts","purpose":"second"}]');
    assert.equal(plan.files.length, 1);
    assert.equal(plan.files[0].purpose, "first");
  });

  it("drops dependencies on files nobody planned", () => {
    // Otherwise ordering waits forever on a file that will never arrive.
    const plan = parseScaffoldPlan('[{"path":"a.ts","dependsOn":["ghost.ts","a.ts"]}]');
    assert.deepEqual(plan.files[0].dependsOn, []);
  });

  it("honours the file cap", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts` }));
    const plan = parseScaffoldPlan(JSON.stringify(many), { maxFiles: 10 });
    assert.equal(plan.files.length, 10);
  });

  it("reports how many files the cap dropped", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}.ts` }));
    const plan = parseScaffoldPlan(JSON.stringify(many), { maxFiles: 10 });
    assert.equal(plan.droppedFiles, 50);
  });

  it("does not report a drop when the plan fits", () => {
    const plan = parseScaffoldPlan('[{"path":"a.ts"},{"path":"b.ts"}]', { maxFiles: 10 });
    assert.equal(plan.droppedFiles, undefined);
  });

  it("does not count duplicates as dropped files", () => {
    const plan = parseScaffoldPlan('[{"path":"a.ts"},{"path":"a.ts"},{"path":"b.ts"}]', { maxFiles: 2 });
    assert.deepEqual(plan.files.map((f) => f.path), ["a.ts", "b.ts"]);
    assert.equal(plan.droppedFiles, undefined);
  });

  it("ignores non-string entries in exports and dependsOn", () => {
    const plan = parseScaffoldPlan('[{"path":"a.ts","exports":[1,"ok",null],"dependsOn":"nope"}]');
    assert.deepEqual(plan.files[0].exports, ["ok"]);
    assert.deepEqual(plan.files[0].dependsOn, []);
  });
});

describe("orderPlanIntoLayers", () => {
  it("returns nothing for an empty plan", () => {
    assert.deepEqual(orderPlanIntoLayers([]), []);
  });

  it("puts independent files in one layer", () => {
    const layers = orderPlanIntoLayers([file({ path: "a.ts" }), file({ path: "b.ts" })]);
    assert.equal(layers.length, 1);
    assert.equal(layers[0].length, 2);
  });

  it("places a dependency before its dependent", () => {
    const layers = orderPlanIntoLayers([
      file({ path: "index.ts", dependsOn: ["db.ts"] }),
      file({ path: "db.ts" }),
    ]);
    assert.deepEqual(layers[0].map((f) => f.path), ["db.ts"]);
    assert.deepEqual(layers[1].map((f) => f.path), ["index.ts"]);
  });

  it("resolves a multi-level chain", () => {
    const layers = orderPlanIntoLayers([
      file({ path: "c.ts", dependsOn: ["b.ts"] }),
      file({ path: "b.ts", dependsOn: ["a.ts"] }),
      file({ path: "a.ts" }),
    ]);
    assert.deepEqual(layers.map((l) => l.map((f) => f.path)), [["a.ts"], ["b.ts"], ["c.ts"]]);
  });

  it("emits every planned file exactly once", () => {
    const plan = [
      file({ path: "a.ts" }),
      file({ path: "b.ts", dependsOn: ["a.ts"] }),
      file({ path: "c.ts", dependsOn: ["a.ts"] }),
      file({ path: "d.ts", dependsOn: ["b.ts", "c.ts"] }),
    ];
    const flat = orderPlanIntoLayers(plan).flat().map((f) => f.path);
    assert.deepEqual(flat.sort(), ["a.ts", "b.ts", "c.ts", "d.ts"]);
  });

  it("writes shape-defining files first within a layer", () => {
    // They are generated concurrently and see whatever has finished, so the
    // type file must not be last in the queue.
    const layers = orderPlanIntoLayers([
      file({ path: "src/routes.ts" }),
      file({ path: "src/index.ts" }),
      file({ path: "src/types.ts" }),
    ]);
    assert.equal(layers.length, 1);
    assert.equal(layers[0][0].path, "src/types.ts");
  });

  it("does not stall on a dependency cycle", () => {
    // Mutually importing modules are legal TypeScript, not a planning error.
    const layers = orderPlanIntoLayers([
      file({ path: "a.ts", dependsOn: ["b.ts"] }),
      file({ path: "b.ts", dependsOn: ["a.ts"] }),
    ]);
    assert.equal(layers.flat().length, 2);
  });

  it("writes what it can before giving up on a cycle", () => {
    const layers = orderPlanIntoLayers([
      file({ path: "base.ts" }),
      file({ path: "a.ts", dependsOn: ["b.ts", "base.ts"] }),
      file({ path: "b.ts", dependsOn: ["a.ts"] }),
    ]);
    assert.deepEqual(layers[0].map((f) => f.path), ["base.ts"]);
    assert.equal(layers[1].length, 2);
  });
});

describe("formatManifest", () => {
  it("lists path, purpose and each export on its own line", () => {
    const out = formatManifest([file({ path: "db.ts", purpose: "database", exports: ["function getDb(): Db"] })]);
    assert.equal(out, "- db.ts — database\n    · function getDb(): Db");
  });

  it("keeps a full signature intact", () => {
    // The signature is the contract; truncating it defeats the purpose.
    const sig = "interface CreateQuestionInput { title: string; body: string }";
    const out = formatManifest([file({ path: "types.ts", exports: [sig] })]);
    assert.ok(out.includes(sig));
  });

  it("omits empty sections", () => {
    assert.equal(formatManifest([file({ path: "a.ts" })]), "- a.ts");
  });
});

describe("buildFilePrompt", () => {
  const plan = [
    file({ path: "db.ts", purpose: "database", exports: ["getDb"] }),
    file({ path: "index.ts", purpose: "entry point", dependsOn: ["db.ts"] }),
  ];

  it("names the file to write and forbids the others", () => {
    const out = buildFilePrompt({ request: "build an api", plan, target: plan[1], generated: [] });
    assert.ok(out.includes("## Write this file: index.ts"));
    assert.ok(out.includes("Do not write any other file."));
  });

  it("includes the request and the whole manifest", () => {
    const out = buildFilePrompt({ request: "build an api", plan, target: plan[0], generated: [] });
    assert.ok(out.includes("build an api"));
    assert.ok(out.includes("- db.ts"));
    assert.ok(out.includes("- index.ts"));
  });

  it("states the expected exports so importers are not guessed at", () => {
    const out = buildFilePrompt({ request: "r", plan, target: plan[0], generated: [] });
    assert.ok(out.includes("It must export exactly this"));
    assert.ok(out.includes("getDb"));
  });

  it("replays the content of files already written", () => {
    const out = buildFilePrompt({
      request: "r",
      plan,
      target: plan[1],
      generated: [{ path: "db.ts", content: "export const getDb = () => 1;" }],
    });
    assert.ok(out.includes("## Files already written"));
    assert.ok(out.includes("export const getDb = () => 1;"));
  });

  it("omits the already-written section when nothing has been written", () => {
    const out = buildFilePrompt({ request: "r", plan, target: plan[0], generated: [] });
    assert.ok(!out.includes("## Files already written"));
  });

  it("gives declared dependencies the budget before other files", () => {
    const big = "z".repeat(20000);
    const out = buildFilePrompt({
      request: "r",
      plan,
      target: plan[1],
      generated: [
        { path: "unrelated.ts", content: big },
        { path: "db.ts", content: "export const getDb = () => 1;" },
      ],
      budgetTokens: 2000,
    });
    assert.ok(out.includes("export const getDb = () => 1;"));
    assert.ok(!out.includes(big));
  });

  it("names the files it had to leave out", () => {
    const out = buildFilePrompt({
      request: "r",
      plan,
      target: plan[1],
      generated: [{ path: "unrelated.ts", content: "y".repeat(20000) }],
      budgetTokens: 500,
    });
    assert.ok(/omitted here for length/.test(out));
    assert.ok(out.includes("unrelated.ts"));
  });

  it("includes the preamble when given", () => {
    const out = buildFilePrompt({
      request: "r",
      plan,
      target: plan[0],
      generated: [],
      preamble: "Target folder: /tmp/proj",
    });
    assert.ok(out.includes("Target folder: /tmp/proj"));
  });

  it("shows a shared type file even when the target never declared it", () => {
    // The planner routinely forgets to declare the dependency on the type
    // file it invented; that omission is what produces "property does not
    // exist on type" errors across files.
    const withTypes = [...plan, file({ path: "src/types.ts", purpose: "shared types" })];
    const out = buildFilePrompt({
      request: "r",
      plan: withTypes,
      target: plan[1],
      generated: [
        { path: "unrelated.ts", content: "q".repeat(20000) },
        { path: "src/types.ts", content: "export interface Q { title: string }" },
      ],
      budgetTokens: 1500,
    });
    assert.ok(out.includes("export interface Q { title: string }"));
  });
});

describe("isContractFile", () => {
  it("recognises the usual shape-defining filenames", () => {
    for (const p of [
      "src/types.ts",
      "src/model.ts",
      "server/src/schema.ts",
      "app/interfaces.ts",
      "src/dto.ts",
      "src/entities.ts",
      "src/constants.ts",
      "api.d.ts",
      "models.py",
      "types.go",
    ]) {
      assert.equal(isContractFile(p), true, `${p} should be a contract file`);
    }
  });

  it("recognises files inside a types or models directory", () => {
    assert.equal(isContractFile("src/types/question.ts"), true);
    assert.equal(isContractFile("server/models/user.ts"), true);
  });

  it("does not claim ordinary source files", () => {
    for (const p of ["src/index.ts", "src/routes/answers.ts", "package.json", "src/typeGuards.ts"]) {
      assert.equal(isContractFile(p), false, `${p} should not be a contract file`);
    }
  });

  it("ignores separator style and casing", () => {
    assert.equal(isContractFile(".\\src\\Types.ts"), true);
  });
});

describe("comparablePath", () => {
  it("normalizes separators, leading ./ and doubled slashes", () => {
    assert.equal(comparablePath("./server\\src//a.ts"), "server/src/a.ts");
  });
});

describe("pickGeneratedFile", () => {
  const block = (path: string, content = "body") => ({ path, content });

  it("returns nothing when the model produced nothing", () => {
    assert.equal(pickGeneratedFile([], "a.ts"), undefined);
  });

  it("matches an exact path", () => {
    const got = pickGeneratedFile([block("b.ts"), block("a.ts", "mine")], "a.ts");
    assert.equal(got?.content, "mine");
  });

  it("matches across separator styles", () => {
    // The block parser leaves backslashes alone, so this is the real shape
    // of the failure: the lookup missed and the wrong file was written.
    const got = pickGeneratedFile([block("server\\package.json", "json")], "server/package.json");
    assert.equal(got?.content, "json");
  });

  it("matches a path written relative to its package", () => {
    const got = pickGeneratedFile([block("package.json", "json")], "server/package.json");
    assert.equal(got?.content, "json");
  });

  it("matches a path prefixed with the project folder", () => {
    const got = pickGeneratedFile([block("myapp/server/index.ts", "src")], "server/index.ts");
    assert.equal(got?.content, "src");
  });

  it("ignores case differences", () => {
    const got = pickGeneratedFile([block("Server/Index.ts", "src")], "server/index.ts");
    assert.equal(got?.content, "src");
  });

  it("never returns a different file when the target is absent", () => {
    // The bug this replaced took the first block and wrote it under the
    // target path, putting TypeScript inside package.json.
    const got = pickGeneratedFile(
      [block("server/src/index.ts", 'import { app } from "./app";')],
      "server/package.json"
    );
    assert.equal(got, undefined);
  });

  it("refuses an ambiguous suffix match", () => {
    const got = pickGeneratedFile(
      [block("client/package.json", "a"), block("server/package.json", "b")],
      "package.json"
    );
    assert.equal(got, undefined);
  });

  it("picks the target out of a multi-file answer", () => {
    const got = pickGeneratedFile(
      [block("server/src/index.ts", "src"), block("server/package.json", "json")],
      "server/package.json"
    );
    assert.equal(got?.content, "json");
  });
});

describe("validateGeneratedContent", () => {
  it("rejects an empty file", () => {
    assert.ok(validateGeneratedContent("a.ts", "   \n "));
  });

  it("accepts ordinary source", () => {
    assert.equal(validateGeneratedContent("a.ts", "export const a = 1;"), undefined);
  });

  // Regression: a model whose instruction got buried under restored chat
  // history copied the prompt's example block verbatim, ~150 times in one
  // run. It parses as a valid edit, so nothing else would have caught it.
  it("rejects the prompt's example block echoed back as a file", () => {
    const echoed = 'import express from "express";\n\nconst app = express();\napp.listen(3000);';
    const problem = validateGeneratedContent("frontend/src/theme.ts", echoed);
    assert.ok(problem, "the echoed example must be rejected");
    assert.match(problem!, /example block from the prompt/);
  });

  it("rejects an angle-bracket format placeholder", () => {
    const problem = validateGeneratedContent("a.ts", "<the complete contents of that file>");
    assert.ok(problem);
    assert.match(problem!, /format placeholder/);
  });

  it("still accepts a real server file that happens to call app.listen(3000)", () => {
    const real = [
      'import express from "express";',
      'import { router } from "./interfaces/http/router";',
      "",
      "const app = express();",
      "app.use(express.json());",
      'app.use("/api", router);',
      "app.listen(3000);",
    ].join("\n");
    assert.equal(validateGeneratedContent("backend/src/server.ts", real), undefined);
  });

  it("accepts valid JSON", () => {
    assert.equal(validateGeneratedContent("package.json", '{"name":"x"}'), undefined);
  });

  it("rejects source code written into a .json file", () => {
    // The reported failure: npm said EJSONPARSE on a package.json holding TS.
    const problem = validateGeneratedContent("package.json", 'import { app } from "./app";');
    assert.ok(problem);
    assert.ok(/must contain JSON/.test(problem!));
  });

  it("rejects a package.json with comments, as npm does", () => {
    assert.ok(validateGeneratedContent("package.json", '{\n  // name\n  "name": "x"\n}'));
  });

  it("rejects a package.json with a trailing comma", () => {
    assert.ok(validateGeneratedContent("package.json", '{"name":"x",}'));
  });

  it("accepts tsconfig.json with comments and trailing commas", () => {
    const tsconfig = `{
  // Compiler settings
  "compilerOptions": {
    /* strictness */
    "strict": true,
  },
}`;
    assert.equal(validateGeneratedContent("tsconfig.json", tsconfig), undefined);
  });

  it("does not mistake a URL inside a string for a comment", () => {
    const json = '{"homepage":"https://example.com/x"}';
    assert.equal(validateGeneratedContent("app.json", json), undefined);
  });

  it("rejects a .json file that is not JSON at all", () => {
    assert.ok(validateGeneratedContent("data.json", "just some prose"));
  });

  it("checks the filename, not the path casing", () => {
    assert.ok(validateGeneratedContent("server/PACKAGE.JSON", "not json"));
  });

  // Regression (spongebob-expert2, 2026-08): a generated pyproject.toml was
  // written with a bare "=======" as its last line — the model echoed the
  // edit-block divider inside the REPLACE section, and no gate inspected TOML.
  it("rejects content containing a bare edit-block divider", () => {
    const toml = [
      "[tool.ruff.lint]",
      'select = ["E", "F", "I", "UP", "B"]',
      "=======",
    ].join("\n");
    const problem = validateGeneratedContent("server/pyproject.toml", toml);
    assert.ok(problem, "a bare divider line must be rejected");
    assert.match(problem!, /format artifact/);
  });

  it("rejects content containing a SEARCH or REPLACE marker", () => {
    assert.ok(validateGeneratedContent("a.py", "x = 1\n<<<<<<< SEARCH"));
    assert.ok(validateGeneratedContent("a.py", ">>>>>>> REPLACE\nx = 1"));
  });

  it("still accepts ordinary content that merely resembles a marker", () => {
    assert.equal(validateGeneratedContent("a.py", "x ===\n# ===== heading"), undefined);
  });
});
