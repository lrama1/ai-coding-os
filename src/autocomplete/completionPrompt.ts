/**
 * Autocomplete — prompt construction and response extraction.
 *
 * This module is the vscode-free half of inline completion: given the text
 * around the cursor it builds a fill-in-the-middle style prompt, and given
 * the model's raw response it extracts just the code to insert. Chat
 * completion APIs don't do true FIM, so the split is faked with explicit
 * <CURSOR> markers and a strict output contract — and models love to wrap
 * the answer in markdown fences or explain it, so extraction is defensive.
 *
 * Split from the provider so this logic is unit-testable (mirrors
 * editorState.ts / editorStateCollector.ts).
 */

export interface CompletionContext {
  /** Workspace-relative or display path of the file being edited. */
  filePath: string;
  /** Language id (e.g. "typescript"), used for the fence hint. */
  languageId: string;
  /** Text before the cursor (already truncated to the context budget). */
  prefix: string;
  /** Text after the cursor (already truncated). */
  suffix: string;
}

export const AUTOCOMPLETE_LIMITS = {
  /** Lines of context kept on each side of the cursor. */
  PREFIX_LINES: 60,
  SUFFIX_LINES: 20,
  /** Hard character caps so a minified line can't blow up the prompt. */
  MAX_PREFIX_CHARS: 4000,
  MAX_SUFFIX_CHARS: 1500,
  /** Completions longer than this are almost certainly the model rambling. */
  MAX_COMPLETION_CHARS: 800,
};

const SYSTEM_PROMPT = [
  "You are a code completion engine. The user gives you a file with a <CURSOR> marker.",
  "Output ONLY the code that should be inserted at <CURSOR> — nothing before or after it.",
  "Rules:",
  "- Match the surrounding indentation, style, and naming exactly.",
  "- Continue naturally; complete the current statement or the next few lines at most.",
  "- Do NOT repeat code that already appears before or after the cursor.",
  "- Do NOT wrap the answer in markdown fences. Do NOT explain. No commentary.",
  "- If no meaningful completion exists, output nothing.",
].join("\n");

/** Build the system + user prompt pair for a completion request. */
export function buildCompletionPrompt(ctx: CompletionContext): { system: string; user: string } {
  const user = [
    `File: ${ctx.filePath} (${ctx.languageId})`,
    "",
    "```" + ctx.languageId,
    ctx.prefix + "<CURSOR>" + ctx.suffix,
    "```",
  ].join("\n");
  return { system: SYSTEM_PROMPT, user };
}

/** True when the cursor position isn't worth a model round-trip. */
export function shouldSkipCompletion(prefix: string, suffix: string): boolean {
  const currentLineBeforeCursor = prefix.slice(prefix.lastIndexOf("\n") + 1);
  // Nothing typed on the line yet — completing pure whitespace produces noise.
  if (currentLineBeforeCursor.trim() === "") return true;
  // Mid-word on both sides (e.g. caret inside an identifier) — insertion would split a token.
  const before = currentLineBeforeCursor.slice(-1);
  const after = suffix.charAt(0);
  if (/[\w$]/.test(before) && /[\w$]/.test(after)) return true;
  return false;
}

/**
 * Extract the insertable completion from a raw model response.
 * Returns "" when there is nothing usable.
 */
export function extractCompletion(raw: string, prefix: string): string {
  if (!raw) return "";
  let text = raw;

  // Strip a markdown fence wrapper if the model added one despite instructions.
  const fenced = text.match(/^```[\w-]*\n([\s\S]*?)\n?```\s*$/);
  if (fenced) text = fenced[1];
  // A leading stray fence line without a closer.
  text = text.replace(/^```[\w-]*\n/, "").replace(/\n?```\s*$/, "");

  // The model echoed the <CURSOR> marker back — take what comes before it.
  const markerIdx = text.indexOf("<CURSOR>");
  if (markerIdx >= 0) text = text.slice(0, markerIdx);

  // Drop a leading echo of the line the cursor sits on: models often repeat
  // "const foo = awa" before continuing "it ...". If the response starts
  // with the current line's text, remove that prefix.
  const lineStart = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (lineStart.trim() !== "" && text.startsWith(lineStart)) {
    text = text.slice(lineStart.length);
  }

  text = text.replace(/\s+$/, (m) => (m.includes("\n") ? "\n" : "")); // keep one trailing newline at most
  if (text.trim() === "") return "";
  if (text.length > AUTOCOMPLETE_LIMITS.MAX_COMPLETION_CHARS) {
    // Truncate at the last complete line inside the budget.
    const cut = text.slice(0, AUTOCOMPLETE_LIMITS.MAX_COMPLETION_CHARS);
    const lastNl = cut.lastIndexOf("\n");
    text = lastNl > 0 ? cut.slice(0, lastNl) : cut;
  }
  return text;
}

/** Truncate document text around the cursor to the context budget. */
export function truncateAroundCursor(
  fullPrefix: string,
  fullSuffix: string
): { prefix: string; suffix: string } {
  let prefix = fullPrefix.split("\n").slice(-AUTOCOMPLETE_LIMITS.PREFIX_LINES).join("\n");
  let suffix = fullSuffix.split("\n").slice(0, AUTOCOMPLETE_LIMITS.SUFFIX_LINES).join("\n");
  if (prefix.length > AUTOCOMPLETE_LIMITS.MAX_PREFIX_CHARS) {
    prefix = prefix.slice(prefix.length - AUTOCOMPLETE_LIMITS.MAX_PREFIX_CHARS);
  }
  if (suffix.length > AUTOCOMPLETE_LIMITS.MAX_SUFFIX_CHARS) {
    suffix = suffix.slice(0, AUTOCOMPLETE_LIMITS.MAX_SUFFIX_CHARS);
  }
  return { prefix, suffix };
}
