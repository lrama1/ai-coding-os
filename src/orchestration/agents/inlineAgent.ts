import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { INLINE_SYSTEM } from "../prompts";
import { formatEditorState, hasEditorSignal } from "../../context/editorState";
import { collectEditorState } from "../../context/editorStateCollector";

/**
 * InlineAgent — quick edits and autocomplete suggestions.
 *
 * The one agent where the cursor IS the task: an inline request is about
 * the code in front of the user, so the active file, selection, and the
 * lines around the cursor go straight into the prompt. It stays tool-free
 * for latency — editor state is collected synchronously from the window,
 * not fetched.
 */
export class InlineAgent extends Agent {
  readonly id = "inline" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    const state = collectEditorState();
    const editorSection = hasEditorSignal(state) ? formatEditorState(state) : "";
    const prompt = editorSection ? `${editorSection}\n\n---\n\n${ctx.prompt}` : ctx.prompt;
    const text = await this.complete(ctx, INLINE_SYSTEM, prompt);
    return { text };
  }
}
