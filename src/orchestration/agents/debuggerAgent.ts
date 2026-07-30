import * as vscode from "vscode";
import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DEBUGGER_SYSTEM } from "../prompts";
import { AMBIGUITY_PROTOCOL, parseFixAmbiguity, stripFixAmbiguity } from "../fixAmbiguity";

/**
 * DebuggerAgent — analyzes logs/traces and identifies root causes.
 *
 * When the diagnosis has two materially different correct fixes (the classic
 * case being "the code is wrong" versus "the test expectation is wrong"), it
 * asks which approach to take rather than choosing silently. Choosing wrongly
 * there costs a full approve→verify→heal cycle, and at worst "fixes" a test
 * to match broken behaviour.
 */
export class DebuggerAgent extends Agent {
  readonly id = "debugger" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Debugger agent analyzing…");
    const fileContext = await this.gatherRelevantContext(ctx);
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}`;

    // The MODEL decides whether its own diagnosis is ambiguous — only it has
    // read the code. A regex over the analysis could not tell a genuine fork
    // from a rhetorical "either… or".
    const canAsk = !!ctx.askUser && this.ambiguityQuestionsEnabled();
    const system = canAsk ? `${DEBUGGER_SYSTEM}\n\n${AMBIGUITY_PROTOCOL}` : DEBUGGER_SYSTEM;
    const raw = await this.completeWithTools(ctx, system, userPrompt);

    let text = raw;
    const ambiguity = canAsk ? parseFixAmbiguity(raw) : undefined;
    if (ambiguity) {
      // The block is machinery, not content — never show it to the user.
      text = stripFixAmbiguity(raw);
      ctx.audit.log("agent", `Debugger found an ambiguous fix: ${ambiguity.question}`);
      const answer = await this.askUserForPromptText(ctx, {
        question: ambiguity.question,
        detail: "Two different fixes are defensible here, and the wrong one costs a verification cycle.",
        choices: ambiguity.options.map((option) => ({
          value: option.label,
          label: option.label,
          detail: option.detail,
          recommended: option.label === ambiguity.recommended,
        })),
        defaultAnswer: ambiguity.recommended,
      });
      if (answer) {
        // Record the chosen fork in the analysis so the refactor pass that
        // follows — and the user's report — both know which one was taken.
        text = `${text}\n\n## Chosen fix approach\n${answer.trim()}`;
      }
    }

    // Broadcast the analysis so teammates (Refactor, Test) can react
    this.broadcast(ctx, "finding", `Debugger analysis: ${text.slice(0, 500)}`);
    // Ask the Test agent to write a regression test (non-blocking — just posts the message)
    this.tell(ctx, "test", "request", "Please write a regression test for the issue described above.");
    ctx.audit.log("agent", "Debugger agent completed analysis");
    return { text };
  }

  private ambiguityQuestionsEnabled(): boolean {
    return vscode.workspace.getConfiguration("aiCodingOS.agents").get<boolean>("askOnAmbiguousFix", true);
  }
}
