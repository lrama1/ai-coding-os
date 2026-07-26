/**
 * Recovery guidance — what to tell a worker after a failed attempt.
 *
 * The generic advice ("identify two alternatives and use a materially
 * different strategy") is right when the approach was wrong, and actively
 * unhelpful when it was not. A change rejected for touching too many files
 * did not fail because of its strategy; it failed because of its scope.
 * Telling that worker to try something different makes the next attempt worse.
 *
 * No `vscode` import — kept unit-testable.
 */

const OVER_FILE_LIMIT = /exceeds the \d+-file limit/i;

const NARROW_SCOPE = `Your previous answer changed far more files than this task needs, and was rejected for that
reason alone — not because the approach was wrong. Do not switch strategies. Instead, work out
the smallest set of files that actually has to change to satisfy the request, and edit only
those. Do not reformat, restructure, or "improve" files unrelated to the task, and do not
rewrite a whole file when a few lines of it are what need fixing.`;

const TRY_ALTERNATIVES = `Before responding, reason through why the previous approach failed and identify at least two viable alternatives. Choose the safest feasible alternative, then complete the original task using a materially different strategy. Do not repeat the failed approach. Respect all file scopes, tool permissions, and guardrail limits.`;

/** Pick the correction that matches the failure. */
export function buildRecoveryGuidance(failure: string): string {
  return OVER_FILE_LIMIT.test(failure) ? NARROW_SCOPE : TRY_ALTERNATIVES;
}
