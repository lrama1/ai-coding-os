import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { REVIEWER_SYSTEM } from "../prompts";

/** Independent read-only review worker. */
export class ReviewerAgent extends Agent {
  readonly id = "reviewer" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    ctx.onProgress?.("reviewing", "Code Reviewer inspecting project…");
    const root = ctx.targetDir ?? this.getWorkspaceRoot();
    let files: string[] = [];
    if (root) {
      try {
        files = await ctx.tools.listFiles(root);
      } catch {
        // Return a useful review even when context cannot be listed.
      }
    }
    const parts: string[] = [];
    for (const file of files.slice(0, 20)) {
      try {
        const content = await ctx.tools.readFile(file);
        parts.push(`### ${file}\n\`\`\`\n${content.slice(0, 2500)}\n\`\`\``);
      } catch {
        // Skip unreadable files.
      }
    }
    const context = parts.join("\n\n") || "(No readable project files were available.)";
    const prompt = `${context}\n\n---\n\nReview request:\n${ctx.prompt}`;
    const text = await this.complete(ctx, REVIEWER_SYSTEM, prompt);
    this.broadcast(ctx, "finding", `Reviewer completed: ${text.slice(0, 500)}`);
    return { text };
  }

  private getWorkspaceRoot(): string | undefined {
    const vscode = require("vscode");
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }
}