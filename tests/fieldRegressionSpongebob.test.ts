import { strict as assert } from "assert";
import { findMissingManifestReferences, autofixableReference } from "../src/orchestration/manifestReferences";

/**
 * Regression for the real generated project (spongebob-001, 2026-07-29).
 *
 * The manifest below is the ACTUAL generated pyproject.toml that broke
 * `pip install -e ".[dev]"` with:
 *   OSError: Readme file does not exist: README.md
 *
 * The generated tree had exactly one README, at the repository root, while
 * the manifest lived in `backend/`. Hatchling resolves `readme` relative to
 * the manifest, so the root file never satisfied it.
 */
const GENERATED_PYPROJECT = `[build-system]
requires = ["hatchling>=1.25.0"]
build-backend = "hatchling.build"

[project]
name = "spongebob-001-backend"
version = "0.1.0"
description = "FastAPI backend for the Spongebob conversation workspace."
readme = "README.md"
requires-python = ">=3.11"
license = { text = "MIT" }
authors = [
  { name = "Spongebob 001 Contributors" }
]
dependencies = [
  "fastapi>=0.115.0,<1.0.0",
  "uvicorn[standard]>=0.32.0,<1.0.0"
]

[tool.hatch.build.targets.wheel]
packages = ["app"]
`;

describe("field regression — spongebob-001 pip install failure", () => {
  /** The generated tree as it actually shipped: README only at the root. */
  const brokenTree = [
    { path: "README.md", content: "# Spongebob 001" },
    { path: "backend/pyproject.toml", content: GENERATED_PYPROJECT },
    { path: "backend/app/main.py", content: "app = None" },
    { path: "client/package.json", content: "{}" },
  ];

  it("detects the exact failure the user hit", () => {
    const findings = findMissingManifestReferences(brokenTree);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].manifestPath, "backend/pyproject.toml");
    assert.equal(findings[0].resolvedPath, "backend/README.md");
  });

  it("auto-fixes it by generating the package README", () => {
    const [finding] = findMissingManifestReferences(brokenTree);
    const fix = autofixableReference(finding)!;
    assert.equal(fix.path, "backend/README.md");
    // And the fixed tree must then be clean.
    const fixedTree = [...brokenTree, fix];
    assert.deepEqual(findMissingManifestReferences(fixedTree), []);
  });

  it("does not flag the license, which is declared as text not a file", () => {
    // `license = { text = "MIT" }` needs no file; flagging it would be a
    // false positive on a perfectly valid manifest.
    const findings = findMissingManifestReferences(brokenTree);
    assert.ok(!findings.some((f) => f.field.startsWith("license")));
  });
});
