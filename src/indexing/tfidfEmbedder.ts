/**
 * TfidfEmbedder — minimal in-process TF-IDF embedder.
 *
 * Not a real semantic model, but provides offline vector similarity
 * over the indexed corpus. Vocabulary is built incrementally as
 * documents are indexed.
 */
export class TfidfEmbedder {
  private vocab = new Map<string, number>(); // term -> index
  private df = new Map<string, number>(); // term -> document frequency
  private docCount = 0;
  private committedDocs = new Set<string>();

  embed(text: string): number[] {
    const tokens = this.tokenize(text);
    const tf = new Map<number, number>();
    for (const t of tokens) {
      let idx = this.vocab.get(t);
      if (idx === undefined) {
        idx = this.vocab.size;
        this.vocab.set(t, idx);
      }
      tf.set(idx, (tf.get(idx) ?? 0) + 1);
    }
    const vec = new Array(this.vocab.size).fill(0);
    const N = Math.max(1, this.docCount);
    for (const [idx, count] of tf) {
      const term = this.termFor(idx);
      const df = this.df.get(term) ?? 1;
      const idf = Math.log((N + 1) / df) + 1;
      vec[idx] = (count / tokens.length) * idf;
    }
    return vec;
  }

  /** Finalize a document: update DF and docCount once. */
  commitDocument(filePath: string, chunks: string[]): void {
    if (this.committedDocs.has(filePath)) return;
    this.committedDocs.add(filePath);
    this.docCount++;
    const terms = new Set<string>();
    for (const c of chunks) for (const t of this.tokenize(c)) terms.add(t);
    for (const t of terms) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .split(/[^a-z0-9_$]+/)
      .filter((t) => t.length > 1);
  }

  private termFor(idx: number): string {
    for (const [k, v] of this.vocab) if (v === idx) return k;
    return "";
  }
}
