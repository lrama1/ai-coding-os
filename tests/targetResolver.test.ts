import { strict as assert } from "assert";
import {
  TargetFs,
  extractAbsolutePaths,
  findProjectRoot,
  inferTargetDirFromPrompt,
} from "../src/orchestration/targetResolver";

/** Fake filesystem over a set of file paths (Windows-style). */
function fakeFs(files: string[], dirs: string[]): TargetFs {
  const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const fileSet = new Set(files.map(norm));
  const dirSet = new Set(dirs.map(norm));
  return {
    exists: (p) => fileSet.has(norm(p)) || dirSet.has(norm(p)),
    isDirectory: (p) => dirSet.has(norm(p)),
  };
}

const PIP_ERROR = `When I try to install the server dependencies I get:
  File "D:\\MyStuff\\ai-os-sample-projects\\spongebob2\\server\\pyproject.toml", line 38
tomllib.TOMLDecodeError: Invalid statement (at line 38, column 1)
error: subprocess-exited-with-error`;

describe("extractAbsolutePaths", () => {
  it("pulls Windows paths out of a traceback, stripping punctuation and line refs", () => {
    const paths = extractAbsolutePaths(PIP_ERROR);
    assert.ok(paths.some((p) => p.toLowerCase().includes("spongebob2\\server\\pyproject.toml")));
  });

  it("strips compiler-style :line:col suffixes", () => {
    const paths = extractAbsolutePaths("error at C:\\proj\\src\\main.ts:14:7 something");
    assert.deepEqual(paths, ["C:\\proj\\src\\main.ts"]);
  });

  it("finds POSIX paths under known roots only", () => {
    const paths = extractAbsolutePaths('File "/home/me/apps/demo/server/app.py", line 3');
    assert.deepEqual(paths, ["/home/me/apps/demo/server/app.py"]);
    assert.deepEqual(extractAbsolutePaths("GET /api/users returned 500"), []);
  });

  it("dedupes and caps candidates", () => {
    const text = Array.from({ length: 20 }, (_, i) => `D:\\p\\f${i}.ts`).join(" ") + " D:\\p\\f0.ts";
    assert.ok(extractAbsolutePaths(text).length <= 8);
  });
});

describe("findProjectRoot", () => {
  const fs = fakeFs(
    ["D:\\apps\\spongebob2\\server\\pyproject.toml", "D:\\apps\\spongebob2\\client\\package.json"],
    ["D:\\apps", "D:\\apps\\spongebob2", "D:\\apps\\spongebob2\\server", "D:\\apps\\spongebob2\\client", "D:\\apps\\spongebob2\\server\\app"]
  );

  it("walks up from a file to the nearest marker directory", () => {
    assert.equal(
      findProjectRoot("D:\\apps\\spongebob2\\server\\app\\main.py", fs),
      "D:\\apps\\spongebob2\\server"
    );
  });

  it("returns the directory itself when it holds a marker", () => {
    assert.equal(findProjectRoot("D:\\apps\\spongebob2\\server", fs), "D:\\apps\\spongebob2\\server");
  });

  it("returns undefined when nothing marks a project", () => {
    const bare = fakeFs([], ["D:\\misc", "D:\\misc\\stuff"]);
    assert.equal(findProjectRoot("D:\\misc\\stuff\\note.txt", bare), undefined);
  });
});

describe("inferTargetDirFromPrompt", () => {
  const fs = fakeFs(
    ["D:\\apps\\spongebob2\\server\\pyproject.toml", "D:\\apps\\spongebob2\\server\\app\\main.py", "D:\\apps\\spongebob2\\package.json"],
    ["D:\\apps", "D:\\apps\\spongebob2", "D:\\apps\\spongebob2\\server", "D:\\apps\\spongebob2\\server\\app"]
  );

  it("prefers the last generated project when a quoted path is inside it (the field case)", () => {
    const prompt = PIP_ERROR.replace(/D:\\MyStuff\\ai-os-sample-projects/g, "D:\\apps");
    const target = inferTargetDirFromPrompt(prompt, fs, {
      preferredRoot: "D:\\apps\\spongebob2",
      workspaceRoots: ["D:\\other\\stackover-03"],
    });
    assert.equal(target, "D:\\apps\\spongebob2");
  });

  it("falls back to the quoted path's own project root without a preferred root", () => {
    const target = inferTargetDirFromPrompt(
      'File "D:\\apps\\spongebob2\\server\\app\\main.py", line 3, in <module>',
      fs,
      { workspaceRoots: ["D:\\other\\stackover-03"] }
    );
    assert.equal(target, "D:\\apps\\spongebob2\\server");
  });

  it("returns undefined when quoted paths are inside the open workspace", () => {
    const target = inferTargetDirFromPrompt(
      "error in D:\\apps\\spongebob2\\server\\app\\main.py",
      fs,
      { workspaceRoots: ["D:\\apps\\spongebob2"] }
    );
    assert.equal(target, undefined);
  });

  it("returns undefined when no quoted path exists on disk", () => {
    const target = inferTargetDirFromPrompt("error in E:\\gone\\project\\main.py", fs, {});
    assert.equal(target, undefined);
  });

  it("returns undefined for prompts without absolute paths", () => {
    assert.equal(inferTargetDirFromPrompt("pip install fails with a TOML parse error", fs, {}), undefined);
  });
});
