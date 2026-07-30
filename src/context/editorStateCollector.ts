/**
 * The vscode-bound half of editor-state capture. Reads the active editor,
 * visible/open tabs, and the problems panel into a plain `EditorState`.
 * All shaping/formatting logic lives in `editorState.ts` (vscode-free).
 */

import * as vscode from "vscode";
import { EditorState, EditorDiagnostic, EDITOR_STATE_LIMITS } from "./editorState";

function relative(uri: vscode.Uri): string | undefined {
  if (uri.scheme !== "file") return undefined;
  const rel = vscode.workspace.asRelativePath(uri, false);
  // asRelativePath returns the input unchanged for files outside the
  // workspace; those are not useful retrieval signals.
  return rel !== uri.fsPath ? rel.replace(/\\/g, "/") : undefined;
}

/** Snapshot what the user is looking at right now. Never throws. */
export function collectEditorState(): EditorState {
  const state: EditorState = { openFiles: [], diagnostics: [] };
  try {
    const active = vscode.window.activeTextEditor;
    if (active && !active.document.isUntitled) {
      state.activeFile = relative(active.document.uri);
      if (state.activeFile) {
        const sel = active.selection;
        if (sel && !sel.isEmpty) {
          state.selection = {
            text: active.document.getText(sel),
            startLine: sel.start.line + 1,
            endLine: sel.end.line + 1,
          };
        } else if (sel) {
          // No selection: a window around the cursor still says where in
          // the file the user is working.
          const half = Math.floor(EDITOR_STATE_LIMITS.MAX_SURROUNDING_LINES / 2);
          const start = Math.max(0, sel.active.line - half);
          const end = Math.min(active.document.lineCount - 1, sel.active.line + half);
          state.surrounding = {
            text: active.document.getText(
              new vscode.Range(start, 0, end, active.document.lineAt(end).text.length)
            ),
            startLine: start + 1,
            endLine: end + 1,
          };
        }
      }
    }

    // Open tabs across all groups, active-group first. Tab order is the
    // closest available proxy for "recently relevant".
    const seen = new Set<string>();
    const groups = [...vscode.window.tabGroups.all].sort(
      (a, b) => Number(b.isActive) - Number(a.isActive)
    );
    for (const group of groups) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (input instanceof vscode.TabInputText) {
          const rel = relative(input.uri);
          if (rel && rel !== state.activeFile && !seen.has(rel)) {
            seen.add(rel);
            state.openFiles.push(rel);
          }
        }
      }
    }

    // Problems for the active file and open tabs only — workspace-wide
    // diagnostics would drag in pre-existing debt from files the request
    // has nothing to do with.
    const openSet = new Set([state.activeFile, ...state.openFiles].filter(Boolean));
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      const rel = relative(uri);
      if (!rel || !openSet.has(rel)) continue;
      for (const d of diags) {
        if (d.severity !== vscode.DiagnosticSeverity.Error && d.severity !== vscode.DiagnosticSeverity.Warning) {
          continue;
        }
        const entry: EditorDiagnostic = {
          filePath: rel,
          line: d.range.start.line + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning",
          message: d.message,
        };
        state.diagnostics.push(entry);
      }
    }

    // Uncommitted git changes: the user's working set. Read from the
    // built-in Git extension's API — no child process, no git binary
    // dependency of our own.
    state.gitChanges = collectGitChanges();
  } catch {
    // Editor state is an enhancement. A collector failure must never
    // degrade a run below what it was before this feature existed.
  }
  return state;
}

/**
 * Working-tree + index changes from the built-in Git extension. Returns
 * undefined when the extension is missing/inactive or there is no repo —
 * callers treat that as "no signal", not as "clean tree".
 */
function collectGitChanges(): Array<{ filePath: string; status: string }> | undefined {
  try {
    const gitExt = vscode.extensions.getExtension("vscode.git");
    if (!gitExt?.isActive) return undefined;
    const api = gitExt.exports?.getAPI?.(1);
    if (!api || api.repositories.length === 0) return undefined;

    // Status enum of the Git extension API (subset we care about).
    const statusName = (s: number): string => {
      switch (s) {
        case 0: // INDEX_MODIFIED
        case 5: // MODIFIED
          return "modified";
        case 1: // INDEX_ADDED
          return "added";
        case 2: // INDEX_DELETED
        case 6: // DELETED
          return "deleted";
        case 3: // INDEX_RENAMED
          return "renamed";
        case 7: // UNTRACKED
          return "untracked";
        default:
          return "changed";
      }
    };

    const out: Array<{ filePath: string; status: string }> = [];
    const seen = new Set<string>();
    for (const repo of api.repositories) {
      for (const change of [...repo.state.workingTreeChanges, ...repo.state.indexChanges]) {
        const rel = relative(change.uri);
        if (!rel || seen.has(rel)) continue;
        seen.add(rel);
        out.push({ filePath: rel, status: statusName(change.status) });
      }
    }
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}
