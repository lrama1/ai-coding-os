import * as fs from "fs";
import * as path from "path";

/**
 * SqliteDb — thin wrapper around sql.js (WASM SQLite).
 *
 * Why not better-sqlite3? VS Code's extension host runs on Electron's Node,
 * whose NODE_MODULE_VERSION differs from stock Node. Native modules must be
 * rebuilt against Electron's headers, which is fragile across VS Code updates.
 * sql.js is pure WASM and works everywhere with zero rebuilds.
 *
 * The DB is held in memory and persisted to disk on every mutating call
 * (cheap for our index sizes). Reads are synchronous.
 */
export class SqliteDb {
  private db: import("sql.js").Database | undefined;
  private readonly dbPath: string;

  private constructor(dbPath: string, db: import("sql.js").Database) {
    this.dbPath = dbPath;
    this.db = db;
  }

  static async create(dbPath: string): Promise<SqliteDb> {
    const initSqlJs = require("sql.js");
    const SQL = await initSqlJs();
    let db: import("sql.js").Database;
    if (fs.existsSync(dbPath)) {
      const buf = fs.readFileSync(dbPath);
      db = new SQL.Database(buf);
    } else {
      db = new SQL.Database();
    }
    const instance = new SqliteDb(dbPath, db);
    instance.exec("PRAGMA journal_mode = MEMORY;");
    return instance;
  }

  exec(sql: string): void {
    this.db!.exec(sql);
    this.persist();
  }

  run(sql: string, params: any[] = []): void {
    this.db!.run(sql, params);
    this.persist();
  }

  prepare(sql: string): Statement {
    return new Statement(this.db!.prepare(sql));
  }

  all<T = any>(sql: string, params: any[] = []): T[] {
    const stmt = this.db!.prepare(sql);
    stmt.bind(params);
    const out: T[] = [];
    while (stmt.step()) out.push(stmt.getAsObject() as T);
    stmt.free();
    return out;
  }

  transaction(fn: () => void): void {
    this.db!.run("BEGIN");
    try {
      fn();
      this.db!.run("COMMIT");
    } catch (e) {
      this.db!.run("ROLLBACK");
      throw e;
    }
    this.persist();
  }

  private persist(): void {
    if (!this.db) return;
    const data = this.db.export();
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    fs.writeFileSync(this.dbPath, Buffer.from(data));
  }

  close(): void {
    this.persist();
    this.db?.close();
    this.db = undefined;
  }
}

/** Minimal statement wrapper exposing run/all semantics. */
class Statement {
  constructor(private stmt: import("sql.js").Statement) {}

  run(params: any[] = []): void {
    this.stmt.bind(params);
    this.stmt.step();
    this.stmt.reset();
    // owner.persist handled by SqliteDb.transaction or explicit persist
  }

  all<T = any>(params: any[] = []): T[] {
    this.stmt.bind(params);
    const out: T[] = [];
    while (this.stmt.step()) out.push(this.stmt.getAsObject() as T);
    this.stmt.reset();
    return out;
  }

  free(): void {
    this.stmt.free();
  }
}
