import { strict as assert } from "assert";
import {
  ShadowFile,
  filesWithDiagnostics,
  formatShadowDiagnostics,
  shadowTypecheck,
} from "../src/execution/shadowTypecheck";

describe("shadowTypecheck", () => {
  it("returns nothing for an empty or non-TS file set", () => {
    assert.deepEqual(shadowTypecheck([]).diagnostics, []);
    const res = shadowTypecheck([{ path: "README.md", content: "# hi" }]);
    assert.equal(res.checkedFiles, 0);
    assert.deepEqual(res.diagnostics, []);
  });

  it("passes a consistent pair of files", () => {
    const files: ShadowFile[] = [
      { path: "src/types.ts", content: "export interface User { id: string; name: string; }\n" },
      {
        path: "src/greet.ts",
        content: `import { User } from "./types";\nexport function greet(u: User): string { return u.name; }\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.deepEqual(res.diagnostics, []);
    assert.equal(res.checkedFiles, 2);
  });

  it("catches a cross-file type mismatch — the failure class this exists for", () => {
    const files: ShadowFile[] = [
      { path: "src/types.ts", content: "export interface User { id: string; name: string; }\n" },
      {
        path: "src/greet.ts",
        // `email` was invented by the generator; the contract has no such field.
        content: `import { User } from "./types";\nexport function greet(u: User): string { return u.email; }\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.ok(res.diagnostics.length > 0, "expected a diagnostic");
    assert.equal(res.diagnostics[0].filePath, "src/greet.ts");
    assert.ok(res.diagnostics[0].message.includes("email"));
  });

  it("catches an import of an export that does not exist", () => {
    const files: ShadowFile[] = [
      { path: "src/util.ts", content: "export function realName(): string { return \"x\"; }\n" },
      {
        path: "src/app.ts",
        content: `import { imaginedName } from "./util";\nexport const v = imaginedName();\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.ok(res.diagnostics.some((d) => d.message.includes("imaginedName")));
  });

  it("ignores bare-specifier package imports — node_modules is not in the shadow world", () => {
    const files: ShadowFile[] = [
      {
        path: "src/server.ts",
        content: `import express from "express";\nconst app: any = express();\nexport { app };\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.deepEqual(res.diagnostics, []);
    assert.ok(res.rawCount > 0, "the raw miss should still have been counted");
  });

  it("ignores Node globals that only exist with @types/node", () => {
    const files: ShadowFile[] = [
      {
        path: "src/env.ts",
        content: `export const port = Number(process.env.PORT ?? 3000);\nexport const dir = __dirname;\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.deepEqual(res.diagnostics, []);
  });

  it("flags a relative import of a file nobody planned", () => {
    const files: ShadowFile[] = [
      {
        path: "src/app.ts",
        content: `import { helper } from "./helpers/missing";\nexport const v = helper;\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.ok(res.diagnostics.some((d) => d.code === 2307));
  });

  it("accepts NodeNext-style .js extension imports of staged .ts files", () => {
    const files: ShadowFile[] = [
      { path: "src/util.ts", content: "export const x = 1;\n" },
      {
        path: "src/app.ts",
        content: `import { x } from "./util.js";\nexport const y = x + 1;\n`,
      },
    ];
    const res = shadowTypecheck(files);
    // The point is only that the import is not reported as missing; strict
    // resolution differences may or may not surface other codes.
    assert.ok(!res.diagnostics.some((d) => d.code === 2307), JSON.stringify(res.diagnostics));
  });

  it("catches strict-mode implicit any inside staged files", () => {
    const files: ShadowFile[] = [
      { path: "src/f.ts", content: "export function f(cb) { return cb(1); }\n" },
    ];
    const res = shadowTypecheck(files);
    assert.ok(res.diagnostics.some((d) => d.code === 7006), JSON.stringify(res.diagnostics));
  });

  it("respects per-file and total caps", () => {
    const noisy = Array.from({ length: 30 }, (_, i) => `export const v${i}: string = ${i};`).join("\n");
    const res = shadowTypecheck([{ path: "src/noisy.ts", content: noisy }], {
      maxPerFile: 3,
      maxDiagnostics: 3,
    });
    assert.equal(res.diagnostics.length, 3);
  });

  it("resolves tsx and json imports among staged files", () => {
    const files: ShadowFile[] = [
      { path: "src/App.tsx", content: `export function App() { return <div>hi</div>; }\n` },
      { path: "src/data.json", content: `{ "a": 1 }` },
      {
        path: "src/main.tsx",
        content: `import { App } from "./App";\nimport data from "./data.json";\nexport const both = { App, a: data.a };\n`,
      },
    ];
    const res = shadowTypecheck(files);
    assert.ok(!res.diagnostics.some((d) => d.code === 2307), JSON.stringify(res.diagnostics));
  });
});

describe("formatShadowDiagnostics / filesWithDiagnostics", () => {
  it("groups by file", () => {
    const diags = [
      { filePath: "a.ts", line: 1, code: 2339, message: "no email" },
      { filePath: "a.ts", line: 9, code: 2304, message: "no name" },
      { filePath: "b.ts", line: 2, code: 2307, message: "no module" },
    ];
    const text = formatShadowDiagnostics(diags);
    assert.ok(text.startsWith("a.ts:"));
    assert.ok(text.includes("b.ts:"));
    assert.ok(text.includes("[TS2339]"));
    assert.deepEqual(filesWithDiagnostics(diags), ["a.ts", "b.ts"]);
  });
});
