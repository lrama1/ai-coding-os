import { strict as assert } from "assert";
import { classifyProposedPath, isBroadScope, planWriteScopes } from "../src/orchestration/scopePolicy";

describe("isBroadScope", () => {
  it("recognises the scopes that claim everything", () => {
    for (const s of ["**", "*", "src/**", "**/*", "./**"]) assert.equal(isBroadScope(s), true, s);
  });
  it("does not flag specific scopes", () => {
    for (const s of ["client/**", "packages/renderer/**", "package.json"]) {
      assert.equal(isBroadScope(s), false, s);
    }
  });
});

describe("planWriteScopes", () => {
  const canonical = ["client/**", "frontend/**", "package.json"];

  it("keeps specific declared scopes UNCHANGED — the regression that killed the renderer-library run", () => {
    const plan = planWriteScopes(["packages/questionnaire-renderer/**"], canonical);
    assert.equal(plan.changed, false);
    assert.deepEqual(plan.scopes, ["packages/questionnaire-renderer/**"]);
  });

  it("replaces broad scopes with canonical", () => {
    const plan = planWriteScopes(["**"], canonical);
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.scopes, canonical);
  });

  it("fills in canonical when nothing was declared", () => {
    const plan = planWriteScopes([], canonical);
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.scopes, canonical);
  });

  it("keeps declared scopes when the domain has no canonical set", () => {
    const plan = planWriteScopes(["docs/**"], undefined);
    assert.equal(plan.changed, false);
    assert.deepEqual(plan.scopes, ["docs/**"]);
  });

  it("a mix containing one broad scope is treated as broad", () => {
    const plan = planWriteScopes(["client/**", "**"], canonical);
    assert.deepEqual(plan.scopes, canonical);
  });
});

describe("classifyProposedPath", () => {
  const siblings = [
    { label: "frontend-ui-002", writeScopes: ["client/**", "package.json"] },
    { label: "backend-api-003", writeScopes: ["server/**"] },
  ];

  it("accepts a path inside the worker's own scopes", () => {
    assert.deepEqual(
      classifyProposedPath("packages/renderer/src/types.ts", ["packages/renderer/**"], siblings),
      { verdict: "in-scope" }
    );
  });

  it("allows an unclaimed path outside everyone's scopes", () => {
    assert.deepEqual(
      classifyProposedPath("packages/renderer/vite.config.ts", ["docs/**"], siblings),
      { verdict: "unclaimed" }
    );
  });

  it("rejects a path a concurrent sibling claims, naming the sibling", () => {
    const verdict = classifyProposedPath("client/src/App.tsx", ["packages/renderer/**"], siblings);
    assert.deepEqual(verdict, { verdict: "claimed", claimedBy: "frontend-ui-002" });
  });

  it("treats the root manifest claimed by a sibling as claimed", () => {
    const verdict = classifyProposedPath("package.json", ["packages/renderer/**"], siblings);
    assert.deepEqual(verdict, { verdict: "claimed", claimedBy: "frontend-ui-002" });
  });

  it("normalizes separators before matching", () => {
    assert.deepEqual(
      classifyProposedPath("packages\\renderer\\src\\index.ts", ["packages/renderer/**"], siblings),
      { verdict: "in-scope" }
    );
  });

  it("with no siblings, anything outside own scopes is unclaimed", () => {
    assert.deepEqual(classifyProposedPath("anything/at/all.ts", ["client/**"], []), {
      verdict: "unclaimed",
    });
  });
});
