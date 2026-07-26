/**
 * Truncation detection and continuation.
 *
 * Every provider caps output tokens — Claude 3.5 Sonnet at 8,192, for
 * instance. Until now the clients read `choices[0].message.content` and
 * ignored `finish_reason` entirely, so a response that hit the cap was
 * accepted as if complete. For a scaffold emitting SEARCH/REPLACE blocks
 * that means the final file is silently dropped: no error, no warning, just
 * a project missing a file.
 *
 * No `vscode` import — kept unit-testable.
 */

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "unknown";

/** How many follow-up requests to spend rescuing one truncated answer. */
export const DEFAULT_MAX_CONTINUATIONS = 3;

/**
 * Map a provider's stop signal onto a common vocabulary.
 *
 * OpenAI says `length`, Anthropic says `max_tokens`, and the Responses API
 * says `max_output_tokens` — all mean the same thing.
 */
export function normalizeFinishReason(raw: unknown): FinishReason {
  if (typeof raw !== "string") return "unknown";
  switch (raw.toLowerCase()) {
    case "stop":
    case "end_turn":
    case "stop_sequence":
    case "completed":
      return "stop";
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return "length";
    case "tool_calls":
    case "tool_use":
    case "function_call":
      return "tool_calls";
    case "content_filter":
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

/** True when the model stopped because it ran out of output budget. */
export function isTruncated(reason: FinishReason): boolean {
  return reason === "length";
}

/**
 * Sent as a user turn after the partial answer is echoed back.
 *
 * The wording matters: without an explicit ban the model tends to open with
 * "Continuing from where I left off:" or restart the current file from the
 * top, both of which corrupt a SEARCH/REPLACE stream.
 */
export const CONTINUE_INSTRUCTION = [
  "Your previous message was cut off because it reached the output token limit.",
  "Continue from the exact point where you stopped.",
  "",
  "- Do not repeat any content you already produced.",
  "- Do not start over, summarise, apologise, or add any preamble.",
  "- If you stopped mid-line, mid-word, or mid-block, resume mid-line so the two halves join seamlessly.",
  "",
  "Output only the remaining content.",
].join("\n");

/**
 * Shortest repeated tail worth trusting. A 1–2 character "overlap" is
 * usually coincidence (a newline, a brace) and stripping it would corrupt
 * otherwise correct output.
 */
const MIN_OVERLAP = 20;
/** Longest tail to search. Bounds the comparison on very large outputs. */
const MAX_OVERLAP = 2000;

/**
 * Join a continuation onto what came before, dropping any repeated tail.
 *
 * Models are told not to repeat themselves and mostly comply, but "mostly"
 * corrupts a SEARCH/REPLACE block. If the continuation opens with text that
 * already ends the accumulated output, that overlap is removed.
 */
export function mergeContinuation(soFar: string, next: string): string {
  if (!next) return soFar;
  if (!soFar) return next;

  const limit = Math.min(soFar.length, next.length, MAX_OVERLAP);
  for (let k = limit; k >= MIN_OVERLAP; k--) {
    if (soFar.endsWith(next.slice(0, k))) return soFar + next.slice(k);
  }
  return soFar + next;
}
