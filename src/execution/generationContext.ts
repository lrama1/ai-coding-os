/**
 * Generation context — what the generator knew, made available to repair.
 *
 * `heal` and `healBuild` are fresh LLM calls that used to reconstruct the
 * world from diagnostics and re-read files: the user's request, the file
 * manifest, and the planner's intent were all gone by the time a repair
 * prompt was built. So the repair model would see "Property 'email' does not
 * exist on type 'User'" and have no way to know whether User was *supposed*
 * to have an email field — it guessed, and its guess regularly disagreed
 * with the manifest the rest of the project was written against.
 *
 * This registry carries the generator's context forward, keyed by project
 * directory (the one identity both sides share: the scaffold writes there,
 * the verifier heals there). It is deliberately small — the request and the
 * manifest, not the full transcript — because repair prompts already carry
 * diagnostics and file bodies, and drowning them in history is how fixes
 * drift into rewrites.
 *
 * No `vscode` import — unit tested directly.
 */

export interface GenerationRecord {
  /** The user's original request, as the generating agent saw it. */
  request: string;
  /**
   * The file manifest as prompt text (paths, purposes, export contracts) —
   * the same rendering the per-file generation prompts used, so repair and
   * generation argue from the same document.
   */
  manifestText?: string;
  /** Design notes the planner emitted alongside the manifest. */
  notes?: string;
  /**
   * Acceptance criteria extracted from the request at plan time — concrete,
   * checkable statements of what the finished project must do. The verifier
   * checks the real project against these, so "done" means "satisfies the
   * spec", not merely "compiles and the tests pass".
   */
  acceptanceCriteria?: string[];
  createdAt: number;
}

/** Normalize a directory path enough to be a stable map key. */
function keyFor(projectDir: string): string {
  return projectDir.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

const records = new Map<string, GenerationRecord>();

/** Keep only the newest few projects; this is a session aid, not a database. */
const MAX_RECORDS = 8;

export function recordGeneration(projectDir: string, record: Omit<GenerationRecord, "createdAt">): void {
  const key = keyFor(projectDir);
  records.set(key, { ...record, createdAt: Date.now() });
  if (records.size > MAX_RECORDS) {
    const oldest = [...records.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (oldest) records.delete(oldest[0]);
  }
}

/**
 * The generation record for a project directory, or for a parent of it —
 * a monorepo build may heal from `client/` while the scaffold registered
 * the project root.
 */
export function getGenerationRecord(projectDir: string): GenerationRecord | undefined {
  const key = keyFor(projectDir);
  const direct = records.get(key);
  if (direct) return direct;
  for (const [recorded, record] of records) {
    if (key.startsWith(`${recorded}/`)) return record;
  }
  return undefined;
}

/** Render the record as a prompt section, within a character budget. */
export function formatGenerationContext(record: GenerationRecord, maxChars = 6000): string {
  const parts: string[] = [
    "## What this project is supposed to be",
    "",
    "It was just generated from this request; the fix must serve the same goal:",
    "",
    record.request.trim(),
  ];
  if (record.notes) {
    parts.push("", `Planner notes: ${record.notes.trim()}`);
  }
  if (record.manifestText) {
    parts.push(
      "",
      "### File manifest (paths, purposes, and the export contracts files were written against)",
      "",
      record.manifestText.trim(),
      "",
      "When an error is a disagreement between two files, the manifest above says",
      "which side is right — correct the file that deviates from it."
    );
  }
  const text = parts.join("\n");
  if (text.length <= maxChars) return text;
  // The request matters more than the manifest tail; cut from the end.
  return text.slice(0, maxChars) + "\n…[generation context truncated]";
}

/** Test hook. */
export function clearGenerationRecords(): void {
  records.clear();
}

/** All records, for run-state persistence across extension-host reloads. */
export function exportGenerationRecords(): Array<{ projectDir: string; record: GenerationRecord }> {
  return [...records.entries()].map(([projectDir, record]) => ({ projectDir, record }));
}

/**
 * Restore persisted records without clobbering anything recorded since
 * activation — the live entry is always newer than the persisted one.
 */
export function importGenerationRecords(entries: Array<{ projectDir: string; record: GenerationRecord }>): void {
  for (const { projectDir, record } of entries) {
    const key = keyFor(projectDir);
    if (!records.has(key)) records.set(key, record);
  }
}
