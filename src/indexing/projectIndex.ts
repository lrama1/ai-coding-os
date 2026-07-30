import * as fs from "fs";
import * as path from "path";
import { minimatch } from "../util/glob";
import { ASTNode, IDisposable, SearchResult } from "../shared/types";
import { TsAstParser } from "../ast/tsAstParser";
import { SymbolTable } from "./symbolTable";
import { EmbeddingsIndex } from "./embeddingsIndex";
import { GraphStore } from "./graphStore";
import { stacks } from "../execution/stackRegistry";

/**
 * ProjectIndex — per-project index shard stored under
 *   <workspace>/.ai-coding/indexes/<project>/
 *
 * Holds:
 *   - metadata.json
 *   - symbols.sqlite (SymbolTable)
 *   - graph.sqlite (GraphStore)
 *   - embeddings/ (EmbeddingsIndex)
 *   - ast/ (cached AST JSON)
 */
export class ProjectIndex implements IDisposable {
  readonly project: string;
  readonly rootPath: string;
  readonly indexDir: string;
  readonly astDir: string;
  readonly embeddingsDir: string;

  readonly symbols: SymbolTable;
  readonly graph: GraphStore;
  readonly embeddings: EmbeddingsIndex;

  private files = new Set<string>();
  private astCache = new Map<string, ASTNode>();
  private astParser = new TsAstParser();

  /**
   * Directory names that should always be excluded from indexing.
   * Used by both the walk() function and the file watcher's refreshFile().
   * Keeping this as a class property so refreshFile can access it.
   *
   * Per-stack build/vendor directories come from the stack registry, so a
   * new language brings its own (Maven's `target`, .NET's `obj`) without an
   * edit here. The rest are stack-independent.
   */
  static readonly EXCLUDED_DIRS = new Set([
    ...stacks.excludedDirNames(),
    // Toolchain dirs no adapter owns
    ".npm", ".nuxt", "env", ".env", ".tox", ".python-version",
    // General build/output
    ".git", "out", "dist", "build", ".ai-coding", "bin", "obj",
    // IDE / tools
    ".vscode", ".idea", ".cache",
    // Windows system
    "$RECYCLE.BIN", "System Volume Information", "Windows",
    "Program Files", "Program Files (x86)", "AppData",
  ]);

  private excludedDirNames = ProjectIndex.EXCLUDED_DIRS;

  constructor(project: string, rootPath: string) {
    this.project = project;
    this.rootPath = rootPath;
    this.indexDir = path.join(rootPath, ".ai-coding", "indexes", project);
    this.astDir = path.join(this.indexDir, "ast");
    this.embeddingsDir = path.join(this.indexDir, "embeddings");
    fs.mkdirSync(this.astDir, { recursive: true });
    fs.mkdirSync(this.embeddingsDir, { recursive: true });

    this.symbols = new SymbolTable(path.join(this.indexDir, "symbols.sqlite"));
    this.graph = new GraphStore(path.join(this.indexDir, "graph.sqlite"));
    this.embeddings = new EmbeddingsIndex(this.embeddingsDir);
  }

  /** Full (re)build. Returns file count. */
  async build(excludeGlobs: string[], maxFiles: number): Promise<number> {
    await this.symbols.clear();
    await this.graph.clear();
    this.embeddings.clear();
    this.files.clear();
    this.astCache.clear();

    const files = await this.walk(this.rootPath, excludeGlobs, maxFiles);
    for (const f of files) {
      this.files.add(f);
      await this.indexFile(f);
    }
    this.writeMetadata();
    return files.length;
  }

  listFiles(): string[] {
    return Array.from(this.files);
  }

  getAST(filePath: string): ASTNode | undefined {
    const cached = this.astCache.get(filePath);
    if (cached) return cached;
    const rel = path.relative(this.rootPath, filePath);
    const astPath = path.join(this.astDir, rel + ".ast.json");
    if (fs.existsSync(astPath)) {
      try {
        const node = JSON.parse(fs.readFileSync(astPath, "utf8")) as ASTNode;
        this.astCache.set(filePath, node);
        return node;
      } catch {
        // fall through
      }
    }
    return undefined;
  }

  getCallGraph(subsystem?: string) {
    return this.graph.getCallGraph(subsystem);
  }

