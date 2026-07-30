import { Agent, AgentRunContext, AgentRunResult } from "../agent";
import { openDecisions } from "../projectDecisions";
import { AgentDomain, CatalogAgentId, TaskGraph, WorkerAgentId } from "../../shared/types";
import { ARCHITECT_PLAN_SYSTEM, ARCHITECT_SYSTEM, buildArchitectUserPrompt } from "../prompts";

/**
 * ArchitectAgent — decomposes a user request into a TaskGraph.
 *
 * The graph is then executed by the TaskGraphExecutor, which dispatches
 * each node to the appropriate agent.
 */
export class ArchitectAgent extends Agent {
  readonly id = "architect" as const;

  async run(ctx: AgentRunContext): Promise<AgentRunResult> {
    if (ctx.roleId === "architect") {
      ctx.onProgress?.("planning", "Architect analyzing project…");
      const contextSummary = await this.buildContextSummary(ctx);
      const prompt = `${contextSummary}\n\n---\n\nUser request:\n${ctx.prompt}`;
      const text = await this.complete(ctx, ARCHITECT_PLAN_SYSTEM, prompt);
      ctx.audit.log("agent", `Architect produced a read-only plan (${text.length} chars)`);
      return { text };
    }
    ctx.onProgress?.("planning", "Architect building task graph…");
    ctx.audit.log("agent", `Architect: building context summary…`);
    const contextSummary = await this.buildContextSummary(ctx);
    ctx.audit.log("agent", `Architect: context summary ready (${contextSummary.length} chars), calling LLM…`);
    // Plan time is the cheapest possible moment to settle an unknown that
    // would otherwise be guessed and then healed: one question here beats a
    // remediation round, an approval cycle, and a re-verification later.
    const clarifications = await this.clarifyBeforePlanning(ctx);
    ctx.onProgress?.("planning", "Architect calling LLM…");
    const peerMessages = this.formatPeerMessages(ctx);
    const targetHint = ctx.targetDir
      ? `\n\nNEW PROJECT TARGET: ${ctx.targetDir}\nCreate the requested project only under this separate target folder, not in the currently open workspace.`
      : "";
    const userPrompt = buildArchitectUserPrompt(
      `${peerMessages}${clarifications}${ctx.prompt}`,
      `${contextSummary}${targetHint}`
    );
    const text = await this.complete(ctx, ARCHITECT_SYSTEM, userPrompt);

    // Log the raw LLM response for debugging (truncated to 500 chars)
    const preview = text.length > 500 ? text.slice(0, 500) + "…" : text;
    ctx.audit.log("agent", `Architect raw LLM response (${text.length} chars): ${preview}`);

    const taskGraph = this.parseTaskGraph(text);
    ctx.audit.log("agent", `Architect produced task graph with ${taskGraph.nodes.length} nodes`);

    // If the LLM didn't produce a valid task graph, it may have asked
    // clarifying questions. Return the text so the user can answer.
    if (taskGraph.nodes.length === 0) {
      ctx.audit.log("agent", `Architect did not produce a task graph — returning text response`);
      return { text };
    }

    return { text, taskGraph };
  }

  /**
   * Ask about the decisions that shape a whole generated project, when the
   * request left them open.
   *
   * Deliberately narrow: only for NEW projects (ctx.targetDir is set), only
   * where the request is genuinely silent, and only for choices that change
   * the code rather than confirm it. Every question carries a default, so a
   * user who ignores the panel gets exactly today's behaviour.
   */
  private async clarifyBeforePlanning(ctx: AgentRunContext): Promise<string> {
    if (!ctx.askUser || !ctx.targetDir) return "";
    // Normally the setup form has already settled these, so this loop does
    // nothing. It matters for the paths that skip the form: a scaffold node
    // reached without one, or a run the form did not cover.
    const open = openDecisions(ctx.prompt).filter((d) => !ctx.settledDecisions?.has(d.id));
    if (open.length === 0) return "";

    const parts: string[] = [];
    for (const decision of open) {
      parts.push(
        await this.askUserForPromptText(ctx, {
          question: decision.question,
          detail: decision.detail,
          choices: decision.choices,
          defaultAnswer: decision.defaultAnswer,
        })
      );
    }
    const text = parts.filter(Boolean).join("");
    if (text) ctx.audit.log("agent", `Architect resolved ${parts.filter(Boolean).length} clarification(s) before planning`);
    return text ? `## Decisions already settled with the user\n${text}\n---\n\n` : "";
  }

  private async buildContextSummary(ctx: AgentRunContext): Promise<string> {
    try {
      const root = ctx.targetDir ? { fsPath: ctx.targetDir } : await this.getWorkspaceRoot();
      if (!root) {
        ctx.audit.log("agent", `Architect: no workspace open — treating as greenfield project`);
        return "PROJECT TYPE: GREENFIELD (no workspace open). The user wants to create something new.";
      }
      ctx.audit.log("agent", `Architect: listing files in ${root.fsPath}…`);
      // Add a timeout so we don't hang forever scanning a huge directory
      const files = await Promise.race([
        ctx.tools.listFiles(root.fsPath),
        new Promise<string[]>((_, reject) =>
          setTimeout(() => reject(new Error("File listing timed out after 15s")), 15000)
        ),
      ]);
      if (files.length === 0) {
        ctx.audit.log("agent", `Architect: workspace is empty (0 files)`);
        return "PROJECT TYPE: GREENFIELD (workspace is empty). The user wants to create something new.";
      }
      ctx.audit.log("agent", `Architect: found ${files.length} files`);
      const visible = files.slice(0, 100);
      const targetHint = ctx.targetDir ? "FOLLOW-UP TARGET: use this generated project, not other workspace folders.\n\n" : "";
      return `${targetHint}PROJECT TYPE: EXISTING PROJECT (workspace has ${files.length} files).\n\nIndexed files (showing first 100 of ${files.length}):\n${visible.map((f: string) => "- " + f).join("\n")}`;
    } catch (e: any) {
      ctx.audit.log("agent", `Architect could not list files: ${e?.message ?? e}`);
      return "PROJECT TYPE: UNKNOWN (could not list files). This may be a greenfield project.";
    }
  }

