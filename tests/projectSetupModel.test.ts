import { strict as assert } from "assert";
import {
  TargetProbe,
  canSubmit,
  composeTargetPath,
  describeNameProblem,
  inspectTarget,
  validateProjectName,
} from "../src/ui/projectSetupModel";

function probe(files: string[], dirs: string[], entries: Record<string, string[]> = {}): TargetProbe {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const fileSet = new Set(files.map(norm));
  const dirSet = new Set(dirs.map(norm));
  return {
    exists: (p) => fileSet.has(norm(p)) || dirSet.has(norm(p)),
    isDirectory: (p) => dirSet.has(norm(p)),
    readDir: (p) => entries[norm(p)] ?? [],
  };
}

describe("validateProjectName", () => {
  it("accepts ordinary names", () => {
    for (const name of ["app", "my-full-stack-app", "spongebob2", "api_v2", "site.next"]) {
      assert.equal(validateProjectName(name), undefined, name);
    }
  });

  it("rejects empty and whitespace-only names", () => {
    assert.equal(validateProjectName(""), "empty");
    assert.equal(validateProjectName("   "), "empty");
  });

  it("rejects path separators and Windows-illegal characters", () => {
    for (const name of ["a/b", "a\\b", "a:b", "a*b", "a?b", 'a"b', "a|b", "a<b"]) {
      assert.equal(validateProjectName(name), "invalid-chars", name);
    }
  });

  it("rejects a leading dot (hidden folder) and a leading separator-ish char", () => {
    assert.equal(validateProjectName(".hidden"), "leading-dot");
    assert.equal(validateProjectName("-leading"), "invalid-chars");
  });

  it("rejects reserved device and tooling names", () => {
    assert.equal(validateProjectName("con"), "reserved");
    assert.equal(validateProjectName("COM1"), "reserved");
    assert.equal(validateProjectName("node_modules"), "reserved");
  });

  it("rejects an overlong name", () => {
    assert.equal(validateProjectName("x".repeat(80)), "too-long");
  });

  it("has a message for every problem", () => {
    for (const p of ["empty", "invalid-chars", "leading-dot", "too-long", "reserved"] as const) {
      assert.ok(describeNameProblem(p).length > 10, p);
    }
  });
});

describe("composeTargetPath", () => {
  it("preserves Windows separators", () => {
    assert.equal(composeTargetPath("D:\\apps", "demo"), "D:\\apps\\demo");
  });
  it("preserves POSIX separators", () => {
    assert.equal(composeTargetPath("/home/me/apps", "demo"), "/home/me/apps/demo");
  });
  it("tolerates a trailing separator on the parent", () => {
    assert.equal(composeTargetPath("D:\\apps\\", "demo"), "D:\\apps\\demo");
  });
  it("handles a missing half", () => {
    assert.equal(composeTargetPath("", "demo"), "demo");
    assert.equal(composeTargetPath("D:\\apps", ""), "D:\\apps");
  });
});

describe("inspectTarget", () => {
  it("has no warnings for a fresh folder under an existing parent", () => {
    const p = probe([], ["D:\\apps"]);
    assert.deepEqual(inspectTarget("D:\\apps\\fresh", "D:\\apps", p), []);
  });

  it("errors when the location is empty or missing", () => {
    const p = probe([], ["D:\\apps"]);
    assert.equal(inspectTarget("", "", p)[0].level, "error");
    assert.equal(inspectTarget("D:\\gone\\x", "D:\\gone", p)[0].level, "error");
  });

  it("errors when the location is a file, not a folder", () => {
    const p = probe(["D:\\apps\\notes.txt"], ["D:\\apps"]);
    const out = inspectTarget("D:\\apps\\notes.txt\\x", "D:\\apps\\notes.txt", p);
    assert.equal(out[0].level, "error");
    assert.match(out[0].message, /not a folder/);
  });

  it("errors when a file already occupies the target name", () => {
    const p = probe(["D:\\apps\\demo"], ["D:\\apps"]);
    const out = inspectTarget("D:\\apps\\demo", "D:\\apps", p);
    assert.equal(out[0].level, "error");
    assert.match(out[0].message, /file with that name/);
  });

  it("warns (but allows) when the target exists and has files — the expensive mistake", () => {
    const p = probe([], ["D:\\apps", "D:\\apps\\demo"], { "d:/apps/demo": ["src", "package.json"] });
    const out = inspectTarget("D:\\apps\\demo", "D:\\apps", p);
    assert.equal(out.length, 1);
    assert.equal(out[0].level, "warning");
    assert.match(out[0].message, /2 item\(s\)/);
    assert.match(out[0].message, /overwrite/);
  });

  it("notes an existing empty folder without alarm", () => {
    const p = probe([], ["D:\\apps", "D:\\apps\\demo"], { "d:/apps/demo": [] });
    const out = inspectTarget("D:\\apps\\demo", "D:\\apps", p);
    assert.equal(out[0].level, "warning");
    assert.match(out[0].message, /empty/);
  });
});

describe("canSubmit", () => {
  it("requires a valid name and no errors", () => {
    assert.equal(canSubmit("demo", []), true);
    assert.equal(canSubmit("", []), false);
    assert.equal(canSubmit("demo", [{ level: "error", message: "x" }]), false);
  });

  it("allows submission over a warning (re-generating into a scratch folder is legitimate)", () => {
    assert.equal(canSubmit("demo", [{ level: "warning", message: "exists" }]), true);
  });
});
