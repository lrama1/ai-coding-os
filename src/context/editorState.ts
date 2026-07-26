/**
 * Editor state — what the user is looking at, as a prompt section and a
 * retrieval signal.
 *
 * "Fix this" means the file in front of the user. Until now no agent could
 * know that: nothing in the pipeline read the active editor, the selection,
 * the open tabs, or the problems panel, so the model was asked to guess the
 * subject of the sentence. These signals are the strongest relevance
 * evidence available and they are nearly free to collect.
 *
 * This module is the vscode-free half: shaping and formatting. The thin
 * collector that touches `vscode.window` lives in `editorStateCollector.ts`.
 * Split so the ranking/formatting logic is unit-testable.
 */

export interface EditorDiagnostic {
  filePath: string;
  line: number;
  severity: "error" | "warning";
  message: string;
}

export interface EditorState {
  /** Workspace-relative path of the active editor's file. */
  activeFile?: string;
  /** The user's selection, verbatim, when reasonably sized. */
  selection?: { text: string; startLine: number; endLine: number };
  /** Lines around the cursor when there is no selection. */
  surrounding?: { text: string; startLine: number; endLine: number };
  /** Workspace-relative paths of other open tabs, most recent first. */
  openFiles: string[];
  /** Current problems for open files (errors first, capped). */
  diagnostics: EditorDiagnostic[];
}

const MAX_SELECTION_CHARS = 6000;
const MAX_SURROUNDING_LINES = 40;
const MAX_OPEN_FILES = 12;
const MAX_DIAGNOSTICS = 25;
const MAX_DIAGNOSTIC_MSG_CHARS = 200;

export const EDITOR_STATE_LIMITS = {
  MAX_SELECTION_CHARS,
  MAX_SURROUNDING_LINES,
  MAX_OPEN_FILES,
  MAX_DIAGNOSTICS,
  MAX_DIAGNOSTIC_MSG_CHARS,
};

/** Clamp a raw state to the prompt-safe limits above. */
export function clampEditorState(state: EditorState): EditorState {
  const out: EditorState = {
    activeFile: state.activeFile,
    openFiles: state.openFiles.slice(0, MAX_OPEN_FILES),
    diagnostics: [...state.diagnostics]
      .sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"))
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => ({
        ...d,
        message:
          d.message.length > MAX_DIAGNOSTIC_MSG_CHARS
            ? d.message.slice(0, MAX_DIAGNOSTIC_MSG_CHARS) + "…"
            : d.message,
      })),
  };
  if (state.selection && state.selection.text.trim() !== "") {
    out.selection = {
      ...state.selection,
      text:
        state.selection.text.length > MAX_SELECTION_CHARS
          ? state.selection.text.slice(0, MAX_SELECTION_CHARS) + "\n…[selection truncated]"
          : state.selection.text,
    };
  }
  if (!out.selection && state.surrounding && state.surrounding.text.trim() !== "") {
    const lines = state.surrounding.text.split("\n");
    out.surrounding = {
      ...state.surrounding,
      text: lines.slice(0, MAX_SURROUNDING_LINES).join("\n"),
    };
  }
  return out;
}

/** Is there anything worth telling the model? */
export function hasEditorSignal(state: EditorState): boolean {
  return !!state.activeFile || state.openFiles.length > 0 || state.diagnostics.length > 0;
}

/**
 * Render the state as a prompt section.
 *
 * Framed as evidence, not instruction: the user's words still win. A prompt
 * naming a different file than the active editor is common ("now do the same
 * to the server") and the model must not be steered back to the active file.
 */
export function formatEditorState(state: EditorState): string {
  const s = clampEditorState(state);
  if (!hasEditorSignal(s)) return "";

  const parts: string[] = ["## Editor state (what the user is currently looking at)"];

  if (s.activeFile) {
    parts.push(`Active file: ${s.activeFile}`);
  }
  if (s.selection && s.activeFile) {
    parts.push(
      `Selected lines ${s.selection.startLine}-${s.selection.endLine} of ${s.activeFile}:\n` +
        "```\n" +
        s.selection.text +
        "\n```"
    );
  } else if (s.surrounding && s.activeFile) {
    parts.push(
      `Code around the cursor (lines ${s.surrounding.startLine}-${s.surrounding.endLine}):\n` +
        "```\n" +
        s.surrounding.text +
        "\n```"
    );
  }
  if (s.openFiles.length > 0) {
    parts.push(`Other open tabs: ${s.openFiles.join(", ")}`);
  }
  if (s.diagnostics.length > 0) {
    const lines = s.diagnostics.map(
      (d) => `- ${d.filePath}:${d.line} [${d.severity}] ${d.message}`
    );
    parts.push(`Current problems in open files:\n${lines.join("\n")}`);
  }
  parts.push(
    "When the request says \"this\", \"here\", or names nothing, it most likely refers to the active file or selection. When the request names something else, follow the request."
  );

  return parts.join("\n\n");
}

/**
 * A retrieval boost for `rankFiles`: the active file outranks everything,
 * open tabs outrank cold files, files with errors are worth a look.
 *
 * Comparison is suffix-based because the ranker sees absolute paths while
 * the editor state carries workspace-relative ones.
 */
export function editorStateBoost(state: EditorState): (filePath: string) => number {
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const active = state.activeFile ? norm(state.activeFile) : undefined;
  const open = new Set(state.openFiles.map(norm));
  const withProblems = new Set(state.diagnostics.map((d) => norm(d.filePath)));

  const matches = (candidate: string, target: string) =>
    candidate === target || candidate.endsWith(`/${target}`) || target.endsWith(`/${candidate}`);

  return (filePath: string): number => {
    const p = norm(filePath);
    let boost = 0;
    if (active && matches(p, active)) boost += 12;
    else if ([...open].some((o) => matches(p, o))) boost += 5;
    if ([...withProblems].some((d) => matches(p, d))) boost += 3;
    return boost;
  };
}
