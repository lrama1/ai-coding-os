/**
 * Follow-up questions — an agent asking the user a clarifying question
 * mid-run, without blocking the rest of the graph.
 *
 * Copilot/Cursor/Claude Code can ask trivially: one agent, one thread, one
 * question. This host runs a PARALLEL task graph, which makes three things
 * the hard part, and this broker exists for those three:
 *
 *  1. **Concurrency.** Two workers can ask at the same moment. Questions
 *     are therefore a keyed collection, not a single slot, and the UI shows
 *     them stacked — a modal would hide one behind the other.
 *  2. **Deadlines.** Nodes have a timeout (`nodeTimeoutMs`). A node waiting
 *     for a human must not burn it, so asking pauses the node's clock.
 *     That is the caller's job; the broker just reports who is waiting.
 *  3. **Never stalling.** An unanswered question must not hold a run open
 *     forever. Every question carries a default and a soft deadline; when
 *     it expires the agent proceeds with the default and says so.
 *
 * No `vscode` import — unit tested directly.
 */

import { AgentQuestion, QuestionAnswer } from "../shared/types";

export interface AskOptions {
  /**
   * How long to wait before self-answering with the default, in ms.
   * 0 or undefined means wait indefinitely (the run's cancellation is
   * still the escape hatch).
   */
  timeoutMs?: number;
}

interface Pending {
  question: AgentQuestion;
  resolve: (answer: QuestionAnswer) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Why an answer arrived — surfaced so a report can say "assumed X". */
export type AnswerSource = "user" | "default" | "timeout" | "cancelled";

export class QuestionBroker {
  private readonly pending = new Map<string, Pending>();
  private askedPerRun = new Map<string, number>();
  private listeners: Array<(questions: AgentQuestion[]) => void> = [];

  /** Subscribe to the full pending set; fires on every change. */
  onChange(listener: (questions: AgentQuestion[]) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private emit(): void {
    const snapshot = this.list();
    for (const listener of this.listeners) listener(snapshot);
  }

  /** Every unanswered question, oldest first. */
  list(): AgentQuestion[] {
    return [...this.pending.values()].map((p) => p.question).sort((a, b) => a.askedAt - b.askedAt);
  }

  /** Unanswered questions for one run. */
  listForRun(runId: string): AgentQuestion[] {
    return this.list().filter((q) => q.runId === runId);
  }

  /** How many questions a run has asked so far (answered or not). */
  askedCount(runId: string): number {
    return this.askedPerRun.get(runId) ?? 0;
  }

  /**
   * Ask, and resolve when the user answers, the soft deadline expires, or
   * the run is cancelled. Never rejects: an agent that cannot get an answer
   * proceeds with the default rather than failing the node.
   */
  ask(question: AgentQuestion, opts: AskOptions = {}): Promise<QuestionAnswer> {
    this.askedPerRun.set(question.runId, this.askedCount(question.runId) + 1);
    return new Promise<QuestionAnswer>((resolve) => {
      const entry: Pending = {
        question,
        resolve: (answer) => {
          if (entry.timer) clearTimeout(entry.timer);
          this.pending.delete(question.id);
          this.emit();
          resolve(answer);
        },
      };
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          entry.resolve({
            questionId: question.id,
            value: question.defaultAnswer ?? "",
            source: "timeout",
          });
        }, opts.timeoutMs);
      }
      this.pending.set(question.id, entry);
      this.emit();
    });
  }

  /** Deliver a user's answer. Returns false when the question is gone. */
  answer(questionId: string, value: string, source: AnswerSource = "user"): boolean {
    const entry = this.pending.get(questionId);
    if (!entry) return false;
    entry.resolve({ questionId, value, source });
    return true;
  }

  /** The user chose "let the agent decide". */
  useDefault(questionId: string): boolean {
    const entry = this.pending.get(questionId);
    if (!entry) return false;
    entry.resolve({ questionId, value: entry.question.defaultAnswer ?? "", source: "default" });
    return true;
  }

  /**
   * Resolve every question of a cancelled run with its default so the
   * agents unwind instead of hanging on a promise nobody will settle.
   */
  cancelRun(runId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.question.runId !== runId) continue;
      entry.resolve({ questionId: entry.question.id, value: entry.question.defaultAnswer ?? "", source: "cancelled" });
    }
    this.askedPerRun.delete(runId);
  }

  /** Drop bookkeeping for a finished run. */
  finishRun(runId: string): void {
    this.askedPerRun.delete(runId);
  }
}

/**
 * Render an answer for injection back into the agent's prompt.
 *
 * A defaulted answer must be labelled as an assumption, not presented as
 * the user's word — otherwise the agent (and later the report) claims a
 * decision the user never made.
 */
export function formatAnswerForPrompt(question: AgentQuestion, answer: QuestionAnswer): string {
  const value = answer.value.trim() || "(no preference given)";
  switch (answer.source) {
    case "user":
      return `The user answered "${question.question}" with: ${value}`;
    case "default":
      return `The user deferred to you on "${question.question}". Proceed with: ${value}. Note the assumption in your output.`;
    case "timeout":
      return `No answer arrived for "${question.question}" in time. Assume: ${value}. State this assumption clearly in your output.`;
    case "cancelled":
      return `The run was cancelled while "${question.question}" was outstanding. Assume: ${value}.`;
  }
}
