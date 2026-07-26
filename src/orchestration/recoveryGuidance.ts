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

const CLAIMED_BY_SIBLING = /belongs to concurrent worker/i;

const NARROW_SCOPE = `Your previous answer changed far more files than this task needs, and was rejected for that
reason alone — not because the approach was wrong. Do not switch strategies. Instead, work out
the smallest set of files that actually has to change to satisfy the request, and edit only
those. Do not reformat, restructure, or "improve" files unrelated to the task, and do not
rewrite a whole file when a few lines of it are what need fixing.`;

const STAY_OFF_SIBLING_FILES = `Your previous answer was rejected because it edited a file that a teammate working in
parallel owns — not because the approach was wrong. Do not switch strategies. Complete your own
part of the task without touching that teammate's files: if their file needs a change for your
code to work, describe the needed change in your answer (or post it on the message bus) instead
of editing the file yourself, and write your code against the interface you need them to expose.`;

const TRY_ALTERNATIVES = `Before responding, reason through why the previous approach failed and identify at least two viable alternatives. Choose the safest feasible alternative, then complete the original task using a materially different strategy. Do not repeat the failed approach. Respect all file scopes, tool permissions, and guardrail limits.`;

/** Pick the correction that matches the failure. */
export function buildRecoveryGuidance(failure: string): string {
  if (OVER_FILE_LIMIT.test(failure)) return NARROW_SCOPE;
  if (CLAIMED_BY_SIBLING.test(failure)) return STAY_OFF_SIBLING_FILES;
  return TRY_ALTERNATIVES;
}
