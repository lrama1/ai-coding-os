import { strict as assert } from "assert";
import {
  autofixableReference,
  findMissingManifestReferences,
  resolveAgainstManifest,
} from "../src/orchestration/manifestReferences";

describe("resolveAgainstManifest", () => {
  it("resolves relative to the manifest's directory, not the repo root", () => {
    // This is the whole bug: a root README does not satisfy a nested manifest.
    assert.equal(resolveAgainstManifest("backend/pyproject.toml", "README.md"), "backend/README.md");
  });

  it("handles a manifest at the repo root", () => {
    assert.equal(resolveAgainstManifest("pyproject.toml", "README.md"), "README.md");
  });

  it("normalizes ./ and backslashes", () => {
    assert.equal(resolveAgainstManifest("backend\\pyproject.toml", "./docs/README.md"), "backend/docs/README.md");
  });

  it("collapses parent traversal", () => {
    assert.equal(resolveAgainstManifest("backend/pyproject.toml", "../README.md"), "README.md");
  });
});

describe("findMissingManifestReferences", () => {
  it("catches the field failure: nested pyproject readme with only a root README", () => {
    const findings = findMissingManifestReferences([
      { path: "README.md", content: "# root" },
      {
        path: "backend/pyproject.toml",
        content: ['[project]', 'name = "api"', 'readme = "README.md"'].join("\n"),
      },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].field, "readme");
    assert.equal(findings[0].resolvedPath, "backend/README.md");
    // The message must name the consequence, or a repair pass has no reason
    // to treat it as urgent.
    assert.ok(/pip install/.test(findings[0].message));
  });

  it("accepts a readme that sits beside its manifest", () => {
    const findings = findMissingManifestReferences([
      { path: "backend/README.md", content: "# api" },
      { path: "backend/pyproject.toml", content: 'readme = "README.md"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("is case-insensitive about the generated file name", () => {
    // Windows paths routinely differ in case; flagging that would be a false
    // positive that costs a needless repair call.
    const findings = findMissingManifestReferences([
      { path: "backend/readme.md", content: "# api" },
      { path: "backend/pyproject.toml", content: 'readme = "README.md"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("reads the inline-table readme form", () => {
    const findings = findMissingManifestReferences([
      {
        path: "backend/pyproject.toml",
        content: 'readme = { file = "DOCS.md", content-type = "text/markdown" }',
      },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].resolvedPath, "backend/DOCS.md");
  });

  it("catches a missing license file", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'license = { file = "LICENSE" }' },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].field, "license.file");
  });

  it("catches setup.cfg long_description", () => {
    const findings = findMissingManifestReferences([
      { path: "setup.cfg", content: "[metadata]\nlong_description = file: README.rst" },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].resolvedPath, "README.rst");
  });

  it("ignores a license declared as an SPDX string rather than a file", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'license = { text = "MIT" }\nname = "x"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("ignores a URL reference", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'readme = "https://example.com/README.md"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("ignores an absolute path, which is not ours to validate", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'readme = "/etc/readme.md"' },
      { path: "b/pyproject.toml", content: 'readme = "D:\\\\docs\\\\readme.md"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("ignores a manifest with no content yet (plan stage)", () => {
    // Before generation there is nothing to inspect; this must not crash or
    // report a phantom problem.
    assert.deepEqual(findMissingManifestReferences([{ path: "backend/pyproject.toml" }]), []);
  });

  it("reports nothing for a manifest that omits the field", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: '[project]\nname = "x"\nversion = "0.1.0"' },
    ]);
    assert.deepEqual(findings, []);
  });

  it("does not confuse a readme mention in prose with the field", () => {
    const findings = findMissingManifestReferences([
      { path: "pyproject.toml", content: '[project]\ndescription = "see readme = README.md for details"' },
    ]);
    // The rule is line-anchored, so an inline mention is not a declaration.
    assert.deepEqual(findings, []);
  });

  it("reports one finding per manifest in a monorepo", () => {
    const findings = findMissingManifestReferences([
      { path: "backend/pyproject.toml", content: 'readme = "README.md"' },
      { path: "worker/pyproject.toml", content: 'readme = "README.md"' },
    ]);
    assert.deepEqual(findings.map((f) => f.resolvedPath), ["backend/README.md", "worker/README.md"]);
  });

  it("flags ../README.md even when the repo-root README exists", () => {
    // The actual field failure: existence was satisfied, but the reference
    // climbs out of backend/ and setuptools rejects it at install time.
    const findings = findMissingManifestReferences([
      { path: "README.md", content: "# root" },
      {
        path: "backend/pyproject.toml",
        content: ['[project]', 'name = "api"', 'readme = "../README.md"'].join("\n"),
      },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].escapesPackageRoot, true);
    assert.equal(findings[0].resolvedPath, "README.md");
    assert.ok(/escapes the package root/.test(findings[0].message));
  });

  it("flags an out-of-root reference even when no file exists at all", () => {
    const findings = findMissingManifestReferences([
      { path: "backend/pyproject.toml", content: 'readme = "../README.md"' },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].escapesPackageRoot, true);
  });

  it("does not flag an in-package reference that exists", () => {
    const findings = findMissingManifestReferences([
      { path: "backend/README.md", content: "# api" },
      { path: "backend/pyproject.toml", content: 'readme = "README.md"' },
    ]);
    assert.deepEqual(findings, []);
  });
});

describe("autofixableReference", () => {
  it("generates the missing package README", () => {
    const [finding] = findMissingManifestReferences([
      { path: "backend/pyproject.toml", content: 'readme = "README.md"' },
    ]);
    const fix = autofixableReference(finding);
    assert.ok(fix);
    assert.equal(fix!.path, "backend/README.md");
    assert.ok(fix!.content.startsWith("# backend"));
  });

  it("handles .rst and .txt readmes", () => {
    for (const name of ["README.rst", "README.txt"]) {
      const [finding] = findMissingManifestReferences([
        { path: "pkg/pyproject.toml", content: `readme = "${name}"` },
      ]);
      assert.ok(autofixableReference(finding), name);
    }
  });

  it("declines to invent a license file", () => {
    // Picking a licence for the user would be a legal assertion, not a fix.
    const [finding] = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'license = { file = "LICENSE" }' },
    ]);
    assert.equal(autofixableReference(finding), undefined);
  });

  it("declines an arbitrary referenced file", () => {
    const [finding] = findMissingManifestReferences([
      { path: "pyproject.toml", content: 'readme = "docs/overview.md"' },
    ]);
    assert.equal(autofixableReference(finding), undefined);
  });

  it("generates a per-package README beside the manifest for an out-of-root reference", () => {
    const [finding] = findMissingManifestReferences([
      { path: "README.md", content: "# root" },
      { path: "backend/pyproject.toml", content: 'readme = "../README.md"' },
    ]);
    assert.equal(finding.escapesPackageRoot, true);
    const fix = autofixableReference(finding);
    assert.ok(fix);
    // The build cannot use the repo-root README, so the fix lands in backend/.
    assert.equal(fix!.path, "backend/README.md");
    assert.ok(fix!.content.startsWith("# backend"));
  });
});
