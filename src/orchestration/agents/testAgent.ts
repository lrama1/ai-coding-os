import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { DiffEntry } from "../../shared/types";
import { TEST_SYSTEM } from "../prompts";

/**
 * TestAgent — generates tests and analyzes coverage.
 */
export class TestAgent extends Agent {
  readonly id = "test" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("executing", "Test agent gathering context…");
    const fileContext = await this.gatherContext(ctx);
    const peerMessages = this.formatPeerMessages(ctx);
    const userPrompt = `${peerMessages}${fileContext}\n\n---\n\nTask:\n${ctx.prompt}`;
    const text = await this.complete(ctx, TEST_SYSTEM, userPrompt);
    const diffs = this.parseDiffs(text);
    // Tell teammates about the tests we wrote
    if (diffs.length > 0) {
      this.broadcast(ctx, "info", `Test agent wrote ${diffs.length} test file(s): ${diffs.map((d) => d.filePath).join(", ")}`);
    }
    ctx.audit.log("agent", `Test agent produced ${diffs.length} diffs`);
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
    // Prefer test files and their source counterparts
    const testFiles = files.filter((f: string) => /test|spec/i.test(f)).slice(0, 10);
    const srcFiles = files.filter((f: string) => !/test|spec/i.test(f)).slice(0, 10);
    const subset = [...testFiles, ...srcFiles];
    const parts: string[] = [];
    for (const f of subset) {
      try {
        const content = await ctx.tools.readFile(f);
        parts.push(`### ${f}\n\`\`\`\n${content.slice(0, 2000)}\n\`\`\``);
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
