import { DiffEntry } from "../shared/types";

export type ReconcileResult =
  | { content: string; mode: "create" | "rewrite" | "splice" }
  | { error: string };

/** Normalize line endings so CRLF/LF differences don't cause false mismatches. */
function normalizeEol(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

/**
 * Reconcile a proposed diff against the file's current on-disk content.
 *
 * An LLM's `before` field is frequently stale, partial, or hallucinated.
 * Writing `after` blindly (the previous behaviour) silently destroyed the
 * rest of the file. This determines what can be written safely:
 *
 *   - before empty        → creation, write `after` as the whole file
 *   - before == current   → full rewrite, write `after` as the whole file
 *   - before inside file  → partial hunk, splice `after` in place
 *   - anything else       → reject rather than corrupt the file
 */
export function reconcileDiff(current: string | undefined, d: DiffEntry): ReconcileResult {
  // No `before` means the agent is creating a file rather than editing one.
  if (d.before.trim() === "") {
    return { content: d.after, mode: "create" };
  }

  if (current === undefined) {
    return {
      error: `diff supplies "before" content but the file does not exist on disk`,
    };
  }

  const cur = normalizeEol(current);
  const before = normalizeEol(d.before);
  const after = normalizeEol(d.after);

  // Whole-file rewrite: `before` is the entire current content.
  if (cur === before || cur.trim() === before.trim()) {
    return { content: d.after, mode: "rewrite" };
  }

  // Partial hunk: `before` occurs verbatim inside the file. Splice `after` in
  // place, preserving everything around it.
  const at = cur.indexOf(before);
  if (at !== -1) {
    if (cur.indexOf(before, at + 1) !== -1) {
      return {
        error: `the "before" text appears more than once in the file; cannot apply unambiguously`,
      };
    }
    return {
      content: cur.slice(0, at) + after + cur.slice(at + before.length),
      mode: "splice",
    };
  }

  return {
    error: `the "before" content does not match the file on disk (stale or hallucinated context); refusing to overwrite`,
  };
}
