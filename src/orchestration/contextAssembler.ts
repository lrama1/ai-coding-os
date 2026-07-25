/**
 * Context assembly — pick which files an agent sees, and how much of each.
 *
 * The previous approach was `files.slice(0, 20)` in directory order with each
 * file cut at 2000 characters. On a real repository that is close to random
 * sampling, and the truncation meant the model rarely saw a whole function.
 *
 * This ranks candidate files by relevance to the prompt (semantic index first,
 * then symbol hits, then a caller-supplied bias) and fills a token budget with
 * whole files, largest-value first. Whole files matter: a truncated file
 * teaches the model the wrong shape of the codebase.
 */

/** Minimal slice of ToolRouter this module needs. Keeps it unit-testable. */
export interface ContextSource {
  listFiles(root: string): Promise<string[]>;
  readFile(filePath: string): Promise<string>;
  searchSemantic(query: string, topK: number): Promise<Array<{ filePath: string; score: number }>>;
  searchSymbols(name: string, limit: number): Promise<Array<{ filePath: string }>>;
}

export interface AssembleOptions {
  prompt: string;
  root: string;
  source: ContextSource;
  /** Approximate token budget for file bodies. */
  budgetTokens: number;
  /** Extra ranking weight per file, e.g. to favour test files. */
  boost?: (filePath: string) => number;
  /** Cap on how many files to list in the tree summary. */
  maxTreeEntries?: number;
}

export interface AssembledContext {
  text: string;
  /** Files whose full contents were included, in the order they appear. */
  includedFiles: string[];
  /** Files that ranked highly but did not fit in the budget. */
  omittedFiles: string[];
  estimatedTokens: number;
}

/** Rough token estimate. Good enough for budgeting; no tokenizer dependency. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "should", "would",
  "could", "make", "made", "when", "then", "than", "have", "has", "was", "were",
  "add", "adds", "added", "fix", "fixes", "fixed", "please", "need", "needs",
  "want", "using", "use", "used", "code", "file", "files", "function", "class",
  "create", "update", "change", "changes", "implement", "write", "test", "tests",
]);

/** Pull likely identifiers out of a natural-language prompt. */
export function extractIdentifiers(prompt: string): string[] {
  const matches = prompt.match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const word = raw.trim();
    if (STOPWORDS.has(word.toLowerCase())) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
  }
  // camelCase / PascalCase / snake_case identifiers are the strongest signal.
  out.sort((a, b) => identifierWeight(b) - identifierWeight(a));
  return out;
}

function identifierWeight(word: string): number {
  let w = 0;
  if (/[a-z][A-Z]/.test(word)) w += 2; // camelCase
  if (/^[A-Z]/.test(word)) w += 1; // PascalCase
  if (word.includes("_")) w += 1; // snake_case
  if (word.length > 8) w += 1;
  return w;
}

/** Skip files that are never useful as prose context. */
function isContextCandidate(filePath: string): boolean {
  const p = filePath.replace(/\\/g, "/").toLowerCase();
  // Anchor at the start of a path segment so a root-relative "node_modules/x"
  // is excluded just like a nested "packages/a/node_modules/x".
  if (/(^|\/)(node_modules|dist|build|out|coverage|\.git|__pycache__|venv)\//.test(p)) return false;
  if (/\.(png|jpe?g|gif|svg|ico|webp|pdf|zip|gz|tar|woff2?|ttf|eot|mp[34]|lock)$/.test(p)) return false;
  if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(p)) return false;
  return true;
}

/**
 * Rank candidate files. Exported for testing.
 * Higher score = more relevant.
 */
export function rankFiles(
  allFiles: string[],
  semanticScores: Map<string, number>,
  symbolHits: Set<string>,
  boost?: (filePath: string) => number
): string[] {
  const candidates = allFiles.filter(isContextCandidate);
  const scored = candidates.map((filePath) => {
    let score = 0;
    const semantic = semanticScores.get(filePath);
    if (semantic !== undefined) score += 10 + semantic * 10;
    if (symbolHits.has(filePath)) score += 5;
    if (boost) score += boost(filePath);
    return { filePath, score };
  });
  // Stable: preserve listing order among equally-scored files.
  return scored
    .map((s, i) => ({ ...s, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((s) => s.filePath);
}

/** Build the file-body context block for an agent. */
export async function assembleContext(opts: AssembleOptions): Promise<AssembledContext> {
  const { prompt, root, source, budgetTokens, boost } = opts;

  let allFiles: string[] = [];
  try {
    allFiles = await source.listFiles(root);
  } catch {
    // Workspace not readable — fall through with an empty list.
  }

  if (allFiles.length === 0) {
    return {
      text: "(No existing files to read — the workspace may be empty, or files were just created and are not yet indexed.)",
      includedFiles: [],
      omittedFiles: [],
      estimatedTokens: 0,
    };
  }

  // 1. Semantic relevance — the index is AST-chunked, so keep the best
  //    chunk score per file.
  const semanticScores = new Map<string, number>();
  try {
    for (const hit of await source.searchSemantic(prompt, 40)) {
      const prev = semanticScores.get(hit.filePath);
      if (prev === undefined || hit.score > prev) semanticScores.set(hit.filePath, hit.score);
    }
  } catch {
    // Index unavailable (e.g. freshly scaffolded project) — ranking still works.
  }

  // 2. Symbols named in the prompt.
  const symbolHits = new Set<string>();
  try {
    for (const ident of extractIdentifiers(prompt).slice(0, 6)) {
      for (const sym of await source.searchSymbols(ident, 5)) symbolHits.add(sym.filePath);
    }
  } catch {
    // Symbol table unavailable — ranking still works.
  }

  const ranked = rankFiles(allFiles, semanticScores, symbolHits, boost);

  // 3. Fill the budget with whole files. Reserve room for the tree summary.
  const perFileCap = Math.max(1000, Math.floor(budgetTokens * 0.35));
  const includedFiles: string[] = [];
  const omittedFiles: string[] = [];
  const parts: string[] = [];
  let used = 0;

  for (const filePath of ranked) {
    if (used >= budgetTokens) {
      omittedFiles.push(filePath);
      continue;
    }
    let content: string;
    try {
      content = await source.readFile(filePath);
    } catch {
      continue;
    }
    if (content.length === 0) continue;

    const cost = estimateTokens(content);
    if (cost > perFileCap || used + cost > budgetTokens) {
      omittedFiles.push(filePath);
      continue;
    }
    parts.push(`### ${filePath}\n\`\`\`\n${content}\n\`\`\``);
    includedFiles.push(filePath);
    used += cost;
  }

  // 4. Always show what else exists, so the agent knows the shape of the repo
  //    even for files whose bodies did not fit.
  const maxTree = opts.maxTreeEntries ?? 200;
  const treeFiles = allFiles.filter(isContextCandidate);
  const treeShown = treeFiles.slice(0, maxTree);
  const tree = [
    `## Project files (${treeFiles.length} total${treeFiles.length > treeShown.length ? `, showing ${treeShown.length}` : ""})`,
    ...treeShown.map((f) => `- ${f}`),
  ].join("\n");

  const body = parts.length > 0
    ? `## File contents (${includedFiles.length} most relevant file(s), full text)\n\n${parts.join("\n\n")}`
    : "## File contents\n\n(No file bodies fit the context budget. Read specific files before proposing changes.)";

  const text = `${tree}\n\n${body}`;
  return { text, includedFiles, omittedFiles, estimatedTokens: used };
}
