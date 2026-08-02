/**
 * Scaffold planning — turn a project request into a file manifest, then
 * generate one file per LLM call.
 *
 * A whole project in a single completion is the worst shape available for
 * this work. Quality falls off across a long answer, it is the most likely
 * request to hit the output cap, and one malformed marker loses everything
 * after it. Splitting it means each call is short, each file is checked
 * independently, and a failure costs one file instead of the project.
 *
 * No `vscode` import — kept unit-testable.
 */

import { estimateTokens } from "./contextAssembler";
import { findEditBlockMarkerLine } from "./editBlocks";

export interface PlannedFile {
  /** Forward-slash path relative to the project root. */
  path: string;
  /** What this file is for — carried into the generation prompt. */
  purpose: string;
  /**
   * What other files may import from it, with signatures where the planner
   * gave them. A bare name is not enough: a file that imports
   * `CreateQuestionInput` and only knows its name will invent its fields,
   * and the two files will not agree.
   */
  exports: string[];
  /** Manifest paths this file imports from. */
  dependsOn: string[];
}

export interface ScaffoldPlan {
  files: PlannedFile[];
  /** Anything the planner said that was not a file. */
  notes?: string;
  /**
   * How many planned files were dropped by the `maxFiles` cap. Dropping the
   * tail of a manifest silently is how a project ends up with a placeholder
   * entry point: the planner ordered config first and components last, so the
   * cap removes exactly the application code.
   */
  droppedFiles?: number;
}

export interface GeneratedFile {
  path: string;
  content: string;
}

/**
 * Absolute paths and traversal are rejected, never repaired.
 *
 * Stripping the leading slash off "/etc/passwd" would turn it into a
 * perfectly valid project-relative path and quietly create a file nobody
 * asked for. A dropped entry shows up in the audit log; a silently
 * reinterpreted one does not.
 */
function normalizePlanPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let p = raw.trim().replace(/\\/g, "/");
  if (p === "") return undefined;
  p = p.replace(/^\.\//, "");
  if (p.startsWith("/")) return undefined;
  if (/^[a-zA-Z]:\//.test(p)) return undefined;
  if (p === "" || p.endsWith("/")) return undefined;
  if (p.split("/").some((seg) => seg === "..")) return undefined;
  return p;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

/** Pull the first JSON array or object out of a response. */
function extractJson(text: string): string | undefined {
  const trimmed = text.trim();
  // A well-formed answer parses as-is. Scanning for brackets first would
  // find the array nested inside {"files": [...]} and lose the wrapper.
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return trimmed;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    const candidate = fenced[1].trim();
    if (candidate.startsWith("[") || candidate.startsWith("{")) return candidate;
  }
  // Fall back to scanning. Take whichever bracket opens first so prose
  // around a bare array does not get mistaken for an object wrapper.
  const candidates: { start: number; text: string }[] = [];
  for (const [open, close] of [
    ["[", "]"],
    ["{", "}"],
  ] as const) {
    const start = text.indexOf(open);
    const end = text.lastIndexOf(close);
    if (start >= 0 && end > start) candidates.push({ start, text: text.slice(start, end + 1) });
  }
  candidates.sort((a, b) => a.start - b.start);
  return candidates[0]?.text;
}

/**
 * Parse a manifest out of the planner's answer.
 *
 * JSON is the right format here and the wrong format for code: the manifest
 * is small, structured, and contains no source, so none of the escaping
 * problems that make JSON a poor carrier for files apply.
 */
export function parseScaffoldPlan(text: string, opts: { maxFiles?: number } = {}): ScaffoldPlan {
  const maxFiles = Math.max(1, opts.maxFiles ?? 40);
  const json = extractJson(text);
  if (!json) return { files: [] };

  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { files: [] };
  }

  const rawFiles: any[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.files)
      ? parsed.files
      : [];

  const files: PlannedFile[] = [];
  const seen = new Set<string>();
  let droppedFiles = 0;

  for (const entry of rawFiles) {
    if (!entry || typeof entry !== "object") continue;
    const path = normalizePlanPath(entry.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    if (files.length >= maxFiles) {
      droppedFiles++;
      continue;
    }
    files.push({
      path,
      purpose: typeof entry.purpose === "string" ? entry.purpose.trim() : "",
      exports: asStringArray(entry.exports),
      dependsOn: asStringArray(entry.dependsOn)
        .map((d) => normalizePlanPath(d))
        .filter((d): d is string => !!d),
    });
  }

  // A dependency on a file nobody planned cannot be satisfied; drop it so
  // ordering does not stall on a path that will never be generated.
  const known = new Set(files.map((f) => f.path));
  for (const f of files) f.dependsOn = f.dependsOn.filter((d) => known.has(d) && d !== f.path);

  const notes = typeof parsed?.notes === "string" ? parsed.notes.trim() : undefined;
  const plan: ScaffoldPlan = { files };
  if (notes) plan.notes = notes;
  if (droppedFiles > 0) plan.droppedFiles = droppedFiles;
  return plan;
}

/**
 * Group files into dependency layers.
 *
 * Everything in a layer depends only on earlier layers, so a layer can be
 * generated in parallel and every file sees the real content of what it
 * imports. Cycles are not an error — two files importing each other is
 * legitimate in TypeScript — so a stalled pass emits its remaining files as
 * one layer and lets them be written without each other.
 */
export function orderPlanIntoLayers(files: PlannedFile[]): PlannedFile[][] {
  const remaining = new Map(files.map((f) => [f.path, f]));
  const done = new Set<string>();
  const layers: PlannedFile[][] = [];

  while (remaining.size > 0) {
    const layer = [...remaining.values()].filter((f) => f.dependsOn.every((d) => done.has(d)));

    if (layer.length === 0) {
      // Cyclic or mutually dependent — emit the rest together.
      layers.push([...remaining.values()]);
      break;
    }

    for (const f of layer) {
      remaining.delete(f.path);
    }
    for (const f of layer) done.add(f.path);
    // Within a layer, write the shape-defining files first. Files in a layer
    // are generated concurrently and see whatever has finished, so putting
    // the type files at the front means the rest are written against real
    // declarations instead of guesses.
    layer.sort((a, b) => Number(isContractFile(b.path)) - Number(isContractFile(a.path)));
    layers.push(layer);
  }

  return layers;
}

/** Manifest as the model sees it — path, purpose, and the contract it offers. */
export function formatManifest(files: PlannedFile[]): string {
  return files
    .map((f) => {
      const purpose = f.purpose ? ` — ${f.purpose}` : "";
      const head = `- ${f.path}${purpose}`;
      if (f.exports.length === 0) return head;
      return [head, ...f.exports.map((e) => `    · ${e}`)].join("\n");
    })
    .join("\n");
}

/**
 * Files that define the shapes everything else is written against.
 *
 * These are the ones that cause cross-file type errors when they are not
 * visible: a route handler that cannot see the type file will guess at its
 * field names. They are given the context budget before anything else, and
 * before the file's own declared dependencies, because the planner routinely
 * forgets to declare a dependency on the type file it invented.
 */
export function isContractFile(filePath: string): boolean {
  const p = comparablePath(filePath).toLowerCase();
  if (p.endsWith(".d.ts")) return true;
  const name = p.split("/").pop() ?? "";
  const stem = name.replace(/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/, "");
  if (/^(types?|models?|schemas?|interfaces?|entities|dto|dtos|contracts?|constants?|enums?)$/.test(stem)) {
    return true;
  }
  // A file living under a types/ or models/ directory counts too.
  return /(^|\/)(types?|models?|schemas?|interfaces?|entities|dto|contracts?)\//.test(p);
}

export interface FilePromptOptions {
  /** The user's original request. */
  request: string;
  /** Every planned file, so imports can be written against real paths. */
  plan: PlannedFile[];
  /** The file to write on this call. */
  target: PlannedFile;
  /** Files already generated in this run. */
  generated: GeneratedFile[];
  /** Token budget for replayed file contents. */
  budgetTokens?: number;
  /** Extra instructions (target folder, peer messages). */
  preamble?: string;
}

/**
 * Build the prompt for a single file.
 *
 * The generated files are not on disk yet — they are staged for approval —
 * so the model cannot read them with a tool. Anything it needs to import
 * correctly has to be in this prompt, which is why declared dependencies are
 * included in full and given the budget before anything else.
 */
export function buildFilePrompt(opts: FilePromptOptions): string {
  const budget = Math.max(0, opts.budgetTokens ?? 12000);
  const byPath = new Map(opts.generated.map((g) => [g.path, g]));

  // Priority order for the context budget:
  //   1. Shared type/contract files — the commonest source of cross-file
  //      type errors, and the ones the planner most often forgets to declare.
  //   2. This file's declared dependencies.
  //   3. Everything else already written.
  const ordered: GeneratedFile[] = [];
  const taken = new Set<string>();
  const take = (g: GeneratedFile | undefined) => {
    if (!g || taken.has(g.path)) return;
    taken.add(g.path);
    ordered.push(g);
  };

  for (const g of opts.generated) {
    if (isContractFile(g.path) && g.path !== opts.target.path) take(g);
  }
  for (const dep of opts.target.dependsOn) take(byPath.get(dep));
  for (const g of opts.generated) {
    if (g.path !== opts.target.path) take(g);
  }

  const included: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const g of ordered) {
    const block = `#### ${g.path}\n\n\`\`\`\n${g.content}\n\`\`\``;
    const cost = estimateTokens(block);
    if (used + cost > budget) {
      omitted.push(g.path);
      continue;
    }
    included.push(block);
    used += cost;
  }

  const sections: string[] = [];
  // Named up front as well as at the end. The instruction that matters most
  // should not sit only after a long manifest and several replayed files.
  sections.push(`# You are writing exactly one file: ${opts.target.path}`);
  if (opts.preamble) sections.push(opts.preamble.trim());

  sections.push(`## Project request\n\n${opts.request}`);
  sections.push(
    `## File manifest\n\nThese are all the files being created for this project. Import only from these paths.\n\n${formatManifest(opts.plan)}`
  );

  if (included.length > 0 || omitted.length > 0) {
    const note =
      omitted.length > 0
        ? `${included.length > 0 ? "\n\n" : ""}(${omitted.length} other file(s) already written but omitted here for length: ` +
          `${omitted.join(", ")}. Import them from the manifest paths above.)`
        : "";
    sections.push(`## Files already written\n\n${included.join("\n\n")}${note}`);
  }

  const expectations: string[] = [];
  if (opts.target.purpose) expectations.push(`Purpose: ${opts.target.purpose}`);
  if (opts.target.exports.length > 0) {
    expectations.push(
      `It must export exactly this, and other files are being written against it:\n` +
        opts.target.exports.map((e) => `  · ${e}`).join("\n")
    );
  }
  if (opts.target.dependsOn.length > 0) {
    expectations.push(`It imports from: ${opts.target.dependsOn.join(", ")}.`);
  }

  sections.push(
    [
      `## Write this file: ${opts.target.path}`,
      "",
      ...expectations,
      "",
      "Write the complete, finished file. Output exactly one SEARCH/REPLACE block with an",
      `empty SEARCH section and \`FILE: ${opts.target.path}\`. Do not write any other file.`,
    ].join("\n")
  );

  return sections.join("\n\n---\n\n");
}

export interface RepairPromptOptions {
  /** The user's original request. */
  request: string;
  /** Every planned file. */
  plan: PlannedFile[];
  /** The file being repaired. */
  target: PlannedFile;
  /** The content that was generated for it. */
  currentContent: string;
  /** Compiler diagnostics for this file, already formatted one per line. */
  diagnostics: string[];
  /** Files already generated, for import context. */
  generated: GeneratedFile[];
  /** Token budget for replayed file contents. */
  budgetTokens?: number;
}

/**
 * Build the prompt to repair one file the shadow typecheck flagged.
 *
 * This runs while the scaffold agent still holds the manifest, so the repair
 * costs one short completion instead of a healBuild round (install + build +
 * a fresh LLM call that has to reconstruct intent from stack traces). Only
 * the files the diagnostics implicate are replayed — the target itself, then
 * its dependencies — because a repair prompt drowning in unrelated files is
 * how fixes drift into rewrites.
 */
export function buildRepairPrompt(opts: RepairPromptOptions): string {
  const budget = Math.max(0, opts.budgetTokens ?? 12000);
  const byPath = new Map(opts.generated.map((g) => [g.path, g]));

  // Dependencies referenced by the diagnostics matter most; then declared
  // deps; then contract files.
  const ordered: GeneratedFile[] = [];
  const taken = new Set<string>([opts.target.path]);
  const take = (g: GeneratedFile | undefined) => {
    if (!g || taken.has(g.path)) return;
    taken.add(g.path);
    ordered.push(g);
  };
  const diagText = opts.diagnostics.join("\n");
  for (const g of opts.generated) {
    const stem = g.path.split("/").pop() ?? "";
    if (stem && diagText.includes(stem)) take(g);
  }
  for (const dep of opts.target.dependsOn) take(byPath.get(dep));
  for (const g of opts.generated) {
    if (isContractFile(g.path)) take(g);
  }

  const included: string[] = [];
  let used = 0;
  for (const g of ordered) {
    const block = `#### ${g.path}\n\n\`\`\`\n${g.content}\n\`\`\``;
    const cost = estimateTokens(block);
    if (used + cost > budget) continue;
    included.push(block);
    used += cost;
  }

  const sections: string[] = [
    `# Fix compile errors in exactly one file: ${opts.target.path}`,
    `## Project request\n\n${opts.request}`,
    `## Compile errors in ${opts.target.path}\n\n${opts.diagnostics.map((d) => `- ${d}`).join("\n")}`,
    `## Current content of ${opts.target.path}\n\n\`\`\`\n${opts.currentContent}\n\`\`\``,
  ];
  if (included.length > 0) {
    sections.push(`## Related files (already written — match their real exports)\n\n${included.join("\n\n")}`);
  }
  sections.push(
    `## File manifest\n\nImport only from these paths.\n\n${formatManifest(opts.plan)}`
  );
  sections.push(
    [
      `## Rewrite ${opts.target.path} with the errors fixed`,
      "",
      "Fix ONLY what the errors require — do not restructure working code.",
      "If an error says an import has no matching export, fix the IMPORTING side",
      "to match the file that was already written; that file is the contract.",
      "Output exactly one SEARCH/REPLACE block with an empty SEARCH section and",
      `\`FILE: ${opts.target.path}\`. Write the complete corrected file.`,
    ].join("\n")
  );

  return sections.join("\n\n---\n\n");
}

