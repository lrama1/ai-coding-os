/**
 * TfidfEmbedder — in-process lexical relevance over the indexed corpus.
 *
 * Not a neural model, but two properties matter more than the model here:
 *
 * 1. **Sub-token matching.** Code identifiers are compound words: a query
 *    for "fetch user" must match `getUserById` and `fetchUser`. The
 *    tokenizer therefore splits camelCase, PascalCase, snake_case, and
 *    digit boundaries, and indexes BOTH the whole identifier and its parts
 *    (the whole identifier is the strongest exact-match signal; the parts
 *    are what natural-language queries actually contain).
 *
 * 2. **No stale weights.** The previous design embedded each chunk into a
 *    dense vector at index time, freezing IDF as of that moment while the
 *    vocabulary kept growing — and on load() chunks were re-embedded before
 *    any document was committed, so IDF was uniform for the whole session.
 *    This version stores sparse term-frequency maps and applies IDF at
 *    query time, so every chunk is always scored with the same, current
 *    weighting as the query. A TF map cannot go stale.
 *
 * Scoring is TF-IDF cosine over the sparse maps, with sublinear TF
 * (1 + log tf) so a term repeated forty times in a big chunk does not drown
 * everything else.
 */

/** A sparse term-frequency map: term -> raw count. */
export type TermFrequency = Map<string, number>;

/** Split a compound identifier into sub-tokens. Exported for tests. */
export function splitIdentifier(word: string): string[] {
  const parts = word
    // snake_case / $ separators
    .split(/[_$]+/)
    // camelCase and PascalCase boundaries, and letter/digit boundaries:
    // "getUserByID2" -> "get", "User", "By", "ID", "2"
    .flatMap((p) =>
      p
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/([A-Za-z])([0-9])/g, "$1 $2")
        .replace(/([0-9])([A-Za-z])/g, "$1 $2")
        .split(" ")
    )
    .map((p) => p.toLowerCase())
    .filter((p) => p.length > 1);
  return parts;
}

export class TfidfEmbedder {
  private df = new Map<string, number>(); // term -> document frequency
  private docCount = 0;
  /** Terms each committed document contributed, so a re-index can retract them. */
  private docTerms = new Map<string, Set<string>>();

  /**
   * Tokenize text into terms. Whole identifiers are kept AND their
   * sub-tokens are added, so "getUserById" matches both the exact query
   * "getUserById" and the prose query "get user by id".
   */
  tokenize(text: string): string[] {
    const raw = text.split(/[^A-Za-z0-9_$]+/).filter((t) => t.length > 1);
    const out: string[] = [];
    for (const word of raw) {
      const lower = word.toLowerCase();
      out.push(lower);
      const parts = splitIdentifier(word);
      // Only add parts when the word actually decomposed into something new.
      if (parts.length > 1 || (parts.length === 1 && parts[0] !== lower)) {
        for (const p of parts) out.push(p);
      }
    }
    return out;
  }

  /** Sparse term frequencies for a text. Never stale — no weights inside. */
  termFrequency(text: string): TermFrequency {
    const tf: TermFrequency = new Map();
    for (const t of this.tokenize(text)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return tf;
  }

  /**
   * Record (or re-record) a document's contribution to document frequency.
   *
   * Unlike the earlier version this is NOT once-only: a file that changes is
   * re-indexed, and its old terms must be retracted or DF drifts upward
   * forever and deleted APIs keep looking common.
   */
  commitDocument(filePath: string, chunks: string[]): void {
    this.removeDocument(filePath);
    const terms = new Set<string>();
    for (const c of chunks) for (const t of this.tokenize(c)) terms.add(t);
    this.docTerms.set(filePath, terms);
    this.docCount++;
    for (const t of terms) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  /** Retract a document's DF contribution (file deleted or about to be re-committed). */
  removeDocument(filePath: string): void {
    const terms = this.docTerms.get(filePath);
    if (!terms) return;
    this.docTerms.delete(filePath);
    this.docCount = Math.max(0, this.docCount - 1);
    for (const t of terms) {
      const n = (this.df.get(t) ?? 1) - 1;
      if (n <= 0) this.df.delete(t);
      else this.df.set(t, n);
    }
  }

  private idf(term: string): number {
    const N = Math.max(1, this.docCount);
    const df = this.df.get(term) ?? 0.5; // unseen query terms get high IDF, not zero
    return Math.log((N + 1) / (df + 0.5)) + 1;
  }

  /** Sublinear TF weight. */
  private tfWeight(count: number): number {
    return count > 0 ? 1 + Math.log(count) : 0;
  }

  /**
   * TF-IDF cosine between two sparse term-frequency maps, with IDF taken
   * from the CURRENT corpus state — the whole point of storing TF instead
   * of vectors.
   */
  score(a: TermFrequency, b: TermFrequency): number {
    if (a.size === 0 || b.size === 0) return 0;
    // Iterate the smaller map for the dot product.
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    let dot = 0;
    for (const [term, countS] of small) {
      const countL = large.get(term);
      if (countL === undefined) continue;
      const w = this.idf(term);
      dot += this.tfWeight(countS) * w * this.tfWeight(countL) * w;
    }
    if (dot === 0) return 0;
    let na = 0;
    for (const [term, count] of a) {
      const w = this.tfWeight(count) * this.idf(term);
      na += w * w;
    }
    let nb = 0;
    for (const [term, count] of b) {
      const w = this.tfWeight(count) * this.idf(term);
      nb += w * w;
    }
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }
}
