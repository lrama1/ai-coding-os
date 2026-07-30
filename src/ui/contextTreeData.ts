import * as vscode from "vscode";
import * as path from "path";
import { ContextManager } from "../context/contextManager";
import { ContextProfile, ContextTreeEntry } from "../shared/types";

/**
 * Data source for the Context accordion section in the sidebar webview.
 *
 * This replaces the native ContextTreeProvider tree view: the webview asks
 * for one directory level at a time (`request-context-tree`) and posts
 * toggles back (`context-toggle`). Keeping the fs walking host-side means
 * the webview stays sandboxed and the inclusion rules live in exactly one
 * place (the active ContextProfile).
 */

const SKIP_NAMES = new Set(["node_modules", "System Volume Information", "out", "dist", "build"]);

/** List one level of the workspace tree with per-entry checked state. */
export async function listContextEntries(
  contextManager: ContextManager,
  parentPath?: string
): Promise<ContextTreeEntry[]> {
  const profile = getActiveOrScratch(contextManager);
  if (!parentPath) {
    // Root level: the workspace folders themselves.
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.map((f) => ({
      name: f.name,
      fsPath: f.uri.fsPath,
      isDir: true,
      checked: profile.included.length === 0 || profile.included.some((g) => match(".", g)),
    }));
  }
  try {
    const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(parentPath));
    const out: ContextTreeEntry[] = [];
    for (const [name, type] of entries) {
      if (name.startsWith(".") || name.startsWith("$") || SKIP_NAMES.has(name)) continue;
      const full = path.join(parentPath, name);
      const rel = relFromWorkspace(full);
      const included = profile.included.length === 0 || profile.included.some((g) => match(rel, g));
      const excluded = profile.excluded.some((g) => match(rel, g));
      out.push({
        name,
        fsPath: full,
        isDir: type === vscode.FileType.Directory,
        checked: !excluded && included,
      });
    }
    // Directories first, then files — same ordering the native tree had.
    out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return out;
  } catch {
    return [];
  }
}

/** Toggle a path's inclusion in the active profile (mirrors the old tree's togglePath). */
export function toggleContextPath(
  contextManager: ContextManager,
  fsPath: string,
  checked: boolean
): void {
  const profile = getActiveOrScratch(contextManager);
  const rel = relFromWorkspace(fsPath);
  if (checked) {
    if (!profile.included.includes(rel)) profile.included.push(rel);
    profile.excluded = profile.excluded.filter((g) => g !== rel);
  } else {
    profile.included = profile.included.filter((g) => g !== rel);
    if (!profile.excluded.includes(rel)) profile.excluded.push(rel);
  }
  contextManager.save(profile);
}

function getActiveOrScratch(contextManager: ContextManager): ContextProfile {
  let p = contextManager.getActive();
  if (!p) {
    p = { id: "scratch", name: "Scratch", included: [], excluded: [], agentVisibility: {} };
    contextManager.setActive(p.id);
    contextManager.save(p);
  }
  return p;
}

function relFromWorkspace(fsPath: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
  if (!folder) return fsPath;
  return path.relative(folder.uri.fsPath, fsPath).replace(/\\/g, "/");
}

function match(s: string, pattern: string): boolean {
  if (!pattern || pattern === ".") return true;
  if (pattern === "*") return true;
  return s === pattern || s.startsWith(pattern + "/") || s.startsWith(pattern);
}
