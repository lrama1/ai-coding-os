import * as vscode from "vscode";
import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { FileCreation } from "../../shared/types";
import { SCAFFOLD_FILE_SYSTEM, SCAFFOLD_PLAN_SYSTEM, SCAFFOLD_SYSTEM } from "../prompts";
import { parseEditBlocks, toFileCreations } from "../editBlocks";
import {
  FilePromptOptions,
  GeneratedFile,
  PlannedFile,
  ScaffoldPlan,
  buildFilePrompt,
  orderPlanIntoLayers,
  parseScaffoldPlan,
  pickGeneratedFile,
  validateGeneratedContent,
} from "../scaffoldPlan";

/**
 * ScaffoldAgent — creates new projects, files, and directory structures.
 *
 * Unlike Refactor (which edits existing files via diffs), Scaffold outputs
 * a list of files to create. The AgentHost converts these to FileCreation
 * entries that go through guardrail validation + user approval before
 * being written to disk.
 *
 * Use cases:
 *   - "Create a new Next.js project with auth and a dashboard"
 *   - "Scaffold a REST API with Express + TypeScript"
 *   - "Create a new React component library"
 */
export class ScaffoldAgent extends Agent {
  readonly id = "scaffold" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    // Check if there's existing context (files in the workspace)
    const root = await this.getWorkspaceRoot();
    const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    let existingFiles: string[] = [];
    if (hasWorkspace) {
      try {
        existingFiles = await ctx.tools.listFiles(root.fsPath);
      } catch {
        // empty workspace — that's fine
      }
    } else {
      ctx.audit.log("agent", "Scaffold: no workspace open — treating as greenfield project");
    }

    // For greenfield projects (empty workspace or prompt indicates creation),
    // prompt the user to select a parent folder and project name.
    // Only prompt if targetDir isn't already set (e.g. by a previous scaffold
    // node in the same pipeline).
    // NOTE: The "create|new|scaffold|generate" regex is intentionally narrow —
    // it only matches prompts that explicitly ask to create a NEW project.
    // For existing projects, the Architect should use "refactor" instead.
    const isGreenfield = existingFiles.length === 0 || /\b(create|build|generate|scaffold|start)\b[\s\S]{0,80}\b(app|application|project|service|api|package|library|website|site)\b/i.test(ctx.prompt);
    if (isGreenfield && !ctx.targetDir) {
      // Safety check: if there are existing files, warn that scaffold will
      // create a NEW project (not modify the existing one)
      if (existingFiles.length > 0) {
        ctx.audit.log("agent", `Scaffold: WARNING — workspace has ${existingFiles.length} existing files but prompt indicates new project creation. Proceeding with new project creation in a separate folder.`);
      }
      const targetDir = await this.promptForTargetDir(ctx, root.fsPath);
      if (!targetDir) {
        ctx.audit.log("agent", "Scaffold: user cancelled folder selection");
        return { text: "Scaffold cancelled — no folder selected." };
      }
      ctx.targetDir = targetDir;
      ctx.audit.log("agent", `Scaffold: target directory set to ${targetDir}`);
    } else if (ctx.targetDir) {
      ctx.audit.log("agent", `Scaffold: reusing existing target directory ${ctx.targetDir}`);
    }

    ctx.onProgress?.("executing", "Scaffold agent planning file structure…");

    const peerMessages = this.formatPeerMessages(ctx);

    const contextSummary = ctx.targetDir && isGreenfield
      ? "A separate target folder was selected for a NEW independent project. The currently open workspace is reference-only; do not modify, reuse paths from, or add files to it. Create every generated file under the selected target folder."
      : existingFiles.length > 0
        ? `Existing files in workspace (${existingFiles.length} total, showing first 30):\n${existingFiles.slice(0, 30).map((f: string) => `- ${f}`).join("\n")}`
        : "The workspace is empty — this is a greenfield project.";

    const locationHint = ctx.targetDir
      ? `\n\nFiles should be created under: ${ctx.targetDir}. Output paths RELATIVE to this folder only. Never prefix a path with the selected folder name (${require("path").basename(ctx.targetDir)}) and never output an absolute path.`
      : "";

    const userPrompt = `${peerMessages}${contextSummary}${locationHint}\n\n---\n\nTask:\n${ctx.prompt}\n\nEmit each file as a SEARCH/REPLACE block with an empty SEARCH section.`;

    // Preferred path: plan the manifest, then write one file per call.
    const perFile = await this.runPerFileScaffold(ctx, `${peerMessages}${contextSummary}${locationHint}`);
    if (perFile) return this.finish(ctx, perFile.text, perFile.files);

