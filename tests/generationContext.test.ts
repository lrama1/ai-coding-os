import { strict as assert } from "assert";
import {
  clearGenerationRecords,
  formatGenerationContext,
  getGenerationRecord,
  recordGeneration,
} from "../src/execution/generationContext";

describe("generationContext registry", () => {
  beforeEach(() => clearGenerationRecords());

  it("returns what was recorded for a directory", () => {
    recordGeneration("D:/proj/my-app", { request: "build a todo app" });
    const rec = getGenerationRecord("D:/proj/my-app");
    assert.equal(rec?.request, "build a todo app");
  });

  it("is insensitive to separators, trailing slashes, and case", () => {
    recordGeneration("D:\\proj\\My-App\\", { request: "r" });
    assert.ok(getGenerationRecord("d:/proj/my-app"));
  });

  it("resolves a subdirectory to its project's record", () => {
    recordGeneration("D:/proj/my-app", { request: "r" });
    // healBuild runs from the failing package's own directory in a monorepo.
    assert.ok(getGenerationRecord("D:/proj/my-app/client"));
  });

  it("does not match a sibling directory with a shared prefix", () => {
    recordGeneration("D:/proj/my-app", { request: "r" });
    assert.equal(getGenerationRecord("D:/proj/my-app-v2"), undefined);
  });

  it("returns undefined for an unknown directory", () => {
    assert.equal(getGenerationRecord("D:/elsewhere"), undefined);
  });

  it("evicts the oldest record beyond the cap", () => {
    for (let i = 0; i < 12; i++) {
      recordGeneration(`D:/proj/app-${i}`, { request: `r${i}` });
    }
    assert.equal(getGenerationRecord("D:/proj/app-0"), undefined);
    assert.ok(getGenerationRecord("D:/proj/app-11"));
  });

  it("overwrites a re-recorded project", () => {
    recordGeneration("D:/proj/app", { request: "first" });
    recordGeneration("D:/proj/app", { request: "second" });
    assert.equal(getGenerationRecord("D:/proj/app")?.request, "second");
  });
});

describe("formatGenerationContext", () => {
  it("carries the request, notes, and manifest", () => {
    const text = formatGenerationContext({
      request: "build a todo app",
      notes: "uses sqlite",
      manifestText: "- src/db.ts — sqlite wrapper",
      createdAt: Date.now(),
    });
    assert.ok(text.includes("build a todo app"));
    assert.ok(text.includes("Planner notes: uses sqlite"));
    assert.ok(text.includes("- src/db.ts — sqlite wrapper"));
    assert.ok(text.includes("correct the file that deviates from it"));
  });

  it("omits the manifest section when there is none", () => {
    const text = formatGenerationContext({ request: "r", createdAt: Date.now() });
    assert.ok(!text.includes("File manifest"));
  });

  it("respects the character budget", () => {
    const text = formatGenerationContext(
      { request: "r", manifestText: "x".repeat(20000), createdAt: Date.now() },
      1000
    );
    assert.ok(text.length <= 1000 + 50);
    assert.ok(text.includes("[generation context truncated]"));
  });
});
