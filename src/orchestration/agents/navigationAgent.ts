import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { NAVIGATION_SYSTEM } from "../prompts";

/**
 * NavigationAgent — semantic search, subsystem explanations, symbol tracing.
 *
 * Uses the ToolRouter's searchSemantic, searchSymbols, getCallGraph, getAST.
 */
export class NavigationAgent extends Agent {
  readonly id = "navigation" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Navigation agent searching…");

    // Gather semantic + symbol search results based on the prompt
    const semantic = await ctx.tools.searchSemantic(ctx.prompt, 10);
    const tokens = ctx.prompt.split(/\s+/).filter((t: string) => t.length > 4);
    const symbolHits: Array<{ name: string; kind: string; filePath: string; line: number }> = [];
    for (const t of tokens.slice(0, 3)) {
      const syms = await ctx.tools.searchSymbols(t, 5);
      symbolHits.push(...syms);
    }

    const contextSummary = [
      `## Semantic search results (${semantic.length})`,
      ...semantic.map((r: import("../../shared/types").SearchResult) => `- ${r.filePath}:${r.line ?? "?"} (score ${r.score.toFixed(3)})\n  ${(r.snippet ?? "").slice(0, 120)}`),
      `\n## Symbol search results (${symbolHits.length})`,
      ...symbolHits.map((s) => `- ${s.filePath}:${s.line} — ${s.kind} ${s.name}`),
    ].join("\n");

    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${contextSummary}\n\n---\n\nQuestion:\n${ctx.prompt}`;
    const text = await this.completeWithTools(ctx, NAVIGATION_SYSTEM, userPrompt);
    // Broadcast findings so teammates benefit
    this.broadcast(ctx, "finding", `Navigation results for "${ctx.prompt.slice(0, 100)}": ${text.slice(0, 300)}`);
    ctx.audit.log("agent", "Navigation agent completed search");
    return { text };
  }
}
