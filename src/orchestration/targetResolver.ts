/**
 * Target-project resolution from the prompt text.
 *
 * A pasted error trace names its files with absolute paths —
 * `D:\...\spongebob2\server\pyproject.toml` in a pip traceback, a Windows
 * or POSIX path in a compiler error. That is the single strongest signal
 * for WHICH project the user is talking about, and it used to be ignored:
 * follow-up target detection only searched the conversation history for
 * the last generated directory, so a fresh conversation about a generated
 * project resolved no target and the agents worked against the open
 * workspace instead ("the accessible workspace is X, not Y").
 *
 * Filesystem access is injected — no `vscode` import, unit tested directly.
 */

import { stacks } from "../execution/stackRegistry";

export interface TargetFs {
  exists(p: string): boolean;
  isDirectory(p: string): boolean;
  /**
   * Entry names of a directory. Optional: only needed to recognise stacks
   * whose project file is named after the project (`App.csproj`) rather than
   * being a fixed name. Without it those roots are simply not detected.
   */
  listDir?(p: string): string[];
}

/**
 * Files that mark a directory as a project root: every stack's own markers
 * (from the registry, so a new language needs no edit here) plus the
 * VCS/workspace markers no single stack owns.
 */
const PROJECT_MARKERS = [
  ...stacks.projectMarkerNames(),
  ".git",
  "pnpm-workspace.yaml",
];

/** Extensions that mark a project root when the file name varies (.csproj). */
const PROJECT_MARKER_EXTENSIONS = stacks.projectMarkerExtensions();

const MAX_WALK_UP = 6;
const MAX_PATHS_CONSIDERED = 8;

/** Absolute path candidates mentioned in free text (Windows and POSIX). */
export function extractAbsolutePaths(text: string): string[] {
  const out: string[] = [];
  // Windows: drive letter + backslash or forward slash path. Stop at
  // whitespace, quotes, and bracket/paren closers that commonly wrap paths
  // in error output. A trailing :<line>:<col> from a compiler is stripped.
  const windows = text.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|)\]},;]+/g);
  for (const m of windows) out.push(m[0]);
  // POSIX: only well-known roots — a bare "/" pattern would match URL paths
  // and option syntax all over a traceback.
  const posix = text.matchAll(/(?:^|[\s"'`(=])(\/(?:home|Users|opt|srv|var|tmp|mnt|workspaces?)\/[^\s"'`<>|)\]},;]+)/gm);
  for (const m of posix) out.push(m[1]);
  return out
    .map((p) => p.replace(/[.,:;]+$/, "").replace(/:\d+(:\d+)?$/, ""))
    .filter((p, i, all) => all.indexOf(p) === i)
    .slice(0, MAX_PATHS_CONSIDERED);
}

function dirnameOf(p: string): string {
  const norm = p.replace(/\//g, "\\");
  const idx = Math.max(norm.lastIndexOf("\\"), p.lastIndexOf("/"));
  return idx > 2 ? p.slice(0, idx) : p;
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
}

/** Walk up from a path to the nearest directory holding a project marker. */
export function findProjectRoot(startPath: string, fs: TargetFs): string | undefined {
  let dir = fs.isDirectory(startPath) ? startPath : dirnameOf(startPath);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    if (!dir || !fs.isDirectory(dir)) return undefined;
    if (PROJECT_MARKERS.some((marker) => fs.exists(joinPath(dir, marker)))) return dir;
    if (hasMarkerByExtension(dir, fs)) return dir;
    const parent = dirnameOf(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** A project file whose name varies (`App.csproj`) still marks a root. */
function hasMarkerByExtension(dir: string, fs: TargetFs): boolean {
  if (PROJECT_MARKER_EXTENSIONS.length === 0 || !fs.listDir) return false;
  let entries: string[];
  try {
    entries = fs.listDir(dir);
  } catch {
    return false;
  }
  return entries.some((entry) => {
    const lower = entry.toLowerCase();
    return PROJECT_MARKER_EXTENSIONS.some((ext) => lower.endsWith(ext));
  });
}

/**
 * Infer the project a prompt is about from the absolute paths it quotes.
 *
 * Preference order:
 *  1. A path inside `preferredRoot` (the last generated project) — the
 *     traceback confirming the follow-up is about that project.
 *  2. The project root of the first quoted path that exists on disk.
 *
 * Paths inside `workspaceRoots` are ignored: the workspace is already the
 * default working set, and returning it would wrongly narrow scopes.
 */
export function inferTargetDirFromPrompt(
  prompt: string,
  fs: TargetFs,
  opts: { preferredRoot?: string; workspaceRoots?: string[] } = {}
): string | undefined {
  const candidates = extractAbsolutePaths(prompt).filter((p) => fs.exists(p));
  if (candidates.length === 0) return undefined;

  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const inside = (child: string, parent: string) => {
    const c = norm(child);
    const p = norm(parent);
    return c === p || c.startsWith(`${p}/`);
  };
  const inWorkspace = (p: string) => (opts.workspaceRoots ?? []).some((root) => root && inside(p, root));

  // 1. A quoted path inside the last generated project settles it.
  if (opts.preferredRoot && fs.isDirectory(opts.preferredRoot)) {
    if (candidates.some((p) => inside(p, opts.preferredRoot!))) return opts.preferredRoot;
  }

  // 2. Otherwise the nearest project root of any quoted path outside the
  //    open workspace.
  for (const candidate of candidates) {
    if (inWorkspace(candidate)) continue;
    const root = findProjectRoot(candidate, fs);
    if (root && !inWorkspace(root)) return root;
  }
  return undefined;
}
