import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { REVIEWER_SYSTEM } from "../prompts";

/** Independent read-only review worker. */
export class ReviewerAgent extends Agent {
  readonly id = "reviewer" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("reviewing", "Code Reviewer inspecting project…");
    const context = await this.gatherRelevantContext(ctx);
    const prompt = `${context}\n\n---\n\nReview request:\n${ctx.prompt}`;
    const text = await this.completeWithTools(ctx, REVIEWER_SYSTEM, prompt);
    this.broadcast(ctx, "finding", `Reviewer completed: ${text.slice(0, 500)}`);
    return { text };
  }
}