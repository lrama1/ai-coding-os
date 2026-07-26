/**
 * Plan critique — check the manifest against the request before paying for
 * sixty file generations, and extract acceptance criteria to check the
 * finished project against.
 *
 * The manifest is produced by a single LLM call and was never validated
 * beyond "is it JSON": a plan missing the delete route, or with dependsOn
 * chronically under-declared, sailed straight into generation, and the
 * definition of done downstream was only "it compiles and tests pass" — a
 * project that builds cleanly but implements half the spec passed every
 * gate. This module adds the two missing checks:
 *
 *   1. Mechanical cross-checks (free): export-name collisions and
 *      dependencies implied by export signatures but not declared. These are
 *      correctness-of-the-plan problems no model call is needed to find.
 *   2. One critique call (cheap relative to a wasted run): does every
 *      feature the request implies have a file? It also extracts concrete
 *      acceptance criteria, which the verifier later checks the *finished*
 *      project against — closing the loop between spec and output.
 *
 * No `vscode` import — unit tested directly.
 */

import { PlannedFile } from "./scaffoldPlan";

// ─── Mechanical checks ───

export interface PlanWarning {
  kind: "duplicate-export" | "undeclared-dependency";
  message: string;
  /** The file the warning is about. */
  path: string;
  /** For undeclared-dependency: the manifest path that should be depended on. */
  dependency?: string;
}

/** Pull exported identifier names out of a manifest "exports" signature. */
export function exportedName(signature: string): string | undefined {
  const m = signature.match(
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:interface|type|class|enum|function|const|let|var|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/
  );
  if (m) return m[1];
  // A bare name ("Question") or "Question — the entity type"
  const bare = signature.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:$|[—:-])/);
  return bare?.[1];
}

/** Words that look like type references inside a signature. */
function referencedTypes(signature: string): string[] {
  // PascalCase identifiers are type references by TS convention; everything
  // else (camelCase params, keywords) is noise for this purpose.
  const out = new Set<string>();
  for (const m of signature.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})\b/g)) {
    out.add(m[1]);
  }
  return [...out];
}

/** Built-in / library types that must never imply a local dependency. */
const AMBIENT_TYPES = new Set([
  "Array", "Promise", "Record", "Partial", "Required", "Readonly", "Pick", "Omit",
  "Map", "Set", "Date", "Error", "RegExp", "Buffer", "Function", "Object", "String",
  "Number", "Boolean", "Symbol", "BigInt", "JSON", "Math", "Request", "Response",
  "Express", "Router", "Database", "React", "ReactNode", "JSX", "Component", "Element",
  "HTMLElement", "Event", "URL", "URLSearchParams", "FormData", "Headers", "WebSocket",
  "Awaited", "ReturnType", "Parameters", "Exclude", "Extract", "NonNullable", "Uint8Array",
]);

/**
 * Cross-check the manifest against itself. Two findings matter:
 *
 * - Two files exporting the same name: importers written from the manifest
 *   cannot know which one to import from, so each guesses differently.
 * - A file whose export signatures reference a type that another file
 *   exports, without declaring that file in dependsOn: it will be written
 *   without seeing the type it builds on. This is the single commonest
 *   cause of cross-file compile errors ("dependsOn is planner-guessed and
 *   chronically under-declared").
 */
export function mechanicalPlanChecks(files: PlannedFile[]): PlanWarning[] {
  const warnings: PlanWarning[] = [];

  // Who exports what.
  const byExport = new Map<string, string[]>();
  for (const f of files) {
    for (const sig of f.exports) {
      const name = exportedName(sig);
      if (!name) continue;
      const owners = byExport.get(name) ?? [];
      if (!owners.includes(f.path)) owners.push(f.path);
      byExport.set(name, owners);
    }
  }

  for (const [name, owners] of byExport) {
    if (owners.length > 1) {
      warnings.push({
        kind: "duplicate-export",
        path: owners[1],
        message: `"${name}" is exported by ${owners.join(" AND ")} — importers written from this manifest cannot know which to use`,
      });
    }
  }

  // Signature references vs declared dependencies.
  for (const f of files) {
    const declared = new Set(f.dependsOn);
    const referenced = new Set<string>();
    for (const sig of f.exports) {
      for (const t of referencedTypes(sig)) referenced.add(t);
    }
    // Types this file exports itself are not dependencies.
    for (const sig of f.exports) {
      const own = exportedName(sig);
      if (own) referenced.delete(own);
    }
    for (const t of referenced) {
      if (AMBIENT_TYPES.has(t)) continue;
      const owners = byExport.get(t);
      if (!owners || owners.length !== 1) continue; // unknown or ambiguous — nothing safe to add
      const owner = owners[0];
      if (owner === f.path || declared.has(owner)) continue;
      warnings.push({
        kind: "undeclared-dependency",
        path: f.path,
        dependency: owner,
        message: `${f.path} references "${t}" (exported by ${owner}) but does not declare it in dependsOn`,
      });
    }
  }

  return warnings;
}

