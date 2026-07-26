import { strict as assert } from "assert";
import { PmProbeIo, detectPackageManager, normalizeDriveLetter } from "../src/execution/packageManager";
import { detectEnvironmentProblem } from "../src/execution/buildDiagnostics";

function io(files: Record<string, string | true>): PmProbeIo {
  const norm = (p: string) => p.replace(/\\/g, "/");
  return {
    exists: (p) => files[norm(p)] !== undefined,
    readFile: (p) => {
      const v = files[norm(p)];
      return typeof v === "string" ? v : undefined;
    },
  };
}

describe("detectPackageManager", () => {
  it("prefers lockfiles when they exist", () => {
    assert.equal(detectPackageManager("d:/proj", io({ "d:/proj/pnpm-lock.yaml": true })), "pnpm");
    assert.equal(detectPackageManager("d:/proj", io({ "d:/proj/yarn.lock": true })), "yarn");
    assert.equal(detectPackageManager("d:/proj", io({ "d:/proj/package-lock.json": true })), "npm");
  });

  it("detects a pnpm workspace WITHOUT a lockfile — the freshly generated case", () => {
    // question-02 failed exactly here: pnpm-workspace.yaml existed, no lock
    // file yet, and npm install left every member without node_modules.
    assert.equal(
      detectPackageManager("d:/proj", io({ "d:/proj/pnpm-workspace.yaml": true })),
      "pnpm"
    );
  });

  it("reads the packageManager field", () => {
    const files = { "d:/proj/package.json": JSON.stringify({ packageManager: "pnpm@9.0.0" }) };
    assert.equal(detectPackageManager("d:/proj", io(files)), "pnpm");
  });

  it("treats workspace:* ranges as pnpm", () => {
    const files = {
      "d:/proj/package.json": JSON.stringify({ dependencies: { "@q/schema": "workspace:*" } }),
    };
    assert.equal(detectPackageManager("d:/proj", io(files)), "pnpm");
  });

  it("walks up from a workspace member to the root's declaration", () => {
    const files = { "d:/proj/pnpm-workspace.yaml": true as const };
    assert.equal(detectPackageManager("d:/proj/packages/renderer", io(files)), "pnpm");
  });

  it("defaults to npm when nothing declares otherwise", () => {
    const files = { "d:/proj/package.json": JSON.stringify({ name: "x" }) };
    assert.equal(detectPackageManager("d:/proj", io(files)), "npm");
  });

  it("a lockfile at the member level beats a declaration above it", () => {
    const files = {
      "d:/proj/packages/lib/package-lock.json": true as const,
      "d:/proj/pnpm-workspace.yaml": true as const,
    };
    assert.equal(detectPackageManager("d:/proj/packages/lib", io(files)), "npm");
  });
});

describe("normalizeDriveLetter", () => {
  it("uppercases a lowercase Windows drive", () => {
    assert.equal(normalizeDriveLetter("d:\\proj\\x"), "D:\\proj\\x");
    assert.equal(normalizeDriveLetter("d:/proj"), "D:/proj");
  });
  it("leaves other paths alone", () => {
    assert.equal(normalizeDriveLetter("/home/u/proj"), "/home/u/proj");
    assert.equal(normalizeDriveLetter("D:/proj"), "D:/proj");
  });
});

describe("detectEnvironmentProblem", () => {
  it("recognises the Windows 'not recognized' failure", () => {
    const out = detectEnvironmentProblem(
      "packages/questionnaire-renderer build: 'vite' is not recognized as an internal or external command,\noperable program or batch file."
    );
    assert.ok(out);
    assert.ok(out!.detail.includes("'vite'"));
  });

  it("recognises the POSIX 'command not found' failure", () => {
    const out = detectEnvironmentProblem("sh: 1: vite: command not found");
    assert.ok(out);
    assert.ok(out!.detail.includes("'vite'"));
  });

  it("recognises pnpm's missing node_modules warning", () => {
    const out = detectEnvironmentProblem(
      "WARN   Local package.json exists, but node_modules missing, did you mean to install?"
    );
    assert.ok(out);
    assert.ok(/node_modules/.test(out!.detail));
  });

  it("returns nothing for a compiler failure", () => {
    const out = detectEnvironmentProblem(
      "src/App.tsx(3,1): error TS2304: Cannot find name 'foo'."
    );
    assert.equal(out, undefined);
  });

  it("returns nothing for an ordinary test failure", () => {
    assert.equal(detectEnvironmentProblem("2 passed, 1 failed"), undefined);
  });
});
