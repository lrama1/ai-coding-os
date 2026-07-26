import { DiffEntry } from "../shared/types";

export interface ReconcileOptions {
  /**
   * Offset in the file that an earlier block for this same file already
   * consumed. Blocks for one file arrive in the order the model wrote them,
   * which is the order they appear in the file, so anything before this point
   * has already been dealt with and cannot be the target of a later block.
   */
  searchFrom?: number;
}

export type ReconcileResult =
  | {
      content: string;
      mode: "create" | "rewrite" | "splice";
      /**
       * Offset just past the replacement in `content`. Feed it back as the
       * next block's `searchFrom` so a run of edits to one file walks
       * forwards instead of re-matching text it already rewrote.
       */
      matchEnd?: number;
    }
  | { error: string };

/** Normalize line endings so CRLF/LF differences don't cause false mismatches. */
function normalizeEol(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

/** Every offset at which `needle` occurs in `haystack`. */
function allOccurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) {
    out.push(i);
  }
  return out;
}

/** True when the match begins at the start of a line and ends at the end of one. */
function isLineAligned(haystack: string, at: number, length: number): boolean {
  const end = at + length;
  const startsLine = at === 0 || haystack[at - 1] === "\n";
  const endsLine = end === haystack.length || haystack[end] === "\n";
  return startsLine && endsLine;
}

/**
 * Pick which occurrence a block meant, or `undefined` when that cannot be
 * decided.
 *
 * Both narrowing rules only ever *remove* candidates; neither guesses. If two
 * genuine, indistinguishable targets remain the block is ambiguous and the
 * caller must reject it — editing the wrong one of two identical sites is a
 * silent wrong answer, which is worse than a reported failure.
 */
function chooseOccurrence(
  cur: string,
  before: string,
  occurrences: number[],
  searchFrom?: number
): number | undefined {
  if (occurrences.length === 1) return occurrences[0];

  // A model quoting a hunk out of a file quotes whole lines. A match that
  // starts or ends mid-line is a coincidence — `  }` inside `  })` — and
  // counting it as a rival makes an otherwise unambiguous edit fail.
  const aligned = occurrences.filter((at) => isLineAligned(cur, at, before.length));
  const candidates = aligned.length > 0 ? aligned : occurrences;
  if (candidates.length === 1) return candidates[0];

  // Several real matches, but an earlier block for this file already consumed
  // part of it. Blocks are emitted in file order, so only what follows is
  // still in play.
  if (searchFrom !== undefined) {
    const remaining = candidates.filter((at) => at >= searchFrom);
    if (remaining.length === 1) return remaining[0];
  }

  return undefined;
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
export function reconcileDiff(
  current: string | undefined,
  d: DiffEntry,
  opts: ReconcileOptions = {}
): ReconcileResult {
  // No `before` means the agent is creating a file rather than editing one.
  if (d.before.trim() === "") {
    // ...unless the file already has content, in which case the model got the
    // project state wrong and `after` replaces everything that was there.
    // Calling that a "create" in the audit trail hides a destructive write
    // behind the most harmless-sounding word available.
    const replacesExistingContent = current !== undefined && current.trim() !== "";
    return { content: d.after, mode: replacesExistingContent ? "rewrite" : "create" };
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
  const occurrences = allOccurrences(cur, before);
  if (occurrences.length === 0) {
    return {
      error: `the "before" content does not match the file on disk (stale or hallucinated context); refusing to overwrite`,
    };
  }

  const at = chooseOccurrence(cur, before, occurrences, opts.searchFrom);
  if (at === undefined) {
    const firstLine = before.split("\n", 1)[0].trim().slice(0, 60);
    return {
      error:
        `the "before" text appears ${occurrences.length} times in the file, so there is no way to tell which ` +
        `one was meant (it starts "${firstLine}"); include more surrounding lines so it appears exactly once`,
    };
  }

  return {
    content: cur.slice(0, at) + after + cur.slice(at + before.length),
    mode: "splice",
    matchEnd: at + after.length,
  };
}
