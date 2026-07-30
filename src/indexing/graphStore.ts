import { ASTNode, IDisposable } from "../shared/types";
import { SqliteDb } from "./sqliteDb";

export interface CallEdge {
  from: string;
  to: string;
  filePath: string;
  line: number;
}

/**
 * GraphStore — call graph + dependency graph in SQLite (sql.js / WASM).
 */
export class GraphStore implements IDisposable {
  private db: SqliteDb | undefined;
  private initPromise: Promise<void> | undefined;

  constructor(private dbPath: string) {}

  private async ensure(): Promise<SqliteDb> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.db = await SqliteDb.create(this.dbPath);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS call_edges (
            caller TEXT NOT NULL,
            callee TEXT NOT NULL,
            filePath TEXT NOT NULL,
            line INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS imports (
            filePath TEXT NOT NULL,
            target TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_caller ON call_edges(caller);
          CREATE INDEX IF NOT EXISTS idx_callee ON call_edges(callee);
          CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(filePath);
        `);
      })();
    }
    await this.initPromise;
    return this.db!;
  }

  async indexFile(filePath: string, ast: ASTNode): Promise<void> {
    const db = await this.ensure();
    await this.removeFile(filePath);
    const edges = this.collectCalls(ast);
    const imports = this.collectImports(ast);
    db.transaction(() => {
      for (const r of edges) {
        db.run(
          "INSERT INTO call_edges (caller, callee, filePath, line) VALUES (?, ?, ?, ?)",
          [r.from, r.to, r.filePath, r.line]
        );
      }
      for (const r of imports) {
        db.run("INSERT INTO imports (filePath, target) VALUES (?, ?)", [r.filePath, r.target]);
      }
    });
  }

  async removeFile(filePath: string): Promise<void> {
    const db = await this.ensure();
    db.run("DELETE FROM call_edges WHERE filePath = ?", [filePath]);
    db.run("DELETE FROM imports WHERE filePath = ?", [filePath]);
  }

  async getCallGraph(subsystem?: string): Promise<{ edges: CallEdge[] }> {
    const db = await this.ensure();
    const edges = subsystem
      ? db.all<CallEdge>("SELECT * FROM call_edges WHERE filePath LIKE ?", [`%${subsystem}%`])
      : db.all<CallEdge>("SELECT * FROM call_edges");
    return { edges };
  }

  /** Call sites that invoke `callee` — the callers of a function. Indexed lookup. */
  async getCallers(callee: string, limit = 100): Promise<CallEdge[]> {
    const db = await this.ensure();
    return db.all<CallEdge>(
      "SELECT caller as `from`, callee as `to`, filePath, line FROM call_edges WHERE callee = ? LIMIT ?",
      [callee, limit]
    );
  }

  /** Functions that `caller` invokes — what a function depends on. Indexed lookup. */
  async getCallees(caller: string, limit = 100): Promise<CallEdge[]> {
    const db = await this.ensure();
    return db.all<CallEdge>(
      "SELECT caller as `from`, callee as `to`, filePath, line FROM call_edges WHERE caller = ? LIMIT ?",
      [caller, limit]
    );
  }

  async clear(): Promise<void> {
    const db = await this.ensure();
    db.exec("DELETE FROM call_edges; DELETE FROM imports;");
  }

  private collectCalls(node: ASTNode): CallEdge[] {
    const out: CallEdge[] = [];
    const walk = (n: ASTNode, currentFn?: string) => {
      if (n.kind === "FunctionDeclaration" || n.kind === "MethodDeclaration") {
        currentFn = n.name ?? currentFn;
      }
      if (n.kind === "CallExpression" && n.name && currentFn) {
        out.push({ from: currentFn, to: n.name, filePath: n.filePath ?? "", line: n.line ?? 0 });
      }
      for (const c of n.children ?? []) walk(c, currentFn);
    };
    walk(node);
    return out;
  }

  private collectImports(node: ASTNode): Array<{ filePath: string; target: string }> {
    const out: Array<{ filePath: string; target: string }> = [];
    const walk = (n: ASTNode) => {
      if (n.kind === "ImportDeclaration" && n.name) {
        out.push({ filePath: n.filePath ?? "", target: n.name });
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(node);
    return out;
  }

  dispose(): void {
    this.db?.close();
  }
}
