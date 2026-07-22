import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { STYLE_SYSTEM } from "../prompts";

/**
 * StyleAgent — formatting, naming conventions, idioms.
 */
export class StyleAgent extends Agent {
  readonly id = "style" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Style agent reviewing…");
    const fileContext = await this.gatherContext(ctx);
    const userPrompt = `${fileContext}\n\n---\n\nTask:\n${ctx.prompt}\n\nProduce the diffs JSON array.`;
    const text = await this.complete(ctx, STYLE_SYSTEM, userPrompt);
    const diffs = this.parseDiffs(text);
    ctx.audit.log("agent", `Style agent produced ${diffs.length} diffs`);
    return { text, diffs };
  }

  private async gatherContext(ctx: AgentRunContext): Promise<string> {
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
    const subset = files.slice(0, 15);
    const parts: string[] = [];
    for (const f of subset) {
      try {
        const content = await ctx.tools.readFile(f);
        parts.push(`### ${f}\n\`\`\`\n${content.slice(0, 1500)}\n\`\`\``);
      } catch {
        // skip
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
