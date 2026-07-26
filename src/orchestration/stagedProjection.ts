/**
 * Staged-diff projection — see the post-apply world before anything is applied.
 *
 * Non-scaffold edits are staged for approval and verified only afterwards,
 * so the first compiler contact — and the first ambiguous-SEARCH rejection —
 * used to land after the user had already said yes. Every problem found
 * there costs a human round-trip: fix proposed → approve again → verify
 * again. This module applies the staged diffs to in-memory copies of the
 * current files (through the same `reconcileDiff` used at apply time, so the
 * projection cannot disagree with reality), which lets the host typecheck
 * the outcome and repair it while the run is still the model's problem
 * rather than the user's.
 *
 * No `vscode` import — unit tested directly.
 */

import { DiffEntry } from "../shared/types";
import { reconcileDiff } from "./diffReconciler";
import { ShadowDiagnostic } from "../execution/shadowTypecheck";

export interface ProjectedFile {
  path: string;
  content: string;
}

export interface ProjectionRejection {
  path: string;
  error: string;
}

export interface DiffProjection {
  /** Post-apply content per file (only files the diffs touch). */
  projected: ProjectedFile[];
  /** Pre-apply content of the same files (absent for creations). */
  originals: ProjectedFile[];
  /** Diffs that would be rejected at apply time, found now instead. */
  rejected: ProjectionRejection[];
}

/**
 * Apply staged diffs to in-memory copies of the current files.
 *
 * Mirrors `Guardrails.applyApproved` exactly — same ordering, same
 * `searchFrom` offset tracking, same rejection rules — because a projection
 * that is more forgiving than the real apply would "verify" edits that then
 * fail on disk.
 *
 * `readFile` returns the current content for a diff's `filePath`, or
 * undefined when the file does not exist (a creation).
 */
export async function projectDiffs(
  diffs: DiffEntry[],
  readFile: (path: string) => Promise<string | undefined>
): Promise<DiffProjection> {
  const projected = new Map<string, string>();
  const originals = new Map<string, string>();
  const rejected: ProjectionRejection[] = [];
  const consumedUpTo = new Map<string, number>();

  for (const d of diffs) {
    let current: string | undefined;
    if (projected.has(d.filePath)) {
      // A later block for a file already projected must see the projection,
      // not the disk — blocks arrive in file order and build on each other.
      current = projected.get(d.filePath);
    } else {
      try {
        current = await readFile(d.filePath);
      } catch {
        current = undefined;
      }
      if (current !== undefined) originals.set(d.filePath, current);
    }

    const result = reconcileDiff(current, d, { searchFrom: consumedUpTo.get(d.filePath) });
    if ("error" in result) {
      rejected.push({ path: d.filePath, error: result.error });
      continue;
    }
    projected.set(d.filePath, result.content);
    if (result.matchEnd === undefined) consumedUpTo.delete(d.filePath);
    else consumedUpTo.set(d.filePath, result.matchEnd);
  }

  return {
    projected: [...projected].map(([path, content]) => ({ path, content })),
    originals: [...originals].map(([path, content]) => ({ path, content })),
    rejected,
  };
}

/** Import specifiers that point at sibling files rather than packages. */
const RELATIVE_IMPORT_RE =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;

const IMPORT_SUFFIXES = ["", ".ts", ".tsx", ".d.ts", "/index.ts", "/index.tsx"];

function resolveRelative(fromFile: string, specifier: string): string {
  const dir = fromFile.replace(/\\/g, "/").split("/").slice(0, -1);
  const out = [...dir];
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/**
 * Read the files that the projected files import, one hop, from disk.
 *
 * A typecheck of edited files alone misses the commonest error class — the
 * edit contradicts a type declared in a file it imports — so the imported
 * neighbours have to be in the shadow compilation. One hop is enough: the
 * contradiction is between the edit and what it directly touches. Files
 * already in `have` are skipped; the count is capped because an edit to a
 * barrel file could otherwise pull in half the project.
 */
export async function collectImportNeighbours(
  projected: ProjectedFile[],
  have: Set<string>,
  readFile: (path: string) => Promise<string | undefined>,
  maxFiles = 40
): Promise<ProjectedFile[]> {
  const out: ProjectedFile[] = [];
  const attempted = new Set<string>();

  for (const file of projected) {
    if (!/\.(ts|tsx)$/.test(file.path)) continue;
    for (const match of file.content.matchAll(RELATIVE_IMPORT_RE)) {
      if (out.length >= maxFiles) return out;
      const base = resolveRelative(file.path, match[1]);
      // NodeNext-style ".js" imports refer to the ".ts" source.
      const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
      for (const root of [base, stripped]) {
        // Membership first, disk second: a candidate already in the set
        // satisfies the import without costing a read, even when an earlier
        // (extensionless) candidate would miss on disk.
        let found = IMPORT_SUFFIXES.some((suffix) => have.has(root + suffix));
        if (!found) {
          for (const suffix of IMPORT_SUFFIXES) {
            const candidate = root + suffix;
            if (attempted.has(candidate)) continue;
            attempted.add(candidate);
            let content: string | undefined;
            try {
              content = await readFile(candidate);
            } catch {
              content = undefined;
            }
            if (content !== undefined) {
              out.push({ path: candidate, content });
              have.add(candidate);
              found = true;
              break;
            }
          }
        }
        if (found) break;
      }
    }
  }
  return out;
}

/**
 * The diagnostics present after the edits that were not present before.
 *
 * Keyed by file + code + message, NOT line: an insertion shifts every later
 * line, and treating a shifted pre-existing error as new would send a repair
 * agent off to fix code the edits never touched.
 */
export function newDiagnostics(
  baseline: ShadowDiagnostic[],
  after: ShadowDiagnostic[]
): ShadowDiagnostic[] {
  const known = new Set(baseline.map((d) => `${d.filePath}|${d.code}|${d.message}`));
  return after.filter((d) => !known.has(`${d.filePath}|${d.code}|${d.message}`));
}
