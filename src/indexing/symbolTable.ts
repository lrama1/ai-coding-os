import { ASTNode, IDisposable } from "../shared/types";
import { SqliteDb } from "./sqliteDb";

export interface SymbolEntry {
  name: string;
  kind: string;
  filePath: string;
  line: number;
  exported: boolean;
}

/**
 * SymbolTable — SQLite-backed symbol lookup per project.
 * Uses sql.js (WASM) so no native rebuild is required for VS Code's Electron.
 */
export class SymbolTable implements IDisposable {
  private db: SqliteDb | undefined;
  private initPromise: Promise<void> | undefined;

  constructor(private dbPath: string) {}

  private async ensure(): Promise<SqliteDb> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        this.db = await SqliteDb.create(this.dbPath);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS symbols (
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            filePath TEXT NOT NULL,
            line INTEGER NOT NULL,
            exported INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
          CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(filePath);
        `);
      })();
    }
    await this.initPromise;
    return this.db!;
  }

  async indexFile(filePath: string, ast: ASTNode): Promise<void> {
    const db = await this.ensure();
    db.run("DELETE FROM symbols WHERE filePath = ?", [filePath]);
    const rows = this.collectSymbols(ast, filePath);
    db.transaction(() => {
      for (const r of rows) {
        db.run(
          "INSERT INTO symbols (name, kind, filePath, line, exported) VALUES (?, ?, ?, ?, ?)",
          [r.name, r.kind, r.filePath, r.line, r.exported ? 1 : 0]
        );
      }
    });
  }

  async removeFile(filePath: string): Promise<void> {
    const db = await this.ensure();
    db.run("DELETE FROM symbols WHERE filePath = ?", [filePath]);
  }

  async search(name: string, limit = 50): Promise<SymbolEntry[]> {
    const db = await this.ensure();
    return db.all<SymbolEntry>(
      "SELECT * FROM symbols WHERE name LIKE ? LIMIT ?",
      [`%${name}%`, limit]
    );
  }

  async findExact(name: string): Promise<SymbolEntry[]> {
    const db = await this.ensure();
    return db.all<SymbolEntry>("SELECT * FROM symbols WHERE name = ?", [name]);
  }

  async clear(): Promise<void> {
    const db = await this.ensure();
    db.exec("DELETE FROM symbols");
  }

  private collectSymbols(node: ASTNode, filePath: string): SymbolEntry[] {
    const out: SymbolEntry[] = [];
    const walk = (n: ASTNode) => {
      if (
        n.kind === "FunctionDeclaration" ||
        n.kind === "ClassDeclaration" ||
        n.kind === "MethodDeclaration" ||
        n.kind === "VariableDeclaration" ||
        n.kind === "InterfaceDeclaration" ||
        n.kind === "TypeAlias"
      ) {
        if (n.name) {
          out.push({
            name: n.name,
            kind: n.kind,
            filePath,
            line: n.line ?? 1,
            exported: !!n.exported,
          });
        }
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
