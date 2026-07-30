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
  buildRepairPrompt,
  formatManifest,
  orderPlanIntoLayers,
  parseScaffoldPlan,
  pickGeneratedFile,
  validateGeneratedContent,
} from "../scaffoldPlan";
import { recordGeneration } from "../../execution/generationContext";
import { getFailurePatternStore } from "../../execution/failurePatternRegistry";
import { ProjectSetupPanel } from "../../ui/projectSetupPanel";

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
    // Failure classes previous runs paid to learn (workspace:* under npm,
    // missing @types, vite-env.d.ts…) — cheaper to avoid at plan time than
    // to heal at build time.
    const knownPitfalls = getFailurePatternStore().promptSection("scaffold");
    const pitfallSection = knownPitfalls ? `\n\n---\n\n${knownPitfalls}` : "";
    let plan: ScaffoldPlan;
    try {
      const planText = await this.complete(
        ctx,
        SCAFFOLD_PLAN_SYSTEM,
        `${preamble}\n\n---\n\nTask:\n${ctx.prompt}${pitfallSection}\n\nReply with the JSON manifest only.`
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

    // Critique the plan before paying for sixty file generations, and
    // extract the acceptance criteria the verifier will check the finished
    // project against. Must run before layer ordering — it can add files.
    const acceptanceCriteria = await this.critiquePlan(ctx, plan, maxFiles);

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

    // Hand the generator's context to whoever repairs this project later.
    // healBuild and the test-healing loop are fresh LLM calls; without this
    // they reconstruct intent from stack traces and diagnostics alone, and
    // their guesses regularly contradict the manifest the project was
    // written against.
    const generationRoot = ctx.targetDir ?? this.workspaceRoot();
    if (generationRoot) {
      recordGeneration(generationRoot, {
        request: ctx.prompt,
        manifestText: formatManifest(plan.files),
        notes: plan.notes,
        acceptanceCriteria,
      });
    }

    const generated: GeneratedFile[] = [];
    const failed: string[] = [];
    let done = 0;
    let repaired = 0;

    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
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

      // Typecheck what exists so far, while this agent still holds the
      // manifest. Errors caught here cost one short completion each; the
      // same errors caught by healBuild cost an install+build round and a
      // fresh LLM call that has to reconstruct intent from diagnostics.
      // The final layer gets a second pass because its repairs have no
      // later layer to catch what they introduce.
      repaired += await this.checkAndRepairLayer(ctx, plan.files, generated, budgetTokens, {
        finalLayer: i === layers.length - 1,
      });
    }

    if (generated.length === 0) {
      ctx.audit.log("agent", "Scaffold: per-file generation produced nothing; falling back to single-shot");
      return undefined;
    }

    // A packaging manifest that names a file nobody generated breaks the
    // INSTALL, which happens before any build or smoke check can run — so no
    // later gate would catch it.
    const manifestFixes = this.fixManifestReferences(ctx, generated);

    const summary = [
      `Planned ${plan.files.length} file(s) and wrote ${generated.length}.`,
      repaired > 0 ? `Repaired ${repaired} file(s) flagged by the pre-build typecheck.` : "",
      manifestFixes > 0 ? `Added ${manifestFixes} file(s) referenced by a packaging manifest.` : "",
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
   * Satisfy packaging-manifest file references that generation missed.
   *
   * Field failure (spongebob-001): `backend/pyproject.toml` declared
   * `readme = "README.md"` while the only README sat at the repo root, so
   * hatchling refused to build metadata and `pip install -e .` failed before
   * a single line of the app ran. No existing gate sees this — the Python
   * build gate is `compileall` (which never reads pyproject.toml), the shadow
   * typecheck is TypeScript-only, and the smoke run never gets to start.
   *
   * Generating the promised file is preferred over editing the manifest: the
   * reference is nearly always intentional (a package SHOULD have a readme)
   * and a per-package README is useful in its own right. Anything not safely
   * auto-fixable is logged for the human and the repair pass.
   *
   * Mutates `generated` in place. Never throws.
   */
  private fixManifestReferences(
    ctx: AgentRunContext,
    generated: Array<{ path: string; content: string }>
  ): number {
    try {
      const { findMissingManifestReferences, autofixableReference } =
        require("../manifestReferences") as typeof import("../manifestReferences");
      const findings = findMissingManifestReferences(generated);
      let added = 0;
      for (const finding of findings) {
        const fix = autofixableReference(finding);
        if (!fix) {
          ctx.audit.log("agent", `Scaffold: ${finding.message} (not auto-fixable — left for repair)`);
          this.broadcast(ctx, "finding", `Scaffold: ${finding.message}`);
          continue;
        }
        // Re-check: two manifests may name the same missing file.
        if (generated.some((g) => g.path.replace(/\\/g, "/").toLowerCase() === fix.path.toLowerCase())) {
          continue;
        }
        generated.push(fix);
        added++;
        ctx.audit.log("agent", `Scaffold: generated ${fix.path} because ${finding.message}`);
      }
      return added;
    } catch (e: any) {
      ctx.audit.log("agent", `Scaffold: manifest-reference check skipped (${e?.message ?? e})`);
      return 0;
    }
  }

  /**
   * Cross-check and critique the manifest before generation, and extract
   * acceptance criteria for the verifier's spec check.
   *
   * Mutates `plan.files` additively: mechanical fixes add under-declared
   * dependsOn edges for free, and one critique call may add genuinely
   * missing files (a route the request implies, a page nobody planned) plus
   * more edges. The critique can only ADD — a critique that could rewrite
   * the plan would be a second planner, and two planners disagree.
   *
   * Returns the acceptance criteria (possibly empty). Never throws: a
   * failed critique costs the criteria, not the run.
   */
  private async critiquePlan(ctx: AgentRunContext, plan: ScaffoldPlan, maxFiles: number): Promise<string[]> {
    const {
      mechanicalPlanChecks,
      applyMechanicalFixes,
      buildPlanCritiquePrompt,
      parsePlanCritique,
      applyPlanCritique,
      PLAN_CRITIQUE_SYSTEM,
    } = require("../planCritique") as typeof import("../planCritique");

    // Mechanical pass first — free, and its findings inform the critique.
    let warnings: import("../planCritique").PlanWarning[] = [];
    try {
      warnings = mechanicalPlanChecks(plan.files);
      const added = applyMechanicalFixes(plan.files, warnings);
      if (added > 0) {
        ctx.audit.log("agent", `Scaffold: mechanical plan check added ${added} under-declared dependsOn edge(s)`);
      }
      const duplicates = warnings.filter((w) => w.kind === "duplicate-export");
      if (duplicates.length > 0) {
        ctx.audit.log(
          "agent",
          `Scaffold: manifest has duplicate exports — ${duplicates.map((w) => w.message).join("; ")}`
        );
      }
    } catch (e: any) {
      ctx.audit.log("agent", `Scaffold: mechanical plan check failed (${e?.message ?? e})`);
    }

    if (!vscode.workspace.getConfiguration("aiCodingOS.scaffold").get<boolean>("planCritique", true)) {
      return [];
    }

    try {
      ctx.onProgress?.("planning", "Reviewing the plan against the request…");
      const answer = await this.complete(
        ctx,
        PLAN_CRITIQUE_SYSTEM,
        buildPlanCritiquePrompt(ctx.prompt, formatManifest(plan.files), warnings)
      );
      const critique = parsePlanCritique(answer);
      const { addedFiles, addedDeps } = applyPlanCritique(plan.files, critique, { maxFiles });
      if (addedFiles > 0 || addedDeps > 0) {
        ctx.audit.log(
          "agent",
          `Scaffold: plan critique added ${addedFiles} file(s) and ${addedDeps} dependsOn edge(s)` +
            (critique.notes ? ` — ${critique.notes}` : "")
        );
        ctx.onProgress?.("planning", `Plan review added ${addedFiles} missing file(s)`);
      }
      if (critique.criteria.length > 0) {
        ctx.audit.log(
          "agent",
          `Scaffold: acceptance criteria extracted (${critique.criteria.length}): ` +
            critique.criteria.map((c, i) => `${i + 1}. ${c}`).join(" | ")
        );
      }
      return critique.criteria;
    } catch (e: any) {
      ctx.audit.log("agent", `Scaffold: plan critique failed (${e?.message ?? e}); continuing with the original plan`);
      return [];
    }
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
          // Writing one file from a settled manifest is self-contained.
          // Prepending chat history (which a restored session supplies on
          // EVERY call) buries the instruction under unrelated turns, and the
          // model falls back to copying the example block from the system
          // prompt — 42 files' worth of retries for nothing.
          { useTools: false, noHistory: true }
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

  /**
   * Shadow-typecheck the files generated so far and repair what it flags.
   *
   * Mutates entries of `generated` in place with repaired content. Returns
   * the number of files repaired. Never throws — a broken checker must not
   * cost a scaffold run that healBuild could still save.
   */
  private async checkAndRepairLayer(
    ctx: AgentRunContext,
    plan: PlannedFile[],
    generated: GeneratedFile[],
    budgetTokens: number,
    opts: { finalLayer: boolean }
  ): Promise<number> {
    const cfg = vscode.workspace.getConfiguration("aiCodingOS.scaffold");
    if (!cfg.get<boolean>("layerTypecheck", true)) return 0;
    // Only TypeScript projects can be shadow-checked today.
    if (!generated.some((g) => /\.(ts|tsx)$/.test(g.path))) return 0;

    let repairedCount = 0;
    const byPath = new Map(plan.map((f) => [f.path, f]));
    // The final layer's repairs can themselves introduce errors with no
    // later layer to catch them, so it gets one extra check+repair pass.
    const passes = opts.finalLayer ? 2 : 1;

    for (let pass = 0; pass < passes; pass++) {
      let result: import("../../execution/shadowTypecheck").ShadowCheckResult;
      try {
        const { shadowTypecheck } = require("../../execution/shadowTypecheck") as typeof import("../../execution/shadowTypecheck");
        result = shadowTypecheck(generated);
      } catch (e: any) {
        ctx.audit.log("agent", `Scaffold: shadow typecheck unavailable (${e?.message ?? e}) — skipping`);
        return repairedCount;
      }

      if (result.diagnostics.length === 0) {
        if (pass === 0 && result.checkedFiles > 0) {
          ctx.audit.log(
            "agent",
            `Scaffold: shadow typecheck clean (${result.checkedFiles} file(s), ` +
              `${result.rawCount} environment diagnostic(s) ignored)`
          );
        }
        return repairedCount;
      }

      const byFile = new Map<string, string[]>();
      for (const d of result.diagnostics) {
        const list = byFile.get(d.filePath) ?? [];
        list.push(`line ${d.line} [TS${d.code}]: ${d.message}`);
        byFile.set(d.filePath, list);
      }
      ctx.audit.log(
        "agent",
        `Scaffold: shadow typecheck found ${result.diagnostics.length} error(s) in ` +
          `${byFile.size} file(s) — repairing before the next layer`
      );
      ctx.onProgress?.(
        "executing",
        `Typecheck: fixing ${result.diagnostics.length} error(s) in ${byFile.size} file(s)…`
      );

      let repairedThisPass = 0;
      for (const [filePath, diagnostics] of byFile) {
        const entry = generated.find((g) => g.path === filePath);
        const planned = byPath.get(filePath);
        if (!entry || !planned) continue;

        const repairedContent = await this.repairOneFile(ctx, {
          request: ctx.prompt,
          plan,
          target: planned,
          currentContent: entry.content,
          diagnostics,
          generated: generated.filter((g) => g.path !== filePath),
          budgetTokens,
        });
        if (repairedContent !== undefined && repairedContent !== entry.content) {
          entry.content = repairedContent;
          repairedThisPass++;
        }
      }

      repairedCount += repairedThisPass;
      // Nothing was repaired — a second pass would re-ask the same question
      // with the same inputs.
      if (repairedThisPass === 0) return repairedCount;
    }

    return repairedCount;
  }

  /**
   * Repair one file the shadow typecheck flagged. One attempt — this is a
   * cheap generation-time net, not a substitute for healBuild's rounds.
   */
  private async repairOneFile(
    ctx: AgentRunContext,
    opts: import("../scaffoldPlan").RepairPromptOptions
  ): Promise<string | undefined> {
    try {
      const prompt = buildRepairPrompt(opts);
      const { parsed } = await this.completeExpectingEdits(
        ctx,
        SCAFFOLD_FILE_SYSTEM,
        prompt,
        (t) => toFileCreations(parseEditBlocks(t)),
        // Self-contained like generateOneFile: the diagnostics and the file
        // are in the prompt, and chat history only crowds them out.
        { useTools: false, noHistory: true }
      );
      const match = pickGeneratedFile(parsed, opts.target.path);
      if (!match) {
        ctx.audit.log("agent", `Scaffold: repair for ${opts.target.path} returned the wrong file — keeping original`);
        return undefined;
      }
      const problem = validateGeneratedContent(opts.target.path, match.content);
      if (problem) {
        ctx.audit.log("agent", `Scaffold: repair for ${opts.target.path} rejected — ${problem}`);
        return undefined;
      }
      return match.content;
    } catch (e: any) {
      ctx.audit.log("agent", `Scaffold: repair for ${opts.target.path} failed (${e?.message ?? e})`);
      return undefined;
    }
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
   * Ask where the new project goes, when the host did not already settle it.
   *
   * This is a genuine fallback: a scaffold node can execute without a
   * pre-chosen target (the run was classified as an edit but planned a
   * scaffold node, a direct software-engineer run, or an empty workspace).
   * It MUST use the same setup panel as the host path — this used to be a
   * second, older implementation with stacked quick inputs, so the same
   * flow showed two completely different UIs depending on how the run was
   * classified.
   */
  private async promptForTargetDir(ctx: AgentRunContext, workspaceRoot: string): Promise<string | undefined> {
    const setup = await ProjectSetupPanel.show({
      name: this.inferProjectName(ctx.prompt) || "new-project",
      // The parent of the workspace, not the workspace itself: a new project
      // belongs beside the current one, not nested inside it.
      parentDir: workspaceRoot
        ? (require("path") as typeof import("path")).dirname(workspaceRoot)
        : (require("os") as typeof import("os")).homedir(),
      prompt: ctx.prompt,
    });
    if (!setup) return undefined;
    if (setup.additionalRequirements) {
      // Fold the extra requirements into this agent's prompt so the manifest
      // planning pass below sees them.
      ctx.prompt = `${ctx.prompt}\n\n## Additional requirements\n${setup.additionalRequirements}`;
      ctx.audit.log("agent", `Scaffold: setup form added extra requirements (${setup.additionalRequirements.length} chars)`);
    }
    ctx.audit.log("agent", `Scaffold: user selected ${setup.targetDir}`);
    return setup.targetDir;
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