/** Compare paths without caring about separator style or a leading "./". */
export function comparablePath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "");
}

/**
 * Find the block that actually holds the requested file.
 *
 * Never guess. An earlier version fell back to "just take the first block",
 * which wrote whatever the model happened to emit first under the requested
 * path — that is how TypeScript source ended up inside package.json, and npm
 * failed with an EJSONPARSE that pointed nowhere near the real cause.
 * Returning nothing costs one file; relabelling corrupts one.
 */
export function pickGeneratedFile<T extends { path: string; content: string }>(
  candidates: T[],
  targetPath: string
): T | undefined {
  if (candidates.length === 0) return undefined;
  const target = comparablePath(targetPath);

  const exact = candidates.filter((c) => comparablePath(c.path) === target);
  if (exact.length === 1) return exact[0];

  // Windows paths and manifest paths differ in case more often than in meaning.
  const lower = target.toLowerCase();
  const caseInsensitive = candidates.filter((c) => comparablePath(c.path).toLowerCase() === lower);
  if (caseInsensitive.length === 1) return caseInsensitive[0];

  // The model may write a path relative to the package rather than the project
  // root ("package.json" for "server/package.json"), or prefix the project
  // folder. Accept that only when exactly one candidate can be meant.
  const suffix = candidates.filter((c) => {
    const p = comparablePath(c.path).toLowerCase();
    return p !== "" && (p.endsWith(`/${lower}`) || lower.endsWith(`/${p}`));
  });
  if (suffix.length === 1) return suffix[0];

  return undefined;
}

