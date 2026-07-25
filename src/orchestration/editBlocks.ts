import { DiffEntry, FileCreation } from "../shared/types";

/**
 * Edit blocks — a plain-text envelope for code the LLM produces.
 *
 * Asking a model to emit code inside JSON string fields forces it to escape
 * every newline and quote, measurably degrades the code it writes, and makes
 * a single truncation destroy the entire payload. This format needs no
 * escaping at all, and a truncated response still yields every block that
 * completed before the cut.
 *
 * Format:
 *
 *   FILE: src/foo.ts
 *   <<<<<<< SEARCH
 *   const x = 1;
 *   =======
 *   const x = 2;
 *   >>>>>>> REPLACE
 *
 * An empty SEARCH section means "create this file"; the REPLACE section is
 * the whole file. A non-empty SEARCH is spliced in place by reconcileDiff().
 */

export interface ParsedEditBlock {
  filePath: string;
  /** Text to find. Empty means the block creates a new file. */
  search: string;
  /** Text to write in its place, or the full contents for a creation. */
  replace: string;
}

const FILE_RE = /^\s*(?:FILE|PATH)\s*:\s*(.+?)\s*$/i;
// Allow the path on the SEARCH marker itself, e.g. "<<<<<<< SEARCH src/foo.ts"
const SEARCH_RE = /^\s*<{3,}\s*SEARCH\s*(.*?)\s*$/;
// Require 5+ '=' so a Markdown H1 underline is less likely to false-positive.
const DIVIDER_RE = /^\s*={5,}\s*$/;
const REPLACE_RE = /^\s*>{3,}\s*REPLACE\s*$/;

/** Strip fences, quotes, backticks and a leading ./ from a declared path. */
function cleanPath(raw: string): string {
  let p = raw.trim();
  p = p.replace(/^[`'"]+/, "").replace(/[`'"]+$/, "");
  p = p.replace(/^\.\//, "");
  // Models sometimes write "src/foo.ts:" or "**src/foo.ts**"
  p = p.replace(/^\*+/, "").replace(/\*+$/, "").replace(/:$/, "");
  return p.trim();
}

/** Join collected lines, dropping blank lines at the very start and end. */
function joinBlock(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end).join("\n");
}

/**
 * Parse all complete SEARCH/REPLACE blocks out of an LLM response.
 * Prose, code fences and partial trailing blocks are ignored.
 */
export function parseEditBlocks(text: string): ParsedEditBlock[] {
  const lines = text.split(/\r?\n/);
  const out: ParsedEditBlock[] = [];

  let state: "idle" | "search" | "replace" = "idle";
  let pendingPath: string | undefined;
  let currentPath: string | undefined;
  let search: string[] = [];
  let replace: string[] = [];

  for (const line of lines) {
    if (state === "idle") {
      const fileMatch = line.match(FILE_RE);
      if (fileMatch) {
        pendingPath = cleanPath(fileMatch[1]);
        continue;
      }
      const searchMatch = line.match(SEARCH_RE);
      if (searchMatch) {
        const inline = searchMatch[1] ? cleanPath(searchMatch[1]) : "";
        currentPath = inline || pendingPath;
        state = "search";
        search = [];
        replace = [];
      }
      continue;
    }

    if (state === "search") {
      if (DIVIDER_RE.test(line)) {
        state = "replace";
        continue;
      }
      if (REPLACE_RE.test(line)) {
        // Malformed: REPLACE marker with no divider. Discard the block
        // rather than guess which half we collected.
        state = "idle";
        currentPath = undefined;
        pendingPath = undefined;
        continue;
      }
      search.push(line);
      continue;
    }

    // state === "replace"
    if (REPLACE_RE.test(line)) {
      if (currentPath) {
        out.push({
          filePath: currentPath,
          search: joinBlock(search),
          replace: joinBlock(replace),
        });
      }
      state = "idle";
      currentPath = undefined;
      pendingPath = undefined;
      continue;
    }
    replace.push(line);
  }

  // A block still open at EOF was truncated mid-stream. Dropping it is safer
  // than writing half a file; every completed block above is still returned.
  return out;
}

/** Convert parsed blocks into diffs for the guardrail/approval path. */
export function toDiffEntries(blocks: ParsedEditBlock[]): DiffEntry[] {
  return blocks.map((b) => ({
    filePath: b.filePath,
    before: b.search,
    after: b.replace,
    approved: false,
  }));
}

/** Convert creation blocks (empty SEARCH) into FileCreation entries. */
export function toFileCreations(blocks: ParsedEditBlock[]): FileCreation[] {
  return blocks
    .filter((b) => b.search === "")
    .map((b) => ({ path: b.filePath, content: b.replace, overwrite: false }));
}
