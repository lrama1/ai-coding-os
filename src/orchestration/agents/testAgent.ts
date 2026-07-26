import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { TEST_SYSTEM } from "../prompts";
import { parseEditBlocks, toDiffEntries } from "../editBlocks";

/**
 * TestAgent — generates tests and analyzes coverage.
 */
export class TestAgent extends Agent {
  readonly id = "test" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Test agent gathering context…");
    // Existing tests show the conventions to follow, so weight them up.
    const fileContext = await this.gatherRelevantContext(ctx, {
      boost: (f) => (/\.(test|spec)\.|(^|\/)(tests?|__tests__)\//i.test(f) ? 4 : 0),
    });
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}`;
    const { text, parsed: diffs } = await this.completeExpectingEdits(ctx, TEST_SYSTEM, userPrompt, (t) =>
      this.parseDiffs(t)
    );
    // Tell teammates about the tests we wrote
    if (diffs.length > 0) {
      this.broadcast(ctx, "info", `Test agent wrote ${diffs.length} test file(s): ${diffs.map((d) => d.filePath).join(", ")}`);
    }
    ctx.audit.log("agent", `Test agent produced ${diffs.length} diffs`);
    return { text, diffs };
  }

  private parseDiffs(text: string): DiffEntry[] {
    const blocks = parseEditBlocks(text);
    if (blocks.length > 0) return toDiffEntries(blocks);

    const json = this.extractJson(text);
    if (!json) return [];
    try {
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((d: any) => d && typeof d.filePath === "string");
    } catch {
      return [];
    }
  }

  private extractJson(text: string): string | undefined {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) return fenced[1].trim();
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start >= 0 && end > start) return text.slice(start, end + 1);
    return undefined;
  }
}
