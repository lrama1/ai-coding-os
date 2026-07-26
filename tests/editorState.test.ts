import { strict as assert } from "assert";
import {
  EditorState,
  clampEditorState,
  editorStateBoost,
  formatEditorState,
  hasEditorSignal,
} from "../src/context/editorState";

function state(over: Partial<EditorState> = {}): EditorState {
  return { openFiles: [], diagnostics: [], ...over };
}

describe("hasEditorSignal", () => {
  it("is false for an empty state", () => {
    assert.equal(hasEditorSignal(state()), false);
  });
  it("is true with an active file, open tabs, or diagnostics", () => {
    assert.equal(hasEditorSignal(state({ activeFile: "a.ts" })), true);
    assert.equal(hasEditorSignal(state({ openFiles: ["b.ts"] })), true);
    assert.equal(
      hasEditorSignal(state({ diagnostics: [{ filePath: "a.ts", line: 1, severity: "error", message: "x" }] })),
      true
    );
  });
});

describe("clampEditorState", () => {
  it("truncates an oversized selection and says so", () => {
    const s = clampEditorState(
      state({ activeFile: "a.ts", selection: { text: "x".repeat(10000), startLine: 1, endLine: 400 } })
    );
    assert.ok(s.selection!.text.length < 10000);
    assert.ok(s.selection!.text.includes("[selection truncated]"));
  });

  it("drops the surrounding block when there is a selection", () => {
    const s = clampEditorState(
      state({
        activeFile: "a.ts",
        selection: { text: "chosen", startLine: 5, endLine: 5 },
        surrounding: { text: "around", startLine: 1, endLine: 10 },
      })
    );
    assert.equal(s.selection!.text, "chosen");
    assert.equal(s.surrounding, undefined);
  });

  it("ignores a whitespace-only selection", () => {
    const s = clampEditorState(
      state({
        activeFile: "a.ts",
        selection: { text: "   \n  ", startLine: 1, endLine: 2 },
        surrounding: { text: "code here", startLine: 1, endLine: 1 },
      })
    );
    assert.equal(s.selection, undefined);
    assert.equal(s.surrounding!.text, "code here");
  });

  it("caps open files and diagnostics, errors first", () => {
    const s = clampEditorState(
      state({
        openFiles: Array.from({ length: 30 }, (_, i) => `f${i}.ts`),
        diagnostics: [
          { filePath: "w.ts", line: 1, severity: "warning", message: "w" },
          ...Array.from({ length: 30 }, (_, i) => ({
            filePath: `e${i}.ts`,
            line: 1,
            severity: "error" as const,
            message: "e",
          })),
        ],
      })
    );
    assert.equal(s.openFiles.length, 12);
    assert.equal(s.diagnostics.length, 25);
    assert.equal(s.diagnostics[0].severity, "error");
  });

  it("truncates very long diagnostic messages", () => {
    const s = clampEditorState(
      state({ diagnostics: [{ filePath: "a.ts", line: 1, severity: "error", message: "m".repeat(500) }] })
    );
    assert.ok(s.diagnostics[0].message.length <= 201);
  });
});

describe("formatEditorState", () => {
  it("returns nothing for an empty state", () => {
    assert.equal(formatEditorState(state()), "");
  });

  it("names the active file and renders the selection with line numbers", () => {
    const text = formatEditorState(
      state({
        activeFile: "src/app.ts",
        selection: { text: "const x = 1;", startLine: 10, endLine: 10 },
      })
    );
    assert.ok(text.includes("Active file: src/app.ts"));
    assert.ok(text.includes("Selected lines 10-10"));
    assert.ok(text.includes("const x = 1;"));
  });

  it("falls back to the cursor area when nothing is selected", () => {
    const text = formatEditorState(
      state({
        activeFile: "src/app.ts",
        surrounding: { text: "function f() {}", startLine: 4, endLine: 6 },
      })
    );
    assert.ok(text.includes("around the cursor (lines 4-6)"));
  });

  it("lists open tabs and problems", () => {
    const text = formatEditorState(
      state({
        activeFile: "a.ts",
        openFiles: ["b.ts", "c.ts"],
        diagnostics: [{ filePath: "b.ts", line: 3, severity: "error", message: "boom" }],
      })
    );
    assert.ok(text.includes("Other open tabs: b.ts, c.ts"));
    assert.ok(text.includes("b.ts:3 [error] boom"));
  });

  it("frames the state as evidence, not instruction", () => {
    const text = formatEditorState(state({ activeFile: "a.ts" }));
    assert.ok(text.includes("When the request names something else, follow the request."));
  });
});

describe("editorStateBoost", () => {
  const boost = editorStateBoost(
    state({
      activeFile: "src/app.ts",
      openFiles: ["src/util.ts"],
      diagnostics: [{ filePath: "src/util.ts", line: 1, severity: "error", message: "x" }],
    })
  );

  it("boosts the active file above open tabs", () => {
    assert.ok(boost("D:/proj/src/app.ts") > boost("D:/proj/src/util.ts"));
  });

  it("matches absolute ranker paths against relative editor paths", () => {
    assert.ok(boost("D:/proj/src/app.ts") >= 12);
  });

  it("adds the problems boost on top of the open-tab boost", () => {
    assert.equal(boost("D:/proj/src/util.ts"), 5 + 3);
  });

  it("gives cold files nothing", () => {
    assert.equal(boost("D:/proj/src/other.ts"), 0);
  });

  it("does not confuse same-named files in different directories", () => {
    assert.equal(boost("D:/proj/server/app.ts"), 0);
  });

  it("is case-insensitive for Windows paths", () => {
    assert.ok(boost("D:/PROJ/SRC/APP.TS") >= 12);
  });
});
