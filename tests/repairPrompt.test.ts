import { strict as assert } from "assert";
import { PlannedFile, buildRepairPrompt } from "../src/orchestration/scaffoldPlan";

function file(over: Partial<PlannedFile> = {}): PlannedFile {
  return { path: "a.ts", purpose: "", exports: [], dependsOn: [], ...over };
}

describe("buildRepairPrompt", () => {
  const plan = [
    file({ path: "src/types.ts", exports: ["interface User { id: string; name: string }"] }),
    file({ path: "src/greet.ts", dependsOn: ["src/types.ts"] }),
    file({ path: "src/other.ts" }),
  ];

  it("names the target, the errors, and the current content", () => {
    const prompt = buildRepairPrompt({
      request: "make a greeter",
      plan,
      target: plan[1],
      currentContent: "import { User } from './types';\nexport const g = (u: User) => u.email;",
      diagnostics: ["line 2 [TS2339]: Property 'email' does not exist on type 'User'."],
      generated: [{ path: "src/types.ts", content: "export interface User { id: string; name: string }" }],
    });
    assert.ok(prompt.includes("Fix compile errors in exactly one file: src/greet.ts"));
    assert.ok(prompt.includes("TS2339"));
    assert.ok(prompt.includes("u.email"));
    assert.ok(prompt.includes("FILE: src/greet.ts"));
  });

  it("replays files that the diagnostics mention before anything else", () => {
    const prompt = buildRepairPrompt({
      request: "r",
      plan,
      target: plan[1],
      currentContent: "x",
      diagnostics: ["Cannot find name exported from types.ts"],
      generated: [
        { path: "src/other.ts", content: "export const other = 1;" },
        { path: "src/types.ts", content: "export interface User { id: string }" },
      ],
    });
    const typesAt = prompt.indexOf("#### src/types.ts");
    const otherAt = prompt.indexOf("#### src/other.ts");
    assert.ok(typesAt >= 0, "types.ts should be replayed");
    // other.ts is neither mentioned, a dependency, nor a contract file — it
    // may appear only via the general pool, and never before types.ts.
    if (otherAt >= 0) assert.ok(typesAt < otherAt);
  });

  it("never replays the target file itself in the related-files section", () => {
    const prompt = buildRepairPrompt({
      request: "r",
      plan,
      target: plan[1],
      currentContent: "current-body",
      diagnostics: ["line 1 [TS2304]: Cannot find name 'x'. (greet.ts)"],
      generated: [
        { path: "src/greet.ts", content: "stale-copy-should-not-appear" },
        { path: "src/types.ts", content: "export interface User { id: string }" },
      ],
    });
    assert.ok(!prompt.includes("stale-copy-should-not-appear"));
    assert.ok(prompt.includes("current-body"));
  });

  it("tells the model the already-written file is the contract", () => {
    const prompt = buildRepairPrompt({
      request: "r",
      plan,
      target: plan[1],
      currentContent: "x",
      diagnostics: ["e"],
      generated: [],
    });
    assert.ok(prompt.includes("fix the IMPORTING side"));
  });

  it("respects the token budget when replaying related files", () => {
    const big = "export const pad = `" + "x".repeat(40000) + "`;";
    const prompt = buildRepairPrompt({
      request: "r",
      plan,
      target: plan[1],
      currentContent: "x",
      diagnostics: ["mentions other.ts and types.ts"],
      generated: [
        { path: "src/other.ts", content: big },
        { path: "src/types.ts", content: "export interface User { id: string }" },
      ],
      budgetTokens: 500,
    });
    assert.ok(!prompt.includes("x".repeat(1000)), "the oversized file must be skipped");
    assert.ok(prompt.includes("#### src/types.ts"), "the small file still fits");
  });
});