  private async getWorkspaceRoot(): Promise<{ fsPath: string } | null> {
    const vscode = require("vscode");
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      return null;
    }
    return folders[0].uri;
  }

  /** Parse the LLM's JSON output into a TaskGraph. Tolerates prose fences and surrounding text. */
  private parseTaskGraph(text: string): TaskGraph {
    const json = this.extractJson(text);
    if (!json) {
      return { id: `graph-${Date.now()}`, nodes: [], createdAt: Date.now() };
    }
    try {
      const parsed = JSON.parse(json);
      // Handle both { nodes: [...] } and bare [ ... ] formats
      const rawNodes = Array.isArray(parsed) ? parsed : (parsed.nodes ?? []);
      const allowedWorkers = new Set<WorkerAgentId>([
        "refactor", "test", "debugger", "style", "navigation", "scaffold", "verifier", "reviewer",
      ]);
      const allowedRoles = new Set<CatalogAgentId>([
        "auto", "architect", "software-engineer", "debugger", "qa-engineer", "code-reviewer",
      ]);
      const allowedDomains = new Set<AgentDomain>([
        "general", "frontend", "backend", "data", "infrastructure", "security", "documentation", "integration",
      ]);
      const seenIds = new Set<string>();
      const nodes = rawNodes.flatMap((n: any, i: number) => {
        const workerId = n.agentId as WorkerAgentId;
        if (!allowedWorkers.has(workerId)) return [];
        const id = typeof n.id === "string" && n.id ? n.id : `node-${i + 1}`;
        if (seenIds.has(id)) return [];
        seenIds.add(id);
        const roleId: CatalogAgentId = allowedRoles.has(n.roleId)
          ? n.roleId
          : workerId === "test" || workerId === "verifier"
            ? "qa-engineer"
            : workerId === "debugger"
              ? "debugger"
              : workerId === "reviewer"
                ? "code-reviewer"
                : "software-engineer";
        const domain: AgentDomain = allowedDomains.has(n.domain) ? n.domain : "general";
        const instanceId = typeof n.instanceId === "string" && n.instanceId
          ? n.instanceId
          : `${domain}-${workerId}-${i + 1}`;
        return [{
          id,
          type: n.type ?? workerId,
          agentId: workerId,
          instanceId,
          roleId,
          domain,
          displayName: typeof n.displayName === "string" ? n.displayName : this.defaultDisplayName(workerId, domain),
          readScopes: this.normalizeScopes(n.readScopes, ["**"]),
          writeScopes: this.normalizeScopes(n.writeScopes, this.defaultWriteScopes(workerId, domain)),
          inputs: n.inputs ?? {},
          outputs: undefined,
          status: "pending" as const,
          logs: [],
          dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn.filter((d: unknown) => typeof d === "string") : [],
        }];
      });
      return { id: `graph-${Date.now()}`, nodes, createdAt: Date.now() };
    } catch {
      return { id: `graph-${Date.now()}`, nodes: [], createdAt: Date.now() };
    }
  }

  private normalizeScopes(value: unknown, fallback: string[]): string[] {
    if (!Array.isArray(value)) return fallback;
    const scopes = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return scopes.length > 0 ? scopes : fallback;
  }

  private defaultWriteScopes(workerId: WorkerAgentId, domain: AgentDomain): string[] {
    if (["architect", "navigation", "verifier", "reviewer", "debugger"].includes(workerId)) return [];
    if (domain === "frontend") return ["frontend/**", "client/**"];
    if (domain === "backend") return ["backend/**", "server/**"];
    if (domain === "data") return ["data/**", "db/**", "migrations/**"];
    if (domain === "integration") return ["**"];
    return ["**"];
  }

  private defaultDisplayName(workerId: WorkerAgentId, domain: AgentDomain): string {
    const domainName = domain === "general" ? "" : `${domain[0].toUpperCase()}${domain.slice(1)} `;
    const workerName: Record<WorkerAgentId, string> = {
      architect: "Planner",
      refactor: "Software Engineer",
      test: "QA Engineer",
      debugger: "Debugger",
      style: "Style Reviewer",
      inline: "Inline Editor",
      navigation: "Explorer",
      scaffold: "Scaffolder",
      verifier: "Verifier",
      reviewer: "Code Reviewer",
    };
    return `${domainName}${workerName[workerId]}`.trim();
  }

  private extractJson(text: string): string | undefined {
    // Try 1: ```json ... ``` fenced block (non-greedy)
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) {
      const candidate = fenced[1].trim();
      if (this.looksLikeJson(candidate)) return candidate;
    }
    // Try 2: Find the first { ... } that contains "nodes"
    const objStart = text.indexOf("{");
    const objEnd = text.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      const candidate = text.slice(objStart, objEnd + 1);
      if (this.looksLikeJson(candidate) && candidate.includes("nodes")) return candidate;
    }
    // Try 3: Find a [ ... ] array (bare task graph format)
    const arrStart = text.indexOf("[");
    const arrEnd = text.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      const candidate = text.slice(arrStart, arrEnd + 1);
      if (this.looksLikeJson(candidate)) return candidate;
    }
    return undefined;
  }

  private looksLikeJson(s: string): boolean {
    const trimmed = s.trim();
    if (!trimmed) return false;
    return trimmed.startsWith("{") || trimmed.startsWith("[");
  }
}
