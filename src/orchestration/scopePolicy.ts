/**
 * Scope policy — the pure decisions behind parallel-worker write isolation.
 *
 * Write scopes exist for exactly one reason: two workers writing the same
 * files CONCURRENTLY produce a nondeterministic mess. They are an isolation
 * mechanism, not a wall. Two consequences follow, and both were violated by
 * the code this module replaces:
 *
 * 1. **A specific scope is the plan's intent. Never replace it.** The old
 *    normalization unioned canonical domain scopes (client/**, frontend/**,
 *    package.json) into every frontend-domain worker — so a renderer-library
 *    worker with the perfectly good scope `packages/questionnaire-renderer/**`
 *    was guaranteed to "overlap" its authoring-UI sibling, at which point the
 *    conflict pass replaced BOTH workers' scopes with identical canonical
 *    sets. The library worker's own scope was destroyed, its prompt still
 *    said to build under packages/, and every file it proposed was rejected
 *    until the run died. Canonical scopes are a fallback for workers that
 *    declared nothing usable — broad (`**`, `src/**`) or empty — never a
 *    correction to a specific plan.
 *
 * 2. **A path nobody else claims is safe to write.** Rejecting a file merely
 *    because it is outside the worker's own globs enforces the wall, not the
 *    invariant. The invariant is only at risk when a CONCURRENT sibling
 *    claims the same path. Everything still flows through guardrails and
 *    user approval afterwards.
 *
 * No `vscode` import — unit tested directly.
 */

import { minimatch } from "../util/glob";

/** Scopes that claim everything and therefore say nothing. */
export function isBroadScope(scope: string): boolean {
  const s = scope.trim().replace(/^\.\//, "");
  return s === "**" || s === "*" || s === "src/**" || s === "**/*";
}

export interface ScopePlan {
  scopes: string[];
  changed: boolean;
  reason?: string;
}

/**
 * Decide a worker's effective write scopes given what it declared and the
 * canonical scopes for its domain.
 *
 * - Nothing declared → canonical (the planner forgot; the domain default is
 *   the best available guess).
 * - Broad scopes declared → canonical (a `**` next to parallel siblings is
 *   what canonical scopes exist to repair).
 * - Specific scopes declared → KEEP THEM UNCHANGED. This is the case the old
 *   union destroyed. If the worker later needs a file outside them, the
 *   unclaimed-path rule handles it at proposal time.
 */
export function planWriteScopes(declared: string[], canonical: string[] | undefined): ScopePlan {
  const current = declared.filter((s) => s.trim() !== "");
  if (!canonical || canonical.length === 0) {
    return { scopes: current, changed: false };
  }
  if (current.length === 0) {
    return { scopes: canonical, changed: true, reason: "no write scopes declared; using domain defaults" };
  }
  if (current.some(isBroadScope)) {
    return { scopes: canonical, changed: true, reason: "broad scope replaced by domain defaults" };
  }
  return { scopes: current, changed: false };
}

export interface SiblingScopes {
  /** A stable label for error messages (instanceId or displayName). */
  label: string;
  writeScopes: string[];
}

export type PathVerdict =
  | { verdict: "in-scope" }
  | { verdict: "unclaimed" }
  | { verdict: "claimed"; claimedBy: string };

/**
 * Judge one proposed path against the worker's own scopes and the scopes of
 * the workers that may run concurrently with it.
 *
 * - Inside its own scopes → fine.
 * - Outside its scopes but inside a concurrent sibling's → a genuine
 *   collision risk; reject with the sibling named, so the planner (or a
 *   human) can see WHO owns the file.
 * - Outside everyone's scopes → unclaimed; writing it cannot violate the
 *   isolation invariant. Allow it (callers audit-log the widening).
 */
export function classifyProposedPath(
  relativePath: string,
  ownScopes: string[],
  siblings: SiblingScopes[]
): PathVerdict {
  const p = relativePath.replace(/\\/g, "/");
  if (ownScopes.some((scope) => scope === "**" || minimatch(p, scope))) {
    return { verdict: "in-scope" };
  }
  for (const sibling of siblings) {
    if (sibling.writeScopes.some((scope) => scope === "**" || minimatch(p, scope))) {
      return { verdict: "claimed", claimedBy: sibling.label };
    }
  }
  return { verdict: "unclaimed" };
}
