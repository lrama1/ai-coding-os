/**
 * Conversation history budgeting.
 *
 * The previous approach was `history.slice(-6)` with each turn cut to its
 * first 2000 characters. Both halves were wrong:
 *
 *  - A fixed turn count ignores size. Six long turns blow the context;
 *    six short ones leave most of the budget unused.
 *  - Head truncation keeps the preamble and discards the conclusion. In an
 *    assistant turn the answer is at the end; in a pasted stack trace the
 *    root cause is at the end. Cutting the tail removes the signal.
 *
 * Turns are now filled newest-first against a token budget, and anything
 * that must be shortened keeps both ends.
 *
 * No `vscode` import — kept unit-testable.
 */

import { estimateTokens } from "./contextAssembler";

export interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
  /** Which agent produced this response (for assistant turns). */
  agentId?: string;
}

export interface HistoryBudgetOptions {
  /** Approximate token budget for the whole history block. */
  maxTokens?: number;
  /** Hard ceiling on turns considered, however small they are. */
  maxTurns?: number;
  /** Rewrite a turn before measuring it — e.g. to drop stale edit blocks. */
  condense?: (turn: HistoryTurn) => string;
}

export interface BudgetedHistory {
  /** Markdown block, or "" when nothing fits. */
  text: string;
  includedTurns: number;
  omittedTurns: number;
  truncatedTurns: number;
}

/** Below this a turn is a stub that costs tokens and teaches nothing. */
const MIN_TURN_TOKENS = 200;

/**
 * Shorten text while keeping both ends.
 *
 * The opening carries the request or intent, the ending carries the
 * conclusion or the error. Keeping only the head loses half the meaning.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;

  // Reserve using the widest possible marker so the result never exceeds
  // maxChars once the real (smaller) omitted count is substituted in.
  const reserved = `\n…(${text.length} characters omitted)…\n`.length;
  const available = maxChars - reserved;
  if (available < 80) return text.slice(0, maxChars);

  const head = Math.ceil(available * 0.4);
  const tail = available - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…(${omitted} characters omitted)…\n${text.slice(text.length - tail)}`;
}

/**
 * Render recent conversation turns into a prompt block that fits a budget.
 *
 * Turns are taken newest-first because recency is the best available proxy
 * for relevance, then re-ordered chronologically so the model reads them in
 * the order they happened.
 */
export function buildHistoryBlock(
  turns: HistoryTurn[],
  opts: HistoryBudgetOptions = {}
): BudgetedHistory {
  const maxTokens = Math.max(0, opts.maxTokens ?? 6000);
  const maxTurns = Math.max(1, opts.maxTurns ?? 20);
  const condense = opts.condense ?? ((t: HistoryTurn) => t.content);

  const empty: BudgetedHistory = { text: "", includedTurns: 0, omittedTurns: 0, truncatedTurns: 0 };
  if (turns.length === 0 || maxTokens === 0) {
    return { ...empty, omittedTurns: turns.length };
  }

  const considered = turns.slice(-maxTurns);
  const droppedByCount = turns.length - considered.length;

  const selected: string[] = [];
  let used = 0;
  let truncatedTurns = 0;
  let index = considered.length - 1;

  for (; index >= 0; index--) {
    const turn = considered[index];
    const label = turn.role === "user" ? "User" : turn.agentId ?? "Assistant";
    const body = condense(turn);
    if (body.trim() === "") continue;

    const rendered = `[${label}]: ${body}`;
    const cost = estimateTokens(rendered);

    if (used + cost <= maxTokens) {
      selected.push(rendered);
      used += cost;
      continue;
    }

    // Does not fit whole. Shorten it only if enough room remains to leave
    // something meaningful; otherwise stop — older turns matter less.
    const remaining = maxTokens - used;
    if (remaining >= MIN_TURN_TOKENS) {
      const prefix = `[${label}]: `;
      const bodyChars = Math.max(0, remaining * 4 - prefix.length);
      selected.push(prefix + truncateMiddle(body, bodyChars));
      truncatedTurns++;
      used = maxTokens;
      index--;
    }
    break;
  }

  const omittedTurns = droppedByCount + Math.max(0, index + 1);
  if (selected.length === 0) {
    return { ...empty, omittedTurns: turns.length };
  }

  selected.reverse();
  const header =
    omittedTurns > 0
      ? `## Conversation history (most recent ${selected.length} turn(s); ${omittedTurns} older turn(s) omitted)`
      : "## Conversation history (previous turns)";

  return {
    text: `${header}\n\n${selected.join("\n\n")}`,
    includedTurns: selected.length,
    omittedTurns,
    truncatedTurns,
  };
}
