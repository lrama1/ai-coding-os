import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DEBUGGER_SYSTEM } from "../prompts";

/**
 * DebuggerAgent — analyzes logs/traces and identifies root causes.
 */
export class DebuggerAgent extends Agent {
  readonly id = "debugger" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Debugger agent analyzing…");
    const fileContext = await this.gatherContext(ctx);
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}`;
    const text = await this.complete(ctx, DEBUGGER_SYSTEM, userPrompt);
    // Broadcast the analysis so teammates (Refactor, Test) can react
    this.broadcast(ctx, "finding", `Debugger analysis: ${text.slice(0, 500)}`);
    // Ask the Test agent to write a regression test (non-blocking — just posts the message)
    this.tell(ctx, "test", "request", "Please write a regression test for the issue described above.");
    ctx.audit.log("agent", "Debugger agent completed analysis");
    return { text };
  }

  private async gatherContext(ctx: AgentRunContext): Promise<string> {
    // Search for symbols mentioned in the prompt
    const tokens = ctx.prompt.split(/\s+/).filter((t: string) => t.length > 4);
    const parts: string[] = [];
    for (const t of tokens.slice(0, 5)) {
      const syms = await ctx.tools.searchSymbols(t, 5);
      for (const s of syms.slice(0, 3)) {
        try {
          const content = await ctx.tools.readFile(s.filePath);
          const lines = content.split(/\r?\n/);
          const start = Math.max(0, s.line - 5);
          const end = Math.min(lines.length, s.line + 15);
          parts.push(`### ${s.filePath}:${s.line} (${s.kind} ${s.name})\n\`\`\`\n${lines.slice(start, end).join("\n")}\n\`\`\``);
        } catch {
          // skip
        }
      }
    }
    return parts.join("\n\n") || "(no relevant symbols found)";
  }
}