    // Scaffold does not use tools — the target folder is empty, so there is
    // nothing to read — but it still benefits from a format retry, since a
    // whole project is lost when the response comes back unparseable.
    const { text, parsed: files } = await this.completeExpectingEdits(
      ctx,
      SCAFFOLD_SYSTEM,
      userPrompt,
      (t) => this.parseFileCreations(t, ctx.audit),
      { useTools: false }
    );

    return this.finish(ctx, text, files);
  }

  /** Broadcast the plan and return the result. */
  private finish(ctx: AgentRunContext, text: string, files: FileCreation[]): AgentRunResult {
    // Broadcast the plan so teammates (Test, Style) can react
    if (files.length > 0) {
      this.broadcast(ctx, "decision", `Scaffold planned ${files.length} file(s): ${files.map((f) => f.path).join(", ")}`);
      // Ask the Test agent to write tests for the new files
      this.tell(ctx, "test", "request", `I created ${files.length} new files. Please write tests for the source files (not config files).`);
    }

    ctx.audit.log("agent", `Scaffold produced ${files.length} file creations`);
    return { text, files };
  }

  /**
   * Plan the file manifest, then generate each file in its own call.
   *
   * Generating a whole project in one completion is the worst shape available
   * for the job: quality decays across a long answer, it is the request most
   * likely to hit the output cap, and one dropped marker loses every file
   * after it. One call per file keeps each response short, lets a file be
   * retried on its own, and — because the manifest is settled first — lets
   * each file be written against the real content of what it imports.
   *
   * Returns undefined when the manifest could not be produced, so the
   * single-shot path stays as a fallback rather than the run failing.
   */
  private async runPerFileScaffold(
    ctx: AgentRunContext,
    preamble: string
  ): Promise<{ text: string; files: FileCreation[] } | undefined> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.scaffold");
    if (!cfg.get<boolean>("perFileGeneration", true)) return undefined;

    const maxFiles = Math.max(1, Math.min(cfg.get<number>("maxFiles", 60), 200));
    const concurrency = Math.max(1, Math.min(cfg.get<number>("concurrency", 3), 8));
    const budgetTokens = Math.max(
      2000,
      vscode.workspace.getConfiguration("aiCodingOS.context").get<number>("maxTokens", 48000) / 4
    );

    ctx.onProgress?.("planning", "Planning the file manifest…");
    let plan: ScaffoldPlan;
    try {
      const planText = await this.complete(
        ctx,
        SCAFFOLD_PLAN_SYSTEM,
        `${preamble}\n\n---\n\nTask:\n${ctx.prompt}\n\nReply with the JSON manifest only.`
      );
      plan = parseScaffoldPlan(planText, { maxFiles });
    } catch (e: any) {
      ctx.audit.log("agent", `Scaffold: planning pass failed (${e?.message ?? e}); falling back to single-shot`);
      return undefined;
    }

    // One file is not worth a second round-trip, and an empty manifest means
    // the planner did not answer in the expected shape.
    if (plan.files.length < 2) {
      ctx.audit.log(
        "agent",
        `Scaffold: manifest had ${plan.files.length} file(s); using single-shot generation`
      );
      return undefined;
    }

    const layers = orderPlanIntoLayers(plan.files);
    if (plan.droppedFiles) {
      // Planners list config first and application code last, so the cap
      // removes the files that make the project work rather than the
      // optional ones. Say so instead of shipping a placeholder app.
      const warning =
        `Scaffold: the planner listed ${plan.files.length + plan.droppedFiles} file(s) but ` +
        `aiCodingOS.scaffold.maxFiles is ${maxFiles} — ${plan.droppedFiles} file(s) at the end of the ` +
        `manifest were dropped. Raise that setting if the generated project looks incomplete.`;
      ctx.audit.log("agent", warning);
      ctx.onProgress?.("planning", `Manifest truncated — ${plan.droppedFiles} planned file(s) dropped`);
    }
    ctx.audit.log(
      "agent",
      `Scaffold: manifest of ${plan.files.length} file(s) in ${layers.length} dependency layer(s): ` +
        plan.files.map((f) => f.path).join(", ")
    );

    const generated: GeneratedFile[] = [];
    const failed: string[] = [];
    let done = 0;

    for (const layer of layers) {
      await this.forEachConcurrent(layer, concurrency, async (target) => {
        ctx.onProgress?.("executing", `Writing ${target.path} (${++done}/${plan.files.length})…`);
        const content = await this.generateOneFile(ctx, {
          request: ctx.prompt,
          plan: plan.files,
          target,
          // Deliberately the live list, not a snapshot taken when the layer
          // started. Planners under-declare dependencies, so same-layer files
          // often do reference each other; showing a file whatever has
          // finished so far costs nothing and removes a whole class of
          // guessed-at imports.
          generated: [...generated],
          budgetTokens,
          preamble,
        });
        if (content === undefined) {
          failed.push(target.path);
          return;
        }
        generated.push({ path: target.path, content });
      });
    }

    if (generated.length === 0) {
      ctx.audit.log("agent", "Scaffold: per-file generation produced nothing; falling back to single-shot");
      return undefined;
    }

    const summary = [
      `Planned ${plan.files.length} file(s) and wrote ${generated.length}.`,
      failed.length > 0 ? `Could not write: ${failed.join(", ")}.` : "",
      plan.notes ?? "",
    ]
      .filter(Boolean)
      .join("\n");

    ctx.audit.log(
      "agent",
      `Scaffold: per-file generation wrote ${generated.length}/${plan.files.length} file(s)` +
        (failed.length > 0 ? `, ${failed.length} failed` : "")
    );

    return {
      text: summary,
      files: generated.map((g) => ({ path: g.path, content: g.content, overwrite: false })),
    };
  }

  /**
   * Generate one file, retrying once if the answer is unusable.
   *
   * Returns the file's content, or undefined when it could not be written.
   * Never returns content taken from a different file: writing the wrong
   * body under the right name produces failures far from their cause, such
   * as npm reporting EJSONPARSE on a package.json full of TypeScript.
   */
  private async generateOneFile(
    ctx: AgentRunContext,
    opts: FilePromptOptions & { target: PlannedFile }
  ): Promise<string | undefined> {
    const basePrompt = buildFilePrompt(opts);
    let correction = "";

    for (let attempt = 0; attempt < 2; attempt++) {
      let parsed: FileCreation[];
      try {
        const res = await this.completeExpectingEdits(
          ctx,
          SCAFFOLD_FILE_SYSTEM,
          correction ? `${basePrompt}\n\n---\n\n${correction}` : basePrompt,
          (t) => toFileCreations(parseEditBlocks(t)),
          { useTools: false }
        );
        parsed = res.parsed;
      } catch (e: any) {
        // One bad file must not cost the rest of the project.
        ctx.audit.log("agent", `Scaffold: ${opts.target.path} failed (${e?.message ?? e})`);
        return undefined;
      }

      const match = pickGeneratedFile(parsed, opts.target.path);
      if (!match) {
        const got = parsed.map((f) => f.path).join(", ") || "nothing";
        ctx.audit.log(
          "agent",
          `Scaffold: expected ${opts.target.path} but the answer contained ${got}`
        );
        correction =
          `Your previous answer did not contain ${opts.target.path}. It contained: ${got}.\n` +
          `Write ${opts.target.path} now, as a single SEARCH/REPLACE block with an empty ` +
          `SEARCH section and exactly this header line:\nFILE: ${opts.target.path}`;
        continue;
      }

      const problem = validateGeneratedContent(opts.target.path, match.content);
      if (!problem) return match.content;

      ctx.audit.log("agent", `Scaffold: ${opts.target.path} rejected — ${problem}`);
      correction =
        `Your previous answer for ${opts.target.path} was rejected: ${problem}.\n` +
        `Write the correct contents for ${opts.target.path} as a single SEARCH/REPLACE block.`;
    }

    ctx.audit.log("agent", `Scaffold: giving up on ${opts.target.path} after 2 attempts`);
    return undefined;
  }

  /** Run a bounded number of tasks at a time. */
  private async forEachConcurrent<T>(
    items: T[],
    limit: number,
    task: (item: T) => Promise<void>
  ): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await task(item);
      }
    });
    await Promise.all(workers);
  }

  /**
   * Prompt the user to select a parent folder and enter a project name.
   * Returns the full path to the project folder, or undefined if cancelled.
   */
  private async promptForTargetDir(ctx: AgentRunContext, workspaceRoot: string): Promise<string | undefined> {
    // Step 1: Pick a parent folder
    const parentUri = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(workspaceRoot),
      openLabel: "Select parent folder",
      title: "AI Coding OS — Select parent folder for the new project",
    });
    if (!parentUri || parentUri.length === 0) return undefined;

    // Step 2: Enter a project name
    const defaultName = this.inferProjectName(ctx.prompt) || "new-project";
    const projectName = await vscode.window.showInputBox({
      prompt: "Project folder name",
      placeHolder: "e.g. my-qa-app",
      value: defaultName,
      validateInput: (v) => {
        if (!v.trim()) return "Name cannot be empty";
        if (!/^[a-zA-Z0-9-_]+$/.test(v)) return "Use only letters, numbers, hyphens, and underscores";
        return null;
      },
    });
    if (!projectName) return undefined;

    const targetDir = vscode.Uri.joinPath(parentUri[0], projectName).fsPath;
    ctx.audit.log("agent", `Scaffold: user selected ${targetDir}`);
    return targetDir;
  }

  /** Try to infer a reasonable project name from the prompt. */
  private inferProjectName(prompt: string): string | undefined {
    // Look for "called X" or "named X" patterns
    const match = prompt.match(/(?:called|named)\s+["']?([a-zA-Z0-9-_]+)/i);
    if (match) return match[1].toLowerCase();
    // Look for "X app" or "X project"
    const match2 = prompt.match(/([a-zA-Z0-9-_]+)\s+(?:app|project|application)/i);
    if (match2) return match2[1].toLowerCase();
    return undefined;
  }

  private async getWorkspaceRoot(): Promise<vscode.Uri> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0) return folders[0].uri;
    // No workspace open — use the user's home directory as the default
    // parent folder for the folder picker dialog
    const os = require("os");
    return vscode.Uri.file(os.homedir());
  }

  /** Parse the LLM's output into FileCreation[]. Prefers SEARCH/REPLACE blocks, falls back to JSON. */
  private parseFileCreations(text: string, audit: import("../auditLog").AuditLog): FileCreation[] {
    // Preferred: SEARCH/REPLACE blocks. Code is written verbatim rather than
    // escaped into JSON strings, and truncation only costs the final block.
    const blocks = parseEditBlocks(text);
    if (blocks.length > 0) {
      const created = toFileCreations(blocks);
      const skipped = blocks.length - created.length;
      audit.log(
        "agent",
        `Scaffold: parsed ${created.length} file(s) from ${blocks.length} edit block(s)` +
          (skipped > 0 ? ` (${skipped} had a non-empty SEARCH and were skipped)` : "")
      );
      if (created.length > 0) return created;
    }

    // Legacy fallback: JSON array of file creations.
    const json = this.extractJson(text);
    if (!json) {
      audit.log("agent", `Scaffold: no JSON found in LLM output (length ${text.length})`);
      return [];
    }
    try {
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) {
        audit.log("agent", `Scaffold: JSON parsed but not an array (type: ${typeof parsed})`);
        return [];
      }
      const files = parsed
        .filter((f: any) => f && typeof f.path === "string" && typeof f.content === "string")
        .map((f: any) => ({
          path: f.path,
          content: f.content,
          overwrite: !!f.overwrite,
        }));
      audit.log("agent", `Scaffold: parsed ${files.length} files from ${parsed.length} JSON entries`);
      return files;
    } catch (e: any) {
      audit.log("agent", `Scaffold: JSON parse failed: ${e?.message ?? e}. JSON length: ${json.length}. First 200 chars: ${json.slice(0, 200)}`);
      // Try to recover partial JSON — extract individual file objects
      return this.recoverPartialFiles(json, audit);
    }
  }

  /**
   * Attempt to recover file objects from truncated JSON.
   * Looks for {"path": "...", "content": "..."} patterns even if the
   * overall array is malformed.
   */
  private recoverPartialFiles(json: string, audit: import("../auditLog").AuditLog): FileCreation[] {
    const files: FileCreation[] = [];
    // Match individual file objects with path + content
    const regex = /\{\s*"path"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.)*)"(?:\s*,\s*"overwrite"\s*:\s*(true|false))?\s*\}/g;
    let match;
    while ((match = regex.exec(json)) !== null) {
      try {
        const path = JSON.parse(`"${match[1]}"`);
        const content = JSON.parse(`"${match[2]}"`);
        files.push({ path, content, overwrite: match[3] === "true" });
      } catch {
        // skip malformed
      }
    }
    audit.log("agent", `Scaffold: recovered ${files.length} files from partial JSON`);
    return files;
  }

  private extractJson(text: string): string | undefined {
    // Try 1: ```json ... ``` fenced block (greedy to capture all content)
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) {
      const candidate = fenced[1].trim();
      if (candidate.startsWith("[")) return candidate;
    }
    // Try 2: Find content between first [ and last ]
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start >= 0 && end > start) return text.slice(start, end + 1);
    // Try 3: Truncated JSON — starts with [ but no closing ]
    if (start >= 0) {
      return text.slice(start);
    }
    return undefined;
  }
}
