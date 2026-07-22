import { strict as assert } from "assert";
import { assessRisk } from "../src/orchestration/riskScoring";

describe("Risk scoring", () => {
  it("scores low risk for a small, non-sensitive diff", () => {
    const risk = assessRisk([
      {
        filePath: "src/foo.ts",
        before: "const x = 1;",
        after: "const x = 2;",
        approved: false,
      },
    ]);
    assert.equal(risk.level, "low");
    assert.ok(risk.score < 0.3);
  });

  it("scores high risk for many files including sensitive paths", () => {
    const diffs = Array.from({ length: 15 }, (_, i) => ({
      filePath: `src/file${i}.ts`,
      before: "old",
      after: "new".repeat(2000),
      approved: false,
    }));
    diffs.push({
      filePath: "package.json",
      before: "{}",
      after: '{"name":"test"}',
      approved: false,
    });
    const risk = assessRisk(diffs);
    assert.equal(risk.level, "high");
    assert.ok(risk.score >= 0.6);
    assert.ok(risk.factors.some((f) => f.includes("sensitive")));
  });

  it("scores medium risk for a handful of large diffs", () => {
    const risk = assessRisk([
      {
        filePath: "src/a.ts",
        before: "x".repeat(100),
        after: "y".repeat(6000),
        approved: false,
      },
      {
        filePath: "src/b.ts",
        before: "x".repeat(100),
        after: "y".repeat(6000),
        approved: false,
      },
    ]);
    assert.ok(risk.score >= 0.15);
    assert.ok(risk.factors.some((f) => f.includes("large diffs")));
  });

  it("flags file deletions", () => {
    const risk = assessRisk([
      {
        filePath: "src/old.ts",
        before: "old content",
        after: "",
        approved: false,
      },
    ]);
    assert.ok(risk.factors.some((f) => f.includes("deletions")));
  });
});
