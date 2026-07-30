import * as vscode from "vscode";
import * as path from "path";
import { ContextManager } from "../context/contextManager";
import { AuditLog } from "../orchestration/auditLog";
import { PermissionStore } from "../orchestration/permissionStore";
import { ASTNode, SearchResult } from "../shared/types";
import { IndexService } from "../indexing/indexService";
import { AgentInstance } from "../shared/types";
import { minimatch } from "../util/glob";
import { RunCancellation, RunCancelledError } from "./cancellation";

/**
 * ToolRouter — the only sanctioned path for agents to access the workspace.
 *
 * Every read/write/search goes through here so that:
 *   1. Context visibility is enforced (spec §7.3)
 *   2. Audit entries are written (spec §12.4)
 *   3. Guardrails can intercept writes (spec §9)
 *
 * Agents receive a ToolRouter instance scoped to their agentId; attempts to
 * access files outside the active context profile throw.
 */
export class ToolRouter {
  constructor(
    private agentId: string,
    private contextManager: ContextManager,
    private indexService: IndexService,
    private audit: AuditLog,
    private permissions: PermissionStore,
    private allowedTools: string[] = ["read", "write", "search", "runCommand"],
    private instance?: AgentInstance,
    /** Generated-project root used before it becomes a VS Code workspace folder. */
    private scopeRoot?: string,
    private cancellation?: RunCancellation
  ) {}

  /** Read a file's contents. Throws if not visible to this agent. */
  async readFile(filePath: string): Promise<string> {
    this.assertTool("read");
    this.assertScope(filePath, "read");
    this.assertVisible(filePath);
    this.audit.log("agent", `${this.agentId} read ${filePath}`);
    const uri = vscode.Uri.file(filePath);
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf8");
  }

