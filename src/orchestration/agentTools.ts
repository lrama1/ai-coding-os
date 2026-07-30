/**
 * Agent tool catalog — the read-only tools an agent can call mid-generation.
 *
 * Before this existed, an agent got one fixed context dump and one shot at an
 * answer. If the dump missed the file that mattered, the agent guessed. These
 * tools let it go look, which is the core difference between a one-shot
 * completion and an agentic coding loop.
 *
 * Writes are deliberately absent: all edits still flow through SEARCH/REPLACE
 * blocks, `reconcileDiff`, and Guardrails approval. Adding a write tool here
 * would let an agent bypass user approval.
 *
 * No `vscode` import — this module is unit tested directly.
 */

import * as path from "path";
import { ToolCall, ToolDefinition } from "../llm/toolTypes";

/** The workspace capabilities the tools are built on (a slice of ToolRouter). */
export interface AgentToolSource {
  readFile(filePath: string): Promise<string>;
  listFiles(dirPath: string): Promise<string[]>;
  searchSemantic(
    query: string,
    topK: number
  ): Promise<Array<{ filePath: string; score: number; snippet?: string; line?: number }>>;
  searchSymbols(
    name: string,
    limit: number
  ): Promise<Array<{ name: string; kind: string; filePath: string; line: number }>>;
  /** Callers, callees, and declarations of a symbol, from the call-graph index. Optional — hosts without an index omit it. */
  findUsages?(
    name: string,
    limit: number
  ): Promise<{
    callers: Array<{ from: string; filePath: string; line: number }>;
    callees: Array<{ to: string; filePath: string; line: number }>;
    declarations: Array<{ kind: string; filePath: string; line: number }>;
  }>;
}

/** Output caps. A tool that floods the context window is worse than no tool. */
const MAX_FILE_CHARS = 60000;
const MAX_LIST_ENTRIES = 400;
const MAX_SEARCH_RESULTS = 25;
const MAX_SNIPPET_CHARS = 400;
const MAX_GREP_RESULTS = 50;
const MAX_GREP_FILES_SCANNED = 2000;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_GREP_LINE_CHARS = 240;

export const AGENT_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description:
      "Read the full contents of a file in the workspace. Use this before editing any file you have not already seen — never guess at existing code.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path, absolute or relative to the project root.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "list_files",
    description:
      "List files under a directory, recursively. Use this to discover project structure before assuming a file exists.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path, absolute or relative to the project root. Defaults to the project root.",
        },
      },
    },
  },
  {
    name: "search_code",
    description:
      "Semantic search across indexed source code. Returns the most relevant files and snippets for a natural-language query. Use this to find where a behaviour is implemented.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in natural language." },
        limit: { type: "number", description: `Max results (default 10, max ${MAX_SEARCH_RESULTS}).` },
      },
      required: ["query"],
    },
  },
  {
    name: "find_symbol",
    description:
      "Find where a function, class, interface, or variable is declared. Use this when you know the name of the thing you need.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact or partial symbol name." },
        limit: { type: "number", description: `Max results (default 15, max ${MAX_SEARCH_RESULTS}).` },
      },
      required: ["name"],
    },
  },
  {
    name: "find_usages",
    description:
      "Find every caller of a function or method (from the indexed call graph), plus its declaration sites and what it calls. Use this BEFORE changing a function's signature, name, or behaviour — the callers listed are the exact places your change can break.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact function or method name (case-sensitive)." },
        limit: { type: "number", description: `Max results per category (default 25, max ${MAX_SEARCH_RESULTS * 2}).` },
      },
      required: ["name"],
    },
  },
  {
    name: "grep",
    description:
      "Exact-text or regex search across workspace files, like grep. Returns matching lines with file path and line number. Use this to find every occurrence of a literal string — and ALWAYS use it to confirm the exact current text of a line before writing a SEARCH block for it.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Text to find. A literal string unless 'regex' is true." },
        regex: { type: "boolean", description: "Treat 'pattern' as a JavaScript regular expression (default false)." },
        path: {
          type: "string",
          description: "Directory or file to search, relative to the project root. Defaults to the whole project.",
        },
        limit: { type: "number", description: `Max matching lines (default 30, max ${MAX_GREP_RESULTS}).` },
      },
      required: ["pattern"],
    },
  },
];

