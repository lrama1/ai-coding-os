import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { STYLE_SYSTEM } from "../prompts";
import { parseEditBlocks, toDiffEntries } from "../editBlocks";

/**
 * StyleAgent — formatting, naming conventions, idioms.
 */
export class StyleAgent extends Agent {
  readonly id = "style" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Style agent reviewing…");
    const fileContext = await this.gatherRelevantContext(ctx);
    const userPrompt = `${fileContext}\n\n---\n\nTask:\n${ctx.prompt}\n\nProduce the SEARCH/REPLACE blocks.`;
    const { text, parsed: diffs } = await this.completeExpectingEdits(ctx, STYLE_SYSTEM, userPrompt, (t) =>
      this.parseDiffs(t)
    );
    ctx.audit.log("agent", `Style agent produced ${diffs.length} diffs`);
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
      // Normalize: ensure before and after are strings (default to "")
      return parsed
        .filter((d: any) => d && typeof d.filePath === "string")
        .map((d: any) => ({
          filePath: d.filePath,
          before: typeof d.before === "string" ? d.before : "",
          after: typeof d.after === "string" ? d.after : "",
          approved: false,
        }));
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