  /** Write a file (used by Refactor/Style agents). Records a diff for approval. */
  async writeFile(filePath: string, content: string): Promise<{ before: string; after: string }> {
    this.assertTool("write");
    this.assertScope(filePath, "write");
    this.assertVisible(filePath);
    let before = "";
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
      before = Buffer.from(bytes).toString("utf8");
    } catch {
      // new file
    }
    this.audit.log("agent", `${this.agentId} staged write to ${filePath}`, {
      beforeLen: before.length,
      afterLen: content.length,
    });
    // NOTE: actual write happens via Guardrails.applyApproved after user approval.
    return { before, after: content };
  }

  /** List files in a directory (recursive, respects visibility). */
  async listFiles(dirPath: string, recursive = true): Promise<string[]> {
    this.assertTool("read");
    // Refuse to scan if the path is empty, ".", or the filesystem root —
    // this happens when no workspace is open and prevents runaway scans
    // of the entire CWD (which could be C:\Windows\System32 on Windows).
    if (!dirPath || dirPath === "." || dirPath === "/" || /^[A-Z]:\\?$/i.test(dirPath)) {
      this.audit.log("guardrail", `${this.agentId} listFiles refused: invalid root "${dirPath}" (no workspace open?)`);
      return [];
    }
    this.assertVisible(dirPath);
    const out: string[] = [];
    await this.walk(dirPath, recursive, out);
    return out;
  }

  /** Get the cached AST for a file. */
  getAST(filePath: string): ASTNode | undefined {
    this.assertTool("read");
    this.assertScope(filePath, "read");
    this.assertVisible(filePath);
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
    if (!folder) return undefined;
    return this.indexService.getProjectIndex(folder.name).getAST(filePath);
  }

  /** Symbol search across visible projects. */
  async searchSymbols(name: string, limit = 50) {
    this.assertTool("search");
    const results: Array<{ name: string; kind: string; filePath: string; line: number; exported: boolean }> = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const idx = this.indexService.getProjectIndex(folder.name);
      const syms = await idx.symbols.search(name, limit);
      for (const s of syms) {
        if (this.contextManager.isVisible(this.agentId, s.filePath)) {
          results.push(s);
        }
      }
    }
    this.audit.log("agent", `${this.agentId} symbol search "${name}" → ${results.length} hits`);
    return results;
  }

  /** Semantic search across visible projects. */
  async searchSemantic(query: string, topK = 10): Promise<SearchResult[]> {
    this.assertTool("search");
    const out: SearchResult[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const idx = this.indexService.getProjectIndex(folder.name);
      const results = await idx.searchEmbeddings(query, topK);
      for (const r of results) {
        if (this.contextManager.isVisible(this.agentId, r.filePath)) {
          out.push(r);
        }
      }
    }
    this.audit.log("agent", `${this.agentId} semantic search "${query}" → ${out.length} hits`);
    return out;
  }

  /**
   * Where a symbol is used: call sites that invoke it (from the call
   * graph index) plus its declaration sites (from the symbol table).
   * This is what lets a refactor worker see a change's blast radius
   * instead of grepping and hoping.
   */
  async findUsages(name: string, limit = 50): Promise<{
    callers: Array<{ from: string; filePath: string; line: number }>;
    callees: Array<{ to: string; filePath: string; line: number }>;
    declarations: Array<{ kind: string; filePath: string; line: number }>;
  }> {
    this.assertTool("search");
    const callers: Array<{ from: string; filePath: string; line: number }> = [];
    const callees: Array<{ to: string; filePath: string; line: number }> = [];
    const declarations: Array<{ kind: string; filePath: string; line: number }> = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const idx = this.indexService.getProjectIndex(folder.name);
      for (const e of await idx.graph.getCallers(name, limit)) {
        if (this.contextManager.isVisible(this.agentId, e.filePath)) {
          callers.push({ from: e.from, filePath: e.filePath, line: e.line });
        }
      }
      for (const e of await idx.graph.getCallees(name, limit)) {
        if (this.contextManager.isVisible(this.agentId, e.filePath)) {
          callees.push({ to: e.to, filePath: e.filePath, line: e.line });
        }
      }
      for (const s of await idx.symbols.findExact(name)) {
        if (this.contextManager.isVisible(this.agentId, s.filePath)) {
          declarations.push({ kind: s.kind, filePath: s.filePath, line: s.line });
        }
      }
    }
    this.audit.log(
      "agent",
      `${this.agentId} find_usages "${name}" → ${callers.length} caller(s), ${declarations.length} declaration(s)`
    );
    return { callers: callers.slice(0, limit), callees: callees.slice(0, limit), declarations };
  }

  /** Call graph for a subsystem (or whole workspace). */
  async getCallGraph(subsystem?: string) {
    this.assertTool("search");
    const out: Array<{ from: string; to: string; filePath: string; line: number }> = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const idx = this.indexService.getProjectIndex(folder.name);
      const g = await idx.graph.getCallGraph(subsystem);
      for (const e of g.edges) {
        if (this.contextManager.isVisible(this.agentId, e.filePath)) {
          out.push(e);
        }
      }
    }
    return out;
  }

  /** Run a shell command (e.g. tests). Restricted to test runners. */
  /**
   * Run a shell command. Prompts the user for permission before executing
   * (like Copilot/Claude Code). The user sees the exact command and can
   * approve, deny, or allow all similar commands.
   */
  async runCommand(command: string, args: string[], cwd?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    this.cancellation?.throwIfCancelled();
    this.assertTool("runCommand");
    const cmdStr = `${command} ${args.join(" ")}`;
    // Check if this command category is already approved
    if (!this.permissions.isApproved(command, args)) {
      const approved = await this.promptForCommandPermission(command, args, cwd);
      if (!approved) {
        this.audit.log("guardrail", `${this.agentId} command denied by user: ${cmdStr}`, { cwd });
        throw new Error(`Command denied by user: ${cmdStr}`);
      }
    } else {
      this.audit.log("guardrail", `${this.agentId} command auto-approved (category: ${command}): ${cmdStr}`);
    }
    this.audit.log("agent", `${this.agentId} run ${cmdStr}`, { cwd });
    const { exec } = require("child_process") as typeof import("child_process");
    const timeoutMs = Math.max(
      1000,
      vscode.workspace.getConfiguration("aiCodingOS.runtimeVerification").get<number>("commandTimeoutMs", 120000)
    );
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value: { exitCode: number; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        this.cancellation?.signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const child = exec(cmdStr, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        const timedOut = !!err && (err as any).killed && (err as any).signal === "SIGTERM";
        if (timedOut) {
          this.audit.log("agent", `${this.agentId} command timed out after ${timeoutMs}ms: ${cmdStr}`, { cwd });
        }
        finish({
          exitCode: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0,
          stdout: stdout?.toString() ?? "",
          stderr: `${stderr?.toString() ?? ""}${timedOut ? `\nCommand timed out after ${timeoutMs}ms.` : ""}`,
        });
      });
      const onAbort = () => {
        if (settled) return;
        settled = true;
        // Stop package-manager child processes too, not merely the shell.
        if (process.platform === "win32" && child.pid) {
          require("child_process").exec(`taskkill /pid ${child.pid} /T /F`, () => undefined);
        } else child.kill("SIGTERM");
        reject(new RunCancelledError("Command cancelled by user."));
      };
      this.cancellation?.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Prompt the user for permission to run a command. Returns true if approved. */
  private async promptForCommandPermission(command: string, args: string[], cwd?: string): Promise<boolean> {
    const cmdStr = `${command} ${args.join(" ")}`;
    const detail = cwd ? `Working directory: ${cwd}` : undefined;
    const choice = await vscode.window.showWarningMessage(
      `AI Coding OS wants to run: ${cmdStr}`,
      { modal: true, detail },
      "Allow",
      "Allow all",
      "Deny"
    );
    if (choice === "Allow all") {
      this.permissions.grant(command, args);
      this.audit.log("guardrail", `Permission granted for all ${command} commands`);
      return true;
    }
    return choice === "Allow";
  }

  /** Assert that a path is visible to this agent; throw if not. */
  private assertVisible(filePath: string): void {
    if (!this.contextManager.isVisible(this.agentId, filePath)) {
      this.audit.log("guardrail", `${this.agentId} blocked from ${filePath}`);
      throw new Error(`Agent ${this.agentId} attempted to access restricted context: ${filePath}`);
    }
  }

  private assertTool(required: "read" | "write" | "search" | "runCommand"): void {
    const aliases: Record<typeof required, string[]> = {
      read: ["read", "search", "runLogs", "runTests", "runCommand"],
      write: ["write", "applyDiff", "createFiles"],
      search: ["search", "taskGraph", "runLogs"],
      runCommand: ["runCommand", "runTests", "runLogs"],
    };
    if (aliases[required].some((tool) => this.allowedTools.includes(tool))) return;
    this.audit.log("guardrail", `${this.agentId} blocked from tool ${required}`, { instanceId: this.instance?.instanceId });
    throw new Error(`Worker ${this.instance?.instanceId ?? this.agentId} is not allowed to use ${required}`);
  }

  private assertScope(filePath: string, mode: "read" | "write"): void {
    if (!this.instance) return;
    const scopes = mode === "read" ? this.instance.readScopes : this.instance.writeScopes;
    if (scopes.length === 0) {
      throw new Error(`Worker ${this.instance.instanceId} has no ${mode} scope`);
    }
    const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
    const root = this.scopeRoot ?? workspace?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
    const relative = root ? path.relative(root, filePath).replace(/\\/g, "/") : filePath.replace(/\\/g, "/");
    if (scopes.some((scope) => scope === "**" || minimatch(relative, scope))) return;
    this.audit.log("guardrail", `${this.agentId} blocked outside ${mode} scope: ${filePath}`, {
      instanceId: this.instance.instanceId,
      scopes,
    });
    throw new Error(`Worker ${this.instance.instanceId} cannot ${mode} outside scopes: ${scopes.join(", ")}`);
  }

  /** Common directories to skip during file walks. */
  private static readonly SKIP_DIRS = new Set([
    "node_modules", ".git", "out", "dist", "build", ".ai-coding",
    "$RECYCLE.BIN", "System Volume Information", "Windows",
    "Program Files", "Program Files (x86)", "AppData",
    ".cache", ".npm", ".vscode", "__pycache__", ".venv", "venv",
    "target", "bin", "obj",
  ]);

  private async walk(dirPath: string, recursive: boolean, out: string[], depth = 0): Promise<void> {
    // Hard limit on total files and depth to prevent runaway scans
    if (out.length > 50000 || depth > 20) return;
    // Skip Windows system directories and common build/dep dirs
    const baseName = path.basename(dirPath);
    if (baseName.startsWith("$") || ToolRouter.SKIP_DIRS.has(baseName)) {
      return;
    }
    let entries: vscode.Uri[];
    try {
      entries = (await vscode.workspace.fs.readDirectory(vscode.Uri.file(dirPath))).map(([n]) =>
        vscode.Uri.file(path.join(dirPath, n))
      );
    } catch {
      return;
    }
    for (const uri of entries) {
      const fsPath = uri.fsPath;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type === vscode.FileType.Directory) {
          if (recursive) await this.walk(fsPath, recursive, out, depth + 1);
        } else if (stat.type === vscode.FileType.File) {
          if (this.contextManager.isVisible(this.agentId, fsPath)) {
            out.push(fsPath);
          }
        }
      } catch {
        // EPERM or other errors on individual entries — skip silently
      }
    }
  }
}
