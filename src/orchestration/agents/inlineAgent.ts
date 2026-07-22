import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { INLINE_SYSTEM } from "../prompts";

/**
 * InlineAgent — quick edits and autocomplete suggestions.
 */
export class InlineAgent extends Agent {
  readonly id = "inline" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    const text = await this.complete(ctx, INLINE_SYSTEM, ctx.prompt);
    return { text };
  }
}
