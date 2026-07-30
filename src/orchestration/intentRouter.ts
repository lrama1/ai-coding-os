/**
 * Intent routing — decide what kind of work a prompt is asking for.
 *
 * The "auto" role used to route on one regex: anything matching
 * "create…app" went to the new-project flow, and EVERYTHING else went to
 * the full architect pipeline. That misroutes the two commonest non-build
 * prompts: a question ("how does the auth flow work?") got a task graph,
 * parallel workers, and a verifier; a bug report ("clicking save throws
 * TypeError") got a generic refactor plan instead of the debugger.
 *
 * Routing is two-tier:
 *  1. A heuristic fast path for unambiguous phrasings — zero cost, no
 *     latency, and deterministic for the cases a regex is actually good at.
 *  2. One small LLM classification call for everything else.
 *
 * A misroute is recoverable (the architect pipeline can answer a question,
 * just expensively), so classification failures fall back to "edit" — the
 * old behaviour — rather than blocking the run.
 *
 * No `vscode` import — unit tested directly.
 */

export type PromptIntent =
  /** Create a brand-new project/app/service from scratch. */
  | "new-project"
  /** Change existing code: features, refactors, additions. */
  | "edit"
  /** Explain, locate, or summarize — no code changes wanted. */
  | "question"
  /** Something is broken; diagnose and fix it. */
  | "debug";

export interface IntentDecision {
  intent: PromptIntent;
  /** Which tier decided: a heuristic match or the model. */
  source: "heuristic" | "llm" | "fallback";
}

/**
 * Fast path: classify without a model call when the phrasing is
 * unambiguous. Returns undefined when unsure — the caller escalates.
 *
 * These patterns are deliberately conservative. The cost of undefined is
 * one cheap LLM call; the cost of a wrong answer is a misrouted run.
 */
export function heuristicIntent(prompt: string): PromptIntent | undefined {
  const p = prompt.trim();

  // New project: an imperative create/build verb near a project noun,
  // without "in this project"-style anchoring to existing code.
  const newProject =
    /\b(create|build|generate|scaffold|start|make)\b[\s\S]{0,80}\b(new\s+)?(app|application|project|service|api|package|library|website|site|cli|tool)\b/i.test(p);
  const anchoredToExisting = /\b(this|existing|current|my)\s+(app|application|project|codebase|repo|repository|service|code)\b/i.test(p);
  if (newProject && !anchoredToExisting && /\bnew\b|\bfrom scratch\b/i.test(p)) return "new-project";

  // Question: interrogative openers with no edit verb anywhere.
  const editVerb = /\b(add|change|fix|refactor|rename|implement|update|remove|delete|rewrite|migrate|convert|extract|move|create|build|generate|write)\b/i.test(p);
  if (!editVerb && /^(how|what|where|why|which|who|does|do|is|are|can you (explain|describe|summarize|show)|explain|describe|summarize)\b/i.test(p)) {
    return "question";
  }

  // Debug: an error artifact is quoted, or failure language with no
  // feature language. Package-manager output is an artifact too — a pasted
  // pip/npm failure is the single commonest follow-up after a generation.
  const errorArtifact = /\b([A-Z][a-zA-Z]*Error|Traceback \(most recent call last\)|exception|stack trace|segfault|ENOENT|EADDRINUSE|undefined is not|cannot read propert)/i.test(p) ||
    /npm ERR!|ERESOLVE|Failed building wheel|subprocess-exited-with-error|pip'?s dependency resolver|No matching distribution found|Could not find a version that satisfies/i.test(p);
  const failureLanguage = /\b(crash(es|ed|ing)?|fail(s|ed|ing)?|broken|does(n't| not) work|not working|throws?|bug)\b/i.test(p);
  const featureLanguage = /\b(add|implement|feature|support for|new)\b/i.test(p);
  if (errorArtifact) return "debug";
  if (failureLanguage && !featureLanguage) return "debug";

  return undefined;
}

export const INTENT_SYSTEM = `You classify a developer's request into exactly one intent. Reply with ONE word.

Intents:
- new-project: they want a brand-new application, service, or library created from scratch.
- edit: they want existing code changed — a feature, refactor, rename, or addition to the current project.
- question: they want an explanation, location, or summary; no code changes.
- debug: something is broken or failing and they want it diagnosed and fixed.

Rules:
- "Add X to my app" is edit, not new-project.
- A pasted error message or failing behaviour is debug, even when phrased as a question ("why does this throw?").
- When torn between edit and debug, prefer debug if a specific failure is described.
- Reply with exactly one of: new-project, edit, question, debug. No punctuation, no explanation.`;

/** The user prompt for the classification call. */
export function buildIntentPrompt(prompt: string, context: { hasWorkspace: boolean; followUpToGeneratedProject: boolean }): string {
  const facts = [
    context.hasWorkspace ? "A workspace with existing code is open." : "No workspace is open (there is no existing code).",
    context.followUpToGeneratedProject ? "This conversation previously generated a project; the request may refer to it." : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `${facts}\n\nRequest:\n${prompt.slice(0, 2000)}\n\nIntent:`;
}

/** Parse the model's reply; undefined when it answered in the wrong shape. */
export function parseIntent(text: string): PromptIntent | undefined {
  const normalized = text.trim().toLowerCase().replace(/[."'`]/g, "");
  // Take the first recognized intent word anywhere in the (short) reply —
  // models occasionally prefix "intent: edit".
  const match = normalized.match(/\b(new-project|new project|edit|question|debug)\b/);
  if (!match) return undefined;
  return match[1].replace(" ", "-") as PromptIntent;
}

/**
 * Classify with heuristics first, then one model call, then a safe default.
 * `complete` runs the classification; failures and nonsense both fall back
 * to "edit" (the historical behaviour) so routing can never kill a run.
 */
export async function classifyIntent(
  prompt: string,
  context: { hasWorkspace: boolean; followUpToGeneratedProject: boolean },
  complete?: (system: string, user: string) => Promise<string>
): Promise<IntentDecision> {
  const fast = heuristicIntent(prompt);
  if (fast) return { intent: fast, source: "heuristic" };
  if (!complete) return { intent: "edit", source: "fallback" };
  try {
    const answer = await complete(INTENT_SYSTEM, buildIntentPrompt(prompt, context));
    const parsed = parseIntent(answer);
    if (parsed) return { intent: parsed, source: "llm" };
  } catch {
    // Classification is an optimization, never a gate.
  }
  return { intent: "edit", source: "fallback" };
}
