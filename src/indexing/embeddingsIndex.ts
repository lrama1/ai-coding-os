import * as fs from "fs";
import * as path from "path";
import { ASTNode, IDisposable, SearchResult } from "../shared/types";
import { ProjectIndex } from "./projectIndex";
import { TfidfEmbedder } from "./tfidfEmbedder";

/**
 * EmbeddingsIndex — per-project semantic search.
 *
 * Default backend: local TF-IDF over semantic chunks (no external API).
 * The index is persisted as JSON files under embeddings/.
 *
 * This is intentionally simple and offline. A real implementation would
 * swap in a vector model (e.g. transformers.js or an API-backed embedder).
 */
export class EmbeddingsIndex implements IDisposable {
  private embedder: TfidfEmbedder;
  private chunks = new Map<string, { filePath: string; line: number; text: string; vec: number[] }>();
  private dirty = false;

  constructor(private dir: string) {
    this.embedder = new TfidfEmbedder();
    this.load();
  }

  indexFile(filePath: string, src: string, ast: ASTNode): void {
    const chunks = this.chunkFile(filePath, src, ast);
    for (const c of chunks) {
      const vec = this.embedder.embed(c.text);
      this.chunks.set(`${c.filePath}:${c.line}`, { ...c, vec });
    }
    this.embedder.commitDocument(filePath, chunks.map((c) => c.text));
    this.dirty = true;
  }

  removeFile(filePath: string): void {
    for (const k of Array.from(this.chunks.keys())) {
      if (k.startsWith(filePath + ":")) this.chunks.delete(k);
    }
    this.dirty = true;
  }

  async search(query: string, topK: number, _index: ProjectIndex): Promise<SearchResult[]> {
    if (this.chunks.size === 0) return [];
    const qvec = this.embedder.embed(query);
    const scored: SearchResult[] = [];
    for (const [, c] of this.chunks) {
      const score = cosine(qvec, c.vec);
      scored.push({
        filePath: c.filePath,
        score,
        snippet: c.text.slice(0, 200),
        line: c.line,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  clear(): void {
    this.chunks.clear();
    this.embedder = new TfidfEmbedder();
    this.dirty = true;
  }

  private chunkFile(filePath: string, src: string, ast: ASTNode): Array<{ filePath: string; line: number; text: string }> {
    const out: Array<{ filePath: string; line: number; text: string }> = [];
    const walk = (n: ASTNode) => {
      if (
        n.kind === "FunctionDeclaration" ||
        n.kind === "MethodDeclaration" ||
        n.kind === "ClassDeclaration" ||
        n.kind === "InterfaceDeclaration"
      ) {
        const start = n.line ?? 1;
        const text = n.text ?? this.extractText(src, n);
        if (text) out.push({ filePath, line: start, text });
      }
      for (const c of n.children ?? []) walk(c);
    };
    walk(ast);
    if (out.length === 0) {
      // Fallback: chunk by lines
      const lines = src.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 40) {
        out.push({ filePath, line: i + 1, text: lines.slice(i, i + 40).join("\n") });
      }
    }
    return out;
  }

  private extractText(src: string, n: ASTNode): string {
    if (!n.line || !n.endLine) return "";
    const lines = src.split(/\r?\n/);
    return lines.slice(n.line - 1, n.endLine).join("\n");
  }

  private load(): void {
    const p = path.join(this.dir, "chunks.json");
    if (fs.existsSync(p)) {
      try {
        const data = JSON.parse(fs.readFileSync(p, "utf8")) as Array<{
          filePath: string;
          line: number;
          text: string;
        }>;
        for (const c of data) {
          this.chunks.set(`${c.filePath}:${c.line}`, { ...c, vec: this.embedder.embed(c.text) });
        }
      } catch {
        // ignore corrupt
      }
    }
  }

  dispose(): void {
    if (!this.dirty) return;
    const p = path.join(this.dir, "chunks.json");
    const arr = Array.from(this.chunks.values()).map(({ filePath, line, text }) => ({
      filePath,
      line,
      text,
    }));
    fs.writeFileSync(p, JSON.stringify(arr));
  }
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