/**
 * Repair what the mechanical checks can repair without a model: add the
 * undeclared dependencies. (Duplicate exports need judgement; they are
 * reported to the critique call instead.) Returns how many were added.
 */
export function applyMechanicalFixes(files: PlannedFile[], warnings: PlanWarning[]): number {
  let added = 0;
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const w of warnings) {
    if (w.kind !== "undeclared-dependency" || !w.dependency) continue;
    const f = byPath.get(w.path);
    if (!f || f.dependsOn.includes(w.dependency) || w.dependency === w.path) continue;
    f.dependsOn.push(w.dependency);
    added++;
  }
  return added;
}

// ─── LLM critique ───

export const PLAN_CRITIQUE_SYSTEM = `You are reviewing a project plan before any code is written.

You are given the user's request and the file manifest another engineer planned
for it. Your job is NOT to restyle the plan — it is to catch what would make
the finished project fail to satisfy the request:

- A feature the request states or clearly implies with no file to implement it
  (a route, a page, a command, a persistence layer, a config the stack needs).
- A file whose stated purpose requires importing another planned file that is
  missing from its "dependsOn".

You also extract ACCEPTANCE CRITERIA: concrete, checkable statements of what
the finished project must do to satisfy the request. Write criteria a reviewer
could verify by reading the code and running the app — "the API exposes
DELETE /todos/:id and the UI calls it", not "the code is clean".

Reply with ONE JSON object and nothing else:

{
  "criteria": ["...", "..."],
  "missingFiles": [
    { "path": "server/src/routes/todos.ts", "purpose": "...", "exports": ["..."], "dependsOn": ["..."] }
  ],
  "addDependsOn": { "client/src/App.tsx": ["client/src/api.ts"] },
  "notes": "one short paragraph, or empty"
}

Rules:
- 3 to 10 criteria. Each one independently checkable. Cover the request's core
  features, not boilerplate ("package.json exists" is not a criterion).
- "missingFiles" only for genuine gaps a reader of the request would notice.
  An empty array is a good answer for a complete plan. Never redesign.
- "addDependsOn" maps existing manifest paths to existing manifest paths only.
- Do not remove or rename anything; you may only add.`;

export function buildPlanCritiquePrompt(
  request: string,
  manifestText: string,
  mechanicalWarnings: PlanWarning[]
): string {
  const warningSection =
    mechanicalWarnings.length > 0
      ? `\n\nMechanical checks already found these issues (resolve the duplicates in your answer):\n` +
        mechanicalWarnings.map((w) => `- ${w.message}`).join("\n")
      : "";
  return `## The user's request\n\n${request}\n\n## The planned manifest\n\n${manifestText}${warningSection}\n\nReview the plan and reply with the JSON object only.`;
}

export interface PlanCritique {
  criteria: string[];
  missingFiles: PlannedFile[];
  addDependsOn: Record<string, string[]>;
  notes?: string;
}

const MAX_CRITERIA = 10;
const MAX_ADDED_FILES = 10;

