import * as fs from "fs";
import * as path from "path";
import { ASTNode, IDisposable, SearchResult } from "../shared/types";
import { ProjectIndex } from "./projectIndex";
import { TermFrequency, TfidfEmbedder } from "./tfidfEmbedder";

/**
 * EmbeddingsIndex — per-project semantic search.
 *
 * Default backend: local TF-IDF over semantic chunks (no external API).
 * The index is persisted as JSON files under embeddings/.
 *
 * Chunks are stored as sparse term-frequency maps, not vectors: TF is a
 * property of the chunk alone and cannot go stale, while a vector bakes in
 * IDF as of embedding time. IDF is applied inside `embedder.score()` at
 * query time, from the current corpus state. (The old design re-embedded
 * chunks on load() before any document was committed, so a reloaded index
 * ran the whole session with uniform IDF — every term equally interesting.)
 */
export class EmbeddingsIndex implements IDisposable {
  private embedder: TfidfEmbedder;
  private chunks = new Map<string, { filePath: string; line: number; text: string; tf: TermFrequency }>();
  private dirty = false;

  constructor(private dir: string) {
    this.embedder = new TfidfEmbedder();
    this.load();
  }

  indexFile(filePath: string, src: string, ast: ASTNode): void {
    // Drop stale chunks for the file first — a shrunk file must not keep
    // its old tail chunks forever.
    this.deleteChunksFor(filePath);
    const chunks = this.chunkFile(filePath, src, ast);
    for (const c of chunks) {
      this.chunks.set(`${c.filePath}:${c.line}`, { ...c, tf: this.embedder.termFrequency(c.text) });
    }
    // commitDocument retracts the file's previous DF contribution itself.
    this.embedder.commitDocument(filePath, chunks.map((c) => c.text));
    this.dirty = true;
  }

  removeFile(filePath: string): void {
    this.deleteChunksFor(filePath);
    // Without this, deleted APIs keep looking common to IDF forever.
    this.embedder.removeDocument(filePath);
    this.dirty = true;
  }

  private deleteChunksFor(filePath: string): void {
    for (const k of Array.from(this.chunks.keys())) {
      if (k.startsWith(filePath + ":")) this.chunks.delete(k);
    }
  }

  async search(query: string, topK: number, _index: ProjectIndex): Promise<SearchResult[]> {
    if (this.chunks.size === 0) return [];
    const qtf = this.embedder.termFrequency(query);
    const scored: SearchResult[] = [];
    for (const [, c] of this.chunks) {
      const score = this.embedder.score(qtf, c.tf);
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
        // Commit every document's DF FIRST, then take term frequencies.
        // (TF does not depend on DF, but committing first keeps the
        // invariant obvious: after load(), IDF reflects the whole corpus.
        // The old order — embed everything, commit nothing — left IDF
        // uniform for the entire session.)
        const byFile = new Map<string, string[]>();
        for (const c of data) {
          const list = byFile.get(c.filePath) ?? [];
          list.push(c.text);
          byFile.set(c.filePath, list);
        }
        for (const [filePath, texts] of byFile) {
          this.embedder.commitDocument(filePath, texts);
        }
        for (const c of data) {
          this.chunks.set(`${c.filePath}:${c.line}`, { ...c, tf: this.embedder.termFrequency(c.text) });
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
