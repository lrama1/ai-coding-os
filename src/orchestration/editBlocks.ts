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

/**
 * True when a content line is one of the edit-block markers.
 *
 * A model that fumbles the format — re-emitting the illustration's divider,
 * or opening a second half-formed block inside the first — leaves a bare
 * marker line inside the REPLACE payload, and the splice writes it into the
 * project. Observed in the field as a stray "=======" ending a generated
 * pyproject.toml (spongebob-expert2, 2026-08). Real file content essentially
 * never contains these as standalone lines, and when it legitimately might
 * (documentation ABOUT the format) the cost of a retry is small.
 */
export function isEditBlockMarkerLine(line: string): boolean {
  return SEARCH_RE.test(line) || REPLACE_RE.test(line) || /^\s*={5,}\s*$/.test(line);
}

/**
 * The first edit-block marker line in `content`, or undefined when clean.
 * Used to reject generated content and proposed diffs that would write a
 * format artifact into the tree.
 */
export function findEditBlockMarkerLine(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    if (isEditBlockMarkerLine(line)) return line.trim();
  }
  return undefined;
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

/**
 * Explain why a response yielded no usable edit blocks.
 *
 * A retry is only worth the tokens if the model is told what it got wrong.
 * The generic "try a different approach" recovery prompt actively misleads
 * here — the approach was probably fine, the output format was not.
 */
export function diagnoseEditBlocks(text: string): string[] {
  const lines = text.split(/\r?\n/);
  let fileLines = 0;
  let searchMarkers = 0;
  let dividers = 0;
  let replaceMarkers = 0;

  for (const line of lines) {
    if (FILE_RE.test(line)) fileLines++;
    else if (SEARCH_RE.test(line)) searchMarkers++;
    else if (DIVIDER_RE.test(line)) dividers++;
    else if (REPLACE_RE.test(line)) replaceMarkers++;
  }

  const problems: string[] = [];

  if (searchMarkers === 0) {
    problems.push('no "<<<<<<< SEARCH" marker was present');
    if (/^\s*[[{]/.test(text) || /"filePath"\s*:/.test(text)) {
      problems.push("the answer was JSON; this format does not use JSON");
    } else if (/```/.test(text)) {
      problems.push("the answer used Markdown code fences instead of edit blocks");
    }
    return problems;
  }

  if (fileLines === 0) problems.push('no "FILE: <path>" line preceded the block');
  if (dividers < searchMarkers) problems.push('a "=======" divider between SEARCH and REPLACE was missing');
  if (replaceMarkers < searchMarkers) {
    problems.push('a ">>>>>>> REPLACE" marker was missing, so the block never closed');
  }
  if (problems.length === 0) {
    problems.push("the markers were present but no complete block could be read from them");
  }
  return problems;
}

/** Re-state the format, naming what went wrong the first time. */
export function buildFormatCorrection(problems: string[]): string {
  return [
    "Your previous answer could not be applied because it was not in the required edit-block format:",
    ...problems.map((p) => `- ${p}`),
    "",
    "The task itself was understood. Do not change your approach — send the same changes again,",
    "using exactly this format and nothing else:",
    "",
    "FILE: path/to/file.ts",
    "<<<<<<< SEARCH",
    "the exact existing lines to replace",
    "=======",
    "the new lines",
    ">>>>>>> REPLACE",
    "",
    "Rules:",
    "- Repeat the FILE line before every block.",
    "- Leave the SEARCH section empty to create a new file.",
    "- Copy the SEARCH text character for character from the file; do not paraphrase or abbreviate it.",
    "- Do not wrap the blocks in Markdown fences, and do not use JSON.",
    "- Output only the blocks, with no commentary.",
  ].join("\n");
}

/**
 * Replace complete edit blocks with a one-line reference, keeping prose.
 *
 * Used when replaying an earlier assistant turn as conversation history.
 * Replaying the blocks verbatim is not just wasteful — the SEARCH text was
 * matched against the file as it existed then. Once the edit is applied that
 * text is stale, and showing it to the model invites it to reuse text that
 * no longer exists in the file, which reconcileDiff() then rejects.
 */
export function summarizeEditBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];

  let state: "idle" | "search" | "replace" = "idle";
  let pendingPath: string | undefined;
  let pendingPathLine = -1;
  let currentPath: string | undefined;

  const closeBlock = () => {
    out.push(`[edit block omitted: ${currentPath ?? "unknown file"}]`);
    state = "idle";
    currentPath = undefined;
    pendingPath = undefined;
    pendingPathLine = -1;
  };

  for (const line of lines) {
    if (state === "idle") {
      const fileMatch = line.match(FILE_RE);
      if (fileMatch) {
        pendingPath = cleanPath(fileMatch[1]);
        pendingPathLine = out.length;
        out.push(line);
        continue;
      }
      const searchMatch = line.match(SEARCH_RE);
      if (searchMatch) {
        const inline = searchMatch[1] ? cleanPath(searchMatch[1]) : "";
        currentPath = inline || pendingPath;
        // The FILE: line was already emitted; the summary replaces it.
        if (!inline && pendingPathLine >= 0) {
          out.splice(pendingPathLine, 1);
          pendingPathLine = -1;
        }
        state = "search";
        continue;
      }
      // Any other content means the remembered FILE: line was not a block
      // header, so stop treating it as one.
      if (line.trim() !== "") {
        pendingPath = undefined;
        pendingPathLine = -1;
      }
      out.push(line);
      continue;
    }

    if (state === "search") {
      if (DIVIDER_RE.test(line)) {
        state = "replace";
        continue;
      }
      if (REPLACE_RE.test(line)) {
        closeBlock();
        continue;
      }
      continue;
    }

    // state === "replace"
    if (REPLACE_RE.test(line)) {
      closeBlock();
      continue;
    }
  }

  // A block left open at EOF had its body dropped too; still note the file.
  if (state !== "idle") closeBlock();

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