/** Remove // and /* *​/ comments without touching string contents. */
function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Detect content copied from a prompt's format illustration.
 *
 * Two shapes: the angle-bracket placeholders the prompts now use, and the
 * concrete express snippet older prompts used as an example (which real
 * generations were observed to echo verbatim). Deliberately strict — only
 * flags content that is ENTIRELY the illustration, since a real file may
 * legitimately contain an `app.listen(3000)` line of its own.
 */
function findPlaceholderEcho(content: string): string | undefined {
  const trimmed = content.trim();
  if (/^<[^>\n]{4,80}>$/.test(trimmed)) {
    return `the answer was the format placeholder "${trimmed}", not the file's contents`;
  }
  const compact = trimmed.replace(/\s+/g, " ");
  if (compact === 'import express from "express"; const app = express(); app.listen(3000);') {
    return "the answer was the example block from the prompt, not the requested file";
  }
  return undefined;
}

/**
 * Catch a file that is obviously not what its path promises.
 *
 * Returns a description of the problem, or undefined when the file looks
 * sound. This is deliberately narrow: it only rejects what is certainly
 * broken, because a false rejection costs a real file.
 */
export function validateGeneratedContent(path: string, content: string): string | undefined {
  if (content.trim() === "") return "the file was empty";

  // A model that loses the instruction (long prompt, buried request) falls
  // back to copying the format illustration out of the system prompt. That
  // reads as a valid block, so without this check it would be written to disk
  // as the project's real code.
  const placeholder = findPlaceholderEcho(content);
  if (placeholder) return placeholder;

  // A bare edit-block marker in the body is a format artifact, not content —
  // the model echoed the divider inside its REPLACE section. Without this the
  // line is written into the project (observed: "=======" ending a generated
  // pyproject.toml), and TOML/YAML/Python files have no other gate that
  // rejects it.
  const marker = findEditBlockMarkerLine(content);
  if (marker) {
    return `the content contains the edit-block marker "${marker}" as a bare line — that is a format artifact, not file content`;
  }

  const name = comparablePath(path).split("/").pop() ?? "";
  if (!name.toLowerCase().endsWith(".json")) return undefined;

  const withoutComments = stripJsonComments(content).trim();
  const firstChar = withoutComments[0];
  if (firstChar !== "{" && firstChar !== "[") {
    const preview = content.trim().slice(0, 60).replace(/\s+/g, " ");
    return `${name} must contain JSON but starts with "${preview}"`;
  }

  try {
    JSON.parse(content);
    return undefined;
  } catch (e: any) {
    // npm rejects comments and trailing commas in package.json outright, so
    // that file is held to strict JSON. tsconfig.json and friends are read by
    // tools that accept JSONC, so retry those the lenient way.
    if (name.toLowerCase() === "package.json") {
      return `package.json is not valid JSON (${e?.message ?? e}). It must be strict JSON — no comments, no trailing commas`;
    }
    try {
      JSON.parse(withoutComments.replace(/,(\s*[}\]])/g, "$1"));
      return undefined;
    } catch {
      return `${name} is not valid JSON (${e?.message ?? e})`;
    }
  }
}
