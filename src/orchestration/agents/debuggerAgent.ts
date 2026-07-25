import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DEBUGGER_SYSTEM } from "../prompts";

/**
 * DebuggerAgent — analyzes logs/traces and identifies root causes.
 */
export class DebuggerAgent extends Agent {
  readonly id = "debugger" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Debugger agent analyzing…");
    const fileContext = await this.gatherRelevantContext(ctx);
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}`;
    const text = await this.completeWithTools(ctx, DEBUGGER_SYSTEM, userPrompt);
    // Broadcast the analysis so teammates (Refactor, Test) can react
    this.broadcast(ctx, "finding", `Debugger analysis: ${text.slice(0, 500)}`);
    // Ask the Test agent to write a regression test (non-blocking — just posts the message)
    this.tell(ctx, "test", "request", "Please write a regression test for the issue described above.");
    ctx.audit.log("agent", "Debugger agent completed analysis");
    return { text };
  }
}