/** Parse the critique answer. A malformed answer degrades to "no changes". */
export function parsePlanCritique(text: string): PlanCritique {
  const empty: PlanCritique = { criteria: [], missingFiles: [], addDependsOn: {} };
  const raw = text.trim();
  const jsonText = raw.startsWith("{")
    ? raw
    : (raw.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ??
       (raw.includes("{") ? raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1) : ""));
  if (!jsonText) return empty;

  let parsed: any;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;

  const criteria = Array.isArray(parsed.criteria)
    ? parsed.criteria
        .filter((c: unknown): c is string => typeof c === "string" && c.trim() !== "")
        .map((c: string) => c.trim())
        .slice(0, MAX_CRITERIA)
    : [];

  const missingFiles: PlannedFile[] = [];
  if (Array.isArray(parsed.missingFiles)) {
    for (const entry of parsed.missingFiles.slice(0, MAX_ADDED_FILES)) {
      if (!entry || typeof entry.path !== "string") continue;
      const path = entry.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      // Same safety rule as the manifest parser: absolute paths and traversal
      // are rejected, never repaired.
      if (path === "" || path.startsWith("/") || /^[a-zA-Z]:\//.test(path)) continue;
      if (path.split("/").some((seg: string) => seg === "..")) continue;
      missingFiles.push({
        path,
        purpose: typeof entry.purpose === "string" ? entry.purpose.trim() : "",
        exports: Array.isArray(entry.exports)
          ? entry.exports.filter((e: unknown): e is string => typeof e === "string")
          : [],
        dependsOn: Array.isArray(entry.dependsOn)
          ? entry.dependsOn.filter((d: unknown): d is string => typeof d === "string")
          : [],
      });
    }
  }

  const addDependsOn: Record<string, string[]> = {};
  if (parsed.addDependsOn && typeof parsed.addDependsOn === "object" && !Array.isArray(parsed.addDependsOn)) {
    for (const [path, deps] of Object.entries(parsed.addDependsOn)) {
      if (!Array.isArray(deps)) continue;
      const clean = deps.filter((d): d is string => typeof d === "string" && d.trim() !== "");
      if (clean.length > 0) addDependsOn[path] = clean;
    }
  }

  const notes = typeof parsed.notes === "string" && parsed.notes.trim() !== "" ? parsed.notes.trim() : undefined;
  return { criteria, missingFiles, addDependsOn, notes };
}

/**
 * Merge the critique into the plan, additively and defensively.
 *
 * The critique may only ADD — new files (up to the remaining maxFiles
 * headroom) and new dependsOn edges between files that exist. Anything else
 * in the answer is ignored: a critique that could rewrite the plan would be
 * a second planner, and two planners disagree.
 */
export function applyPlanCritique(
  files: PlannedFile[],
  critique: PlanCritique,
  opts: { maxFiles: number }
): { addedFiles: number; addedDeps: number } {
  const byPath = new Map(files.map((f) => [f.path, f]));
  let addedFiles = 0;
  let addedDeps = 0;

  for (const nf of critique.missingFiles) {
    if (files.length >= opts.maxFiles) break;
    if (byPath.has(nf.path)) continue;
    files.push(nf);
    byPath.set(nf.path, nf);
    addedFiles++;
  }

  // Dependency edges only between files that exist after additions, never
  // self-edges. Unknown paths in either position are dropped.
  for (const [path, deps] of Object.entries(critique.addDependsOn)) {
    const f = byPath.get(path);
    if (!f) continue;
    for (const dep of deps) {
      if (dep === path || !byPath.has(dep) || f.dependsOn.includes(dep)) continue;
      f.dependsOn.push(dep);
      addedDeps++;
    }
  }

  // New files may declare deps on paths nobody planned; prune like the
  // manifest parser does so layer ordering cannot stall.
  for (const f of files) {
    f.dependsOn = f.dependsOn.filter((d) => byPath.has(d) && d !== f.path);
  }

  return { addedFiles, addedDeps };
}

// ─── Spec check (used by the verifier, after the project exists) ───

export const SPEC_CHECK_SYSTEM = `You are checking a freshly generated project against its acceptance criteria.

You have read-only tools; use them to look at the real files before judging.
For each criterion decide MET, UNMET, or PARTIAL, with one line of evidence
naming the file(s) that satisfy it or the gap that breaks it. Judge what the
code actually does — a route that exists but is never wired into the app does
not meet a criterion about serving requests.

Reply exactly in this format, one line per criterion, then a verdict:

1. MET — <one line of evidence>
2. UNMET — <what is missing and where it should live>
3. PARTIAL — <what exists and what is missing>

VERDICT: <N> of <M> criteria met.`;

export function buildSpecCheckPrompt(request: string, criteria: string[]): string {
  return [
    `The project in this workspace was just generated from the request below.`,
    `Check it against each acceptance criterion.`,
    "",
    `## Original request`,
    "",
    request,
    "",
    `## Acceptance criteria`,
    "",
    ...criteria.map((c, i) => `${i + 1}. ${c}`),
  ].join("\n");
}

/** Count MET/UNMET/PARTIAL lines out of a spec-check answer. */
export function parseSpecCheckSummary(text: string): { met: number; unmet: number; partial: number } {
  let met = 0;
  let unmet = 0;
  let partial = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\d+\.\s*MET\b/i.test(line)) met++;
    else if (/^\s*\d+\.\s*UNMET\b/i.test(line)) unmet++;
    else if (/^\s*\d+\.\s*PARTIAL\b/i.test(line)) partial++;
  }
  return { met, unmet, partial };
}
