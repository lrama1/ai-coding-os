import * as path from "path";
import * as vscode from "vscode";
import { ContextProfile } from "../shared/types";

/**
 * ContextManager — owns context profiles and enforces per-agent visibility.
 *
 * Profiles are stored in <workspace>/.ai-coding/context-profiles.json.
 * The ToolRouter queries isVisible() before allowing file access.
 */
export class ContextManager implements vscode.Disposable {
  private profiles = new Map<string, ContextProfile>();
  private activeProfileId: string | undefined;
  private readonly profilesPath: string;
  private readonly emitter = new vscode.EventEmitter<ContextProfile[]>();
  readonly onProfilesChange = this.emitter.event;

  constructor(private workspaceRoot: string) {
    this.profilesPath = path.join(workspaceRoot, ".ai-coding", "context-profiles.json");
    this.load();
  }

  list(): ContextProfile[] {
    return Array.from(this.profiles.values());
  }

  get(id: string): ContextProfile | undefined {
    return this.profiles.get(id);
  }

  getActive(): ContextProfile | undefined {
    return this.activeProfileId ? this.profiles.get(this.activeProfileId) : undefined;
  }

  setActive(id: string | undefined): void {
    this.activeProfileId = id;
  }

  save(profile: ContextProfile): void {
    this.profiles.set(profile.id, profile);
    this.persist();
    this.emitter.fire(this.list());
  }

  delete(id: string): void {
    this.profiles.delete(id);
    this.persist();
    this.emitter.fire(this.list());
  }

  /**
   * Returns true if `filePath` is visible to `agentId` under the active profile.
   * If no profile is active, everything is visible (default behavior).
   */
  isVisible(agentId: string, filePath: string): boolean {
    const profile = this.getActive();
    if (!profile) return true;
    const rel = path.relative(this.workspaceRoot, filePath).replace(/\\/g, "/");
    if (profile.excluded.some((g) => this.match(rel, g) || this.match(filePath, g))) return false;
    if (profile.included.length === 0) return true;
    if (profile.included.some((g) => this.match(rel, g) || this.match(filePath, g))) {
      const vis = profile.agentVisibility[agentId];
      if (vis && !vis.includes("*") && !vis.some((p) => rel.startsWith(p))) return false;
      return true;
    }
    return false;
  }

  private match(s: string, pattern: string): boolean {
    if (!pattern) return false;
    if (pattern === "*") return true;
    // simple glob: support prefix and ** wildcards
    const re = new RegExp(
      "^" +
        pattern
          .split("*")
          .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*") +
        "$",
      "i"
    );
    return re.test(s.replace(/\\/g, "/"));
  }

  private load(): void {
    try {
      const fs = require("fs");
      if (fs.existsSync(this.profilesPath)) {
        const arr = JSON.parse(fs.readFileSync(this.profilesPath, "utf8")) as ContextProfile[];
        for (const p of arr) this.profiles.set(p.id, p);
      }
    } catch {
      // ignore
    }
  }

  private persist(): void {
    const fs = require("fs");
    const dir = path.dirname(this.profilesPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.profilesPath, JSON.stringify(this.list(), null, 2));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
