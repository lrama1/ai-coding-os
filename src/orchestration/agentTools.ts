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
}

/** Output caps. A tool that floods the context window is worse than no tool. */
const MAX_FILE_CHARS = 60000;
const MAX_LIST_ENTRIES = 400;
const MAX_SEARCH_RESULTS = 25;
const MAX_SNIPPET_CHARS = 400;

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

function clampLimit(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), MAX_SEARCH_RESULTS);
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
- Call search_code or find_symbol to locate code instead of guessing at file paths.
- Call list_files when you are unsure what exists.

Stop calling tools once you have what you need, then give your complete answer.
Do not narrate your tool use; just call the tool.`;
