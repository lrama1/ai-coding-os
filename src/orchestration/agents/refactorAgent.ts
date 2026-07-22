import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { REFACTOR_SYSTEM } from "../prompts";

/**
 * RefactorAgent — makes code edits, migrations, multi-file changes.
 *
 * Reads files via the ToolRouter, asks the LLM for a JSON array of diffs,
 * and returns them for guardrail validation + user approval.
 */
export class RefactorAgent extends Agent {
  readonly id = "refactor" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Refactor agent reading context…");
    const fileContext = await this.gatherContext(ctx);
    // Inject peer messages so the agent knows what teammates have said
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}\n\nProduce the diffs JSON array.`;
    const text = await this.complete(ctx, REFACTOR_SYSTEM, userPrompt);
    // Log raw LLM response for debugging (truncated)
    const preview = text.length > 500 ? text.slice(0, 500) + "…" : text;
    ctx.audit.log("agent", `Refactor raw LLM response (${text.length} chars): ${preview}`);
    const diffs = this.parseDiffs(text);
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

  private async gatherContext(ctx: AgentRunContext): Promise<string> {
    // If targetDir is set (scaffold pipeline), read files from there
    const root = ctx.targetDir ?? (await this.getWorkspaceRoot()).fsPath;
    let files: string[] = [];
    try {
      files = await ctx.tools.listFiles(root);
    } catch {
      // workspace not accessible
    }
    if (files.length === 0) {
      return "(No existing files to read — the workspace may be empty or files were just created by the Scaffold agent and not yet indexed.)";
    }
    const subset = files.slice(0, 20);
    const parts: string[] = [];
    for (const f of subset) {
      try {
        const content = await ctx.tools.readFile(f);
        parts.push(`### ${f}\n\`\`\`\n${content.slice(0, 2000)}\n\`\`\``);
      } catch {
        // skip unreadable
      }
    }
    return parts.join("\n\n") || "(No files could be read.)";
  }

  private async getWorkspaceRoot() {
    const vscode = require("vscode");
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders[0]?.uri ?? vscode.Uri.file(".");
  }

  private parseDiffs(text: string): DiffEntry[] {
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