/** Resolve a model-supplied path against the project root. */
function resolvePath(root: string | undefined, raw: string): string {
  const cleaned = raw.trim().replace(/^["'`]|["'`]$/g, "");
  if (!root) return cleaned;
  return path.isAbsolute(cleaned) ? cleaned : path.join(root, cleaned);
}

/** Present a path relative to the root so the model sees consistent paths. */
function displayPath(root: string | undefined, absolute: string): string {
  if (!root) return absolute;
  const rel = path.relative(root, absolute);
  return rel && !rel.startsWith("..") ? rel.replace(/\\/g, "/") : absolute;
}

function clampLimit(raw: unknown, fallback: number, max = MAX_SEARCH_RESULTS): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/** Files not worth grepping: vendored trees and binary formats. */
function isGreppable(filePath: string): boolean {
  const p = filePath.replace(/\\/g, "/").toLowerCase();
  if (/(^|\/)(node_modules|\.git|dist|out|build|coverage|\.next|target|__pycache__|\.venv|venv)(\/|$)/.test(p)) {
    return false;
  }
  return !/\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|otf|mp[34]|wav|zip|gz|tar|7z|rar|pdf|exe|dll|so|dylib|wasm|sqlite|db|lock|min\.js|map)$/.test(
    p
  );
}

/**
 * Turn the model's pattern into a matcher.
 *
 * Invalid regex falls back to a literal search rather than erroring: the
 * commonest "regex" a model sends is a literal string with an unescaped
 * bracket in it, and the literal reading is what it meant.
 */
function buildMatcher(pattern: string, regex: boolean): { test(line: string): boolean; kind: string } {
  if (regex) {
    try {
      const re = new RegExp(pattern, "i");
      return { test: (line) => re.test(line), kind: "regex" };
    } catch {
      // fall through to literal
    }
  }
  const needle = pattern.toLowerCase();
  return { test: (line) => line.toLowerCase().includes(needle), kind: "literal" };
}

/**
 * Build the executor for a tool loop.
 *
 * Errors are returned as text rather than thrown: a failed tool call is
 * information the model can act on ("that file does not exist, list first"),
 * whereas a thrown error aborts the whole run.
 */
export function createToolExecutor(
  source: AgentToolSource,
  root: string | undefined,
  onCall?: (name: string, detail: string) => void
): (call: ToolCall) => Promise<string> {
  return async (call: ToolCall): Promise<string> => {
    const args = call.args ?? {};
    try {
      switch (call.name) {
        case "read_file": {
          const raw = typeof args.path === "string" ? args.path : "";
          if (!raw) return "Error: 'path' is required.";
          const target = resolvePath(root, raw);
          onCall?.(call.name, displayPath(root, target));
          const content = await source.readFile(target);
          if (content.length === 0) return `${displayPath(root, target)} is empty.`;
          if (content.length > MAX_FILE_CHARS) {
            return (
              `${displayPath(root, target)} (first ${MAX_FILE_CHARS} of ${content.length} characters):\n` +
              content.slice(0, MAX_FILE_CHARS) +
              "\n…[truncated — read a narrower target or search instead]"
            );
          }
          return `${displayPath(root, target)}:\n${content}`;
        }

        case "list_files": {
          const raw = typeof args.path === "string" && args.path.trim() ? args.path : ".";
          const target = resolvePath(root, raw);
          onCall?.(call.name, displayPath(root, target));
          const files = await source.listFiles(target);
          if (files.length === 0) return `No files found under ${displayPath(root, target)}.`;
          const shown = files.slice(0, MAX_LIST_ENTRIES).map((f) => displayPath(root, f));
          const more = files.length > shown.length ? `\n…and ${files.length - shown.length} more` : "";
          return `${files.length} file(s) under ${displayPath(root, target)}:\n${shown.join("\n")}${more}`;
        }

        case "search_code": {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          if (!query) return "Error: 'query' is required.";
          onCall?.(call.name, query);
          const limit = clampLimit(args.limit, 10);
          const hits = await source.searchSemantic(query, limit);
          if (hits.length === 0) {
            return `No matches for "${query}". The project may not be indexed yet — try list_files.`;
          }
          const lines = hits.slice(0, limit).map((h) => {
            const where = `${displayPath(root, h.filePath)}${h.line ? `:${h.line}` : ""}`;
            const snippet = h.snippet
              ? `\n    ${h.snippet.slice(0, MAX_SNIPPET_CHARS).replace(/\n/g, "\n    ")}`
              : "";
            return `- ${where} (score ${h.score.toFixed(2)})${snippet}`;
          });
          return `${hits.length} match(es) for "${query}":\n${lines.join("\n")}`;
        }

        case "find_symbol": {
          const name = typeof args.name === "string" ? args.name.trim() : "";
          if (!name) return "Error: 'name' is required.";
          onCall?.(call.name, name);
          const limit = clampLimit(args.limit, 15);
          const hits = await source.searchSymbols(name, limit);
          if (hits.length === 0) return `No symbol matching "${name}" was found.`;
          const lines = hits
            .slice(0, limit)
            .map((s) => `- ${s.kind} ${s.name} — ${displayPath(root, s.filePath)}:${s.line}`);
          return `${hits.length} symbol(s) matching "${name}":\n${lines.join("\n")}`;
        }

        case "find_usages": {
          const name = typeof args.name === "string" ? args.name.trim() : "";
          if (!name) return "Error: 'name' is required.";
          if (!source.findUsages) {
            return "find_usages is not available here — use grep to search for the name instead.";
          }
          onCall?.(call.name, name);
          const limit = clampLimit(args.limit, 25, MAX_SEARCH_RESULTS * 2);
          const usages = await source.findUsages(name, limit);
          if (usages.callers.length === 0 && usages.declarations.length === 0 && usages.callees.length === 0) {
            return (
              `No indexed usages of "${name}". Either it is unused, dynamically referenced, or the index is stale — ` +
              `confirm with grep before concluding it is safe to change.`
            );
          }
          const parts: string[] = [];
          if (usages.declarations.length > 0) {
            parts.push(
              `Declared (${usages.declarations.length}):`,
              ...usages.declarations.map((d) => `- ${d.kind} — ${displayPath(root, d.filePath)}:${d.line}`)
            );
          }
          if (usages.callers.length > 0) {
            parts.push(
              `Called by (${usages.callers.length}):`,
              ...usages.callers.map((c) => `- ${c.from}() — ${displayPath(root, c.filePath)}:${c.line}`)
            );
          } else {
            parts.push("Called by: nothing in the index (dynamic calls and JSX/event bindings are not tracked — grep to be sure).");
          }
          if (usages.callees.length > 0) {
            parts.push(
              `Calls (${usages.callees.length}):`,
              ...usages.callees.map((c) => `- ${c.to}() — ${displayPath(root, c.filePath)}:${c.line}`)
            );
          }
          return `Usages of "${name}":\n${parts.join("\n")}`;
        }

        case "grep": {
          const pattern = typeof args.pattern === "string" ? args.pattern : "";
          if (!pattern) return "Error: 'pattern' is required.";
          const regex = args.regex === true;
          const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : ".";
          const target = resolvePath(root, rawPath);
          const limit = clampLimit(args.limit, 30, MAX_GREP_RESULTS);
          onCall?.(call.name, `${pattern} in ${displayPath(root, target)}`);

          const matcher = buildMatcher(pattern, regex);

          // The target may be a single file; listFiles on a file path either
          // throws or returns nothing, so try reading it directly first.
          let files: string[];
          try {
            const single = await source.readFile(target);
            files = [target];
            void single;
          } catch {
            files = (await source.listFiles(target)).filter(isGreppable);
          }

          const matches: string[] = [];
          let scanned = 0;
          let hitFileCap = false;
          for (const file of files) {
            if (scanned >= MAX_GREP_FILES_SCANNED) {
              hitFileCap = true;
              break;
            }
            scanned++;
            let content: string;
            try {
              content = await source.readFile(file);
            } catch {
              continue;
            }
            if (content.length > MAX_GREP_FILE_BYTES || content.includes("\u0000")) continue;
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (!matcher.test(lines[i])) continue;
              const text =
                lines[i].length > MAX_GREP_LINE_CHARS ? lines[i].slice(0, MAX_GREP_LINE_CHARS) + "…" : lines[i];
              matches.push(`${displayPath(root, file)}:${i + 1}: ${text.trim()}`);
              if (matches.length >= limit) break;
            }
            if (matches.length >= limit) break;
          }

          if (matches.length === 0) {
            return (
              `No ${matcher.kind} matches for "${pattern}" under ${displayPath(root, target)}` +
              (hitFileCap ? ` (search stopped after ${MAX_GREP_FILES_SCANNED} files — narrow the path)` : "") +
              `. Check the spelling, or try search_code for a semantic match.`
            );
          }
          const capped = matches.length >= limit ? `\n…stopped at ${limit} matches — narrow the pattern or path.` : "";
          return `${matches.length} ${matcher.kind} match(es) for "${pattern}":\n${matches.join("\n")}${capped}`;
        }

        default:
          return `Error: unknown tool "${call.name}". Available tools: ${AGENT_TOOLS.map((t) => t.name).join(", ")}.`;
      }
    } catch (e: any) {
      return `Error running ${call.name}: ${e?.message ?? String(e)}`;
    }
  };
}

/** Instructions appended to a system prompt when tools are available. */
export const TOOL_USE_RULES = `## Investigating before you answer

You can call tools to inspect the workspace. Use them:
- Call read_file before editing any file whose current contents you have not been shown. A SEARCH block that does not byte-match the file is rejected.
- Call grep to find every occurrence of a literal string or regex, and to confirm the exact current text of a line before you quote it in a SEARCH block. If your SEARCH text appears more than once in the file, include more surrounding lines until it is unique.
- Call search_code or find_symbol to locate code instead of guessing at file paths.
- Call find_usages before changing a function's signature, name, or behaviour — its callers are the exact places the change can break, and every one of them may need a matching edit.
- Call list_files when you are unsure what exists.

Stop calling tools once you have what you need, then give your complete answer.
Do not narrate your tool use; just call the tool.`;
