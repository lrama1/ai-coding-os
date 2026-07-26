import { strict as assert } from "assert";
import { PlannedFile } from "../src/orchestration/scaffoldPlan";
import {
  applyMechanicalFixes,
  applyPlanCritique,
  buildPlanCritiquePrompt,
  buildSpecCheckPrompt,
  exportedName,
  mechanicalPlanChecks,
  parsePlanCritique,
  parseSpecCheckSummary,
} from "../src/orchestration/planCritique";

function file(over: Partial<PlannedFile> = {}): PlannedFile {
  return { path: "a.ts", purpose: "", exports: [], dependsOn: [], ...over };
}

describe("exportedName", () => {
  it("reads declaration-style signatures", () => {
    assert.equal(exportedName("interface Question { id: string }"), "Question");
    assert.equal(exportedName("export function getDb(): Database"), "getDb");
    assert.equal(exportedName("const MAX_ITEMS = 100"), "MAX_ITEMS");
    assert.equal(exportedName("type Result<T> = { ok: boolean }"), "Result");
    assert.equal(exportedName("class UserStore implements Store"), "UserStore");
  });
  it("reads a bare name with or without a description", () => {
    assert.equal(exportedName("Question"), "Question");
    assert.equal(exportedName("Question — the entity type"), "Question");
  });
  it("returns undefined for prose it cannot parse", () => {
    assert.equal(exportedName("everything the app needs"), undefined);
  });
});

describe("mechanicalPlanChecks", () => {
  it("finds two files exporting the same name", () => {
    const warnings = mechanicalPlanChecks([
      file({ path: "a.ts", exports: ["interface User { id: string }"] }),
      file({ path: "b.ts", exports: ["interface User { name: string }"] }),
    ]);
    assert.ok(warnings.some((w) => w.kind === "duplicate-export" && w.message.includes("User")));
  });

  it("finds a type referenced in a signature but not declared in dependsOn", () => {
    const warnings = mechanicalPlanChecks([
      file({ path: "types.ts", exports: ["interface Question { id: string }"] }),
      file({ path: "api.ts", exports: ["function getQuestion(id: string): Promise<Question>"], dependsOn: [] }),
    ]);
    const w = warnings.find((x) => x.kind === "undeclared-dependency");
    assert.ok(w);
    assert.equal(w!.path, "api.ts");
    assert.equal(w!.dependency, "types.ts");
  });

  it("does not flag declared dependencies, self-references, or ambient types", () => {
    const warnings = mechanicalPlanChecks([
      file({ path: "types.ts", exports: ["interface Question { id: string }"] }),
      file({
        path: "api.ts",
        exports: ["function list(): Promise<Question[]>", "function useDb(db: Database): void"],
        dependsOn: ["types.ts"],
      }),
    ]);
    assert.deepEqual(warnings, []);
  });

  it("does not guess when two files export the referenced type", () => {
    const warnings = mechanicalPlanChecks([
      file({ path: "a.ts", exports: ["interface User { id: string }"] }),
      file({ path: "b.ts", exports: ["interface User { name: string }"] }),
      file({ path: "api.ts", exports: ["function get(): User"] }),
    ]);
    // duplicate-export yes; undeclared-dependency must NOT pick a side.
    assert.ok(!warnings.some((w) => w.kind === "undeclared-dependency"));
  });
});

describe("applyMechanicalFixes", () => {
  it("adds the missing dependsOn edge in place", () => {
    // NB: single-letter type names (T, K, Q) are deliberately ignored by the
    // reference scan — they are usually generic parameters, not exports.
    const files = [
      file({ path: "types.ts", exports: ["interface Question { id: string }"] }),
      file({ path: "api.ts", exports: ["function get(): Question"] }),
    ];
    const added = applyMechanicalFixes(files, mechanicalPlanChecks(files));
    assert.equal(added, 1);
    assert.deepEqual(files[1].dependsOn, ["types.ts"]);
  });
});

