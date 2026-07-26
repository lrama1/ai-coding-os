import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { REFACTOR_SYSTEM } from "../prompts";
import { parseEditBlocks, toDiffEntries } from "../editBlocks";

/**
 * RefactorAgent — makes code edits, migrations, multi-file changes.
 *
 * Reads files via the ToolRouter, asks the LLM for SEARCH/REPLACE blocks,
 * and returns them as diffs for guardrail validation + user approval.
 */
export class RefactorAgent extends Agent {
  readonly id = "refactor" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Refactor agent reading context…");
    const fileContext = await this.gatherRelevantContext(ctx);
    // Inject peer messages so the agent knows what teammates have said
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}\n\nProduce the SEARCH/REPLACE blocks.`;
    const { text, parsed: diffs } = await this.completeExpectingEdits(ctx, REFACTOR_SYSTEM, userPrompt, (t) =>
      this.parseDiffs(t)
    );
    // Log raw LLM response for debugging (truncated)
    const preview = text.length > 500 ? text.slice(0, 500) + "…" : text;
    ctx.audit.log("agent", `Refactor raw LLM response (${text.length} chars): ${preview}`);
    ctx.audit.log("agent", `Refactor parsed ${diffs.length} diffs from ${text.length} chars of text`);
    if (diffs.length === 0 && text.length > 100) {
      ctx.audit.log("agent", `Refactor: WARNING — produced ${text.length} chars but 0 diffs were parsed. Check if JSON is valid.`);
    }
    // Broadcast what we did so teammates can react
    if (diffs.length > 0) {
      this.broadcast(ctx, "decision", `Proposed ${diffs.length} file change(s): ${diffs.map((d) => d.filePath).join(", ")}`);
    }
    ctx.audit.log("agent", `Refactor produced ${diffs.length} diffs`);
    return { text, diffs };
  }

  private parseDiffs(text: string): DiffEntry[] {
    // Preferred: SEARCH/REPLACE blocks. No escaping, and a truncated response
    // still yields every block that completed before the cut.
    const blocks = parseEditBlocks(text);
    if (blocks.length > 0) return toDiffEntries(blocks);

    // Legacy fallback: JSON array of diffs.
    const json = this.extractJson(text);
    if (!json) {
      console.log("[ai-coding-os] Refactor extractJson returned undefined");
      // Fallback: try to extract individual diff objects
      return this.extractDiffsByRegex(text);
    }
    try {
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) {
        console.log("[ai-coding-os] Refactor parsed JSON is not an array:", typeof parsed);
        return [];
      }
      // Normalize: ensure before and after are strings (default to "")
      const valid = parsed
        .filter((d: any) => d && typeof d.filePath === "string")
        .map((d: any) => ({
          filePath: d.filePath,
          before: typeof d.before === "string" ? d.before : "",
          after: typeof d.after === "string" ? d.after : "",
          approved: false,
        }));
      if (valid.length === 0 && parsed.length > 0) {
        console.log("[ai-coding-os] Refactor: 0 valid diffs from", parsed.length, "items — first item keys:", Object.keys(parsed[0] ?? {}));
      }
      return valid;
    } catch (e: any) {
      console.log("[ai-coding-os] Refactor JSON.parse failed:", e?.message ?? e, "json length:", json.length, "json starts:", json.slice(0, 100), "json ends:", json.slice(-100));
      // Fallback: try to extract individual diff objects by regex
      return this.extractDiffsByRegex(text);
    }
  }

  /**
   * Fallback: extract individual diff objects from text using regex.
   * This handles truncated JSON where the closing ] is missing.
   * Looks for objects with "filePath" and "after" fields.
   */
  private extractDiffsByRegex(text: string): DiffEntry[] {
    const out: DiffEntry[] = [];
    // Match objects that have a filePath field
    const regex = /\{\s*"filePath"\s*:\s*"([^"]+)"\s*,\s*"before"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"after"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      try {
        const filePath = match[1];
        // Unescape JSON string content
        const before = JSON.parse(`"${match[2]}"`);
        const after = JSON.parse(`"${match[3]}"`);
        out.push({ filePath, before, after, approved: false });
      } catch {
        // skip unparseable
      }
    }
    if (out.length > 0) {
      console.log(`[ai-coding-os] Refactor: extracted ${out.length} diffs by regex fallback`);
    }
    return out;
  }

  private extractJson(text: string): string | undefined {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) return fenced[1].trim();
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start >= 0 && end > start) return text.slice(start, end + 1);
    // Fallback: if there's a [ but no ], the JSON may be truncated.
    // Try to close it by adding ] and see if it parses.
    if (start >= 0) {
      const candidate = text.slice(start).trim();
      // Try to find the last complete object } and close after it
      const lastBrace = candidate.lastIndexOf("}");
      if (lastBrace > 0) {
        return candidate.slice(0, lastBrace + 1) + "]";
      }
    }
    return undefined;
  }
}