  async searchEmbeddings(query: string, topK: number): Promise<SearchResult[]> {
    return this.embeddings.search(query, topK, this);
  }

  /** Incremental refresh of a single file. */
  async refreshFile(filePath: string, changeType: "create" | "modify" | "delete"): Promise<void> {
    if (changeType === "delete") {
      this.files.delete(filePath);
      this.astCache.delete(filePath);
      await this.symbols.removeFile(filePath);
      await this.graph.removeFile(filePath);
      this.embeddings.removeFile(filePath);
      return;
    }
    if (!this.isIndexable(filePath)) return;
    if (this.isExcluded(filePath)) return;
    this.files.add(filePath);
    await this.indexFile(filePath);
  }

  /**
   * Check if a file path is inside an excluded directory (e.g. node_modules).
   * This is used by the file watcher to skip changes to files that shouldn't
   * be indexed, even if they match the indexable extension list.
   */
  private isExcluded(filePath: string): boolean {
    const parts = filePath.replace(/\\/g, "/").split("/");
    return parts.some((p) => this.excludedDirNames.has(p));
  }

  /**
   * Indexable extensions come from the stack registry (each adapter declares
   * its source extensions) plus the common config/doc set. A new stack is
   * indexed as soon as its adapter is registered.
   */
  private static readonly INDEXABLE_EXTENSIONS = new Set(stacks.indexableExtensions());

  private isIndexable(filePath: string): boolean {
    return ProjectIndex.INDEXABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
  }

  private async indexFile(filePath: string): Promise<void> {
    let src: string;
    try {
      src = fs.readFileSync(filePath, "utf8");
    } catch (e) {
      console.warn(`[ai-coding-os] indexFile: could not read ${filePath}:`, e);
      return;
    }
    const ast = this.astParser.parse(filePath, src);
    this.astCache.set(filePath, ast);
    this.persistAST(filePath, ast);
    // Index into each store independently — if one fails (e.g. SQLite
    // transaction error), the others can still succeed.
    try {
      await this.symbols.indexFile(filePath, ast);
    } catch (e) {
      console.warn(`[ai-coding-os] symbols.indexFile failed for ${filePath}:`, e);
    }
    try {
      await this.graph.indexFile(filePath, ast);
    } catch (e) {
      console.warn(`[ai-coding-os] graph.indexFile failed for ${filePath}:`, e);
    }
    try {
      this.embeddings.indexFile(filePath, src, ast);
    } catch (e) {
      console.warn(`[ai-coding-os] embeddings.indexFile failed for ${filePath}:`, e);
    }
  }

  private persistAST(filePath: string, ast: ASTNode): void {
    const rel = path.relative(this.rootPath, filePath);
    const out = path.join(this.astDir, rel + ".ast.json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(ast));
  }

  private async walk(root: string, excludeGlobs: string[], maxFiles: number): Promise<string[]> {
    const out: string[] = [];
    const stack = [root];
    const alwaysSkip = ProjectIndex.EXCLUDED_DIRS;
    while (stack.length && out.length < maxFiles) {
      const dir = stack.pop()!;
      // Skip Windows system directories that cause EPERM errors
      const baseName = path.basename(dir);
      if (baseName.startsWith("$") || alwaysSkip.has(baseName)) {
        continue;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const rel = path.relative(root, full);
        // Check exclude globs against both the relative path and the name
        if (excludeGlobs.some((g) => minimatch(rel, g) || minimatch(e.name, g))) continue;
        if (e.isDirectory()) {
          // Always skip common dependency/build/cache directories
          if (alwaysSkip.has(e.name) || e.name.startsWith("$")) continue;
          stack.push(full);
        } else if (e.isFile() && this.isIndexable(full)) {
          out.push(full);
          if (out.length >= maxFiles) break;
        }
      }
    }
    return out;
  }

  private writeMetadata(): void {
    const meta = {
      project: this.project,
      rootPath: this.rootPath,
      filesIndexed: this.files.size,
      lastUpdated: Date.now(),
    };
    fs.writeFileSync(path.join(this.indexDir, "metadata.json"), JSON.stringify(meta, null, 2));
  }

  dispose(): void {
    this.symbols.dispose();
    this.graph.dispose();
    this.embeddings.dispose();
  }
}