describe("parsePlanCritique", () => {
  it("parses a complete answer", () => {
    const critique = parsePlanCritique(
      JSON.stringify({
        criteria: ["the API exposes DELETE /todos/:id"],
        missingFiles: [{ path: "server/src/routes/delete.ts", purpose: "delete route", exports: [], dependsOn: [] }],
        addDependsOn: { "client/App.tsx": ["client/api.ts"] },
        notes: "ok",
      })
    );
    assert.equal(critique.criteria.length, 1);
    assert.equal(critique.missingFiles.length, 1);
    assert.deepEqual(critique.addDependsOn["client/App.tsx"], ["client/api.ts"]);
    assert.equal(critique.notes, "ok");
  });

  it("parses a fenced answer and degrades malformed answers to no changes", () => {
    assert.equal(parsePlanCritique('```json\n{"criteria":["c"]}\n```').criteria.length, 1);
    assert.deepEqual(parsePlanCritique("I think the plan is fine!").criteria, []);
    assert.deepEqual(parsePlanCritique("").missingFiles, []);
  });

  it("rejects absolute and traversal paths in missingFiles", () => {
    const critique = parsePlanCritique(
      JSON.stringify({
        criteria: [],
        missingFiles: [
          { path: "/etc/passwd" },
          { path: "../outside.ts" },
          { path: "C:/windows/x.ts" },
          { path: "src/fine.ts" },
        ],
        addDependsOn: {},
      })
    );
    assert.deepEqual(critique.missingFiles.map((f) => f.path), ["src/fine.ts"]);
  });

  it("caps criteria and added files", () => {
    const critique = parsePlanCritique(
      JSON.stringify({
        criteria: Array.from({ length: 20 }, (_, i) => `c${i}`),
        missingFiles: Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.ts` })),
        addDependsOn: {},
      })
    );
    assert.equal(critique.criteria.length, 10);
    assert.equal(critique.missingFiles.length, 10);
  });
});

describe("applyPlanCritique", () => {
  it("adds missing files and edges between existing paths", () => {
    const files = [file({ path: "a.ts" }), file({ path: "b.ts" })];
    const res = applyPlanCritique(
      files,
      {
        criteria: [],
        missingFiles: [file({ path: "c.ts", dependsOn: ["a.ts"] })],
        addDependsOn: { "b.ts": ["a.ts"] },
      },
      { maxFiles: 60 }
    );
    assert.equal(res.addedFiles, 1);
    assert.equal(res.addedDeps, 1);
    assert.ok(files.some((f) => f.path === "c.ts"));
    assert.deepEqual(files.find((f) => f.path === "b.ts")!.dependsOn, ["a.ts"]);
  });

  it("never duplicates an existing file and never adds a self-edge", () => {
    const files = [file({ path: "a.ts" })];
    const res = applyPlanCritique(
      files,
      { criteria: [], missingFiles: [file({ path: "a.ts" })], addDependsOn: { "a.ts": ["a.ts"] } },
      { maxFiles: 60 }
    );
    assert.equal(res.addedFiles, 0);
    assert.equal(res.addedDeps, 0);
  });

  it("drops edges to unknown paths and respects maxFiles", () => {
    const files = [file({ path: "a.ts" })];
    const res = applyPlanCritique(
      files,
      {
        criteria: [],
        missingFiles: [file({ path: "b.ts" }), file({ path: "c.ts" })],
        addDependsOn: { "a.ts": ["ghost.ts"] },
      },
      { maxFiles: 2 }
    );
    assert.equal(res.addedFiles, 1);
    assert.equal(files.length, 2);
    assert.deepEqual(files[0].dependsOn, []);
  });

  it("prunes deps a new file declares on paths nobody planned", () => {
    const files = [file({ path: "a.ts" })];
    applyPlanCritique(
      files,
      { criteria: [], missingFiles: [file({ path: "b.ts", dependsOn: ["ghost.ts", "a.ts"] })], addDependsOn: {} },
      { maxFiles: 60 }
    );
    assert.deepEqual(files.find((f) => f.path === "b.ts")!.dependsOn, ["a.ts"]);
  });
});

describe("prompts", () => {
  it("critique prompt carries the request, manifest, and mechanical findings", () => {
    const prompt = buildPlanCritiquePrompt("build a todo app", "- a.ts — main", [
      { kind: "duplicate-export", path: "b.ts", message: '"User" is exported twice' },
    ]);
    assert.ok(prompt.includes("build a todo app"));
    assert.ok(prompt.includes("- a.ts — main"));
    assert.ok(prompt.includes('"User" is exported twice'));
  });

  it("spec-check prompt numbers the criteria", () => {
    const prompt = buildSpecCheckPrompt("req", ["first", "second"]);
    assert.ok(prompt.includes("1. first"));
    assert.ok(prompt.includes("2. second"));
  });
});

describe("parseSpecCheckSummary", () => {
  it("counts MET/UNMET/PARTIAL lines", () => {
    const out = parseSpecCheckSummary(
      ["1. MET — routes exist", "2. UNMET — no delete route", "3. PARTIAL — UI missing", "VERDICT: 1 of 3"].join("\n")
    );
    assert.deepEqual(out, { met: 1, unmet: 1, partial: 1 });
  });
  it("ignores prose that mentions the words mid-sentence", () => {
    const out = parseSpecCheckSummary("The criterion was MET in spirit.\n1. MET — yes");
    assert.deepEqual(out, { met: 1, unmet: 0, partial: 0 });
  });
});
