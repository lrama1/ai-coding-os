/**
 * Project-shaping decisions — the choices that change what gets generated.
 *
 * These were originally asked mid-run, one card at a time, which meant a new
 * project cost three separate interactions: the setup form, then a question,
 * then another question. The questions are heuristic (driven by what the
 * prompt does NOT say), so they can be answered on the setup form instead —
 * one screen, then no interruptions.
 *
 * This module owns the single definition both surfaces use: the form renders
 * it, and the Architect falls back to asking only for decisions the form did
 * not settle (a scaffold node reached without the form, or questions
 * disabled).
 *
 * No `vscode` import — unit tested directly.
 */

import { QuestionChoice } from "../shared/types";

export type ProjectDecisionId = "dataStore" | "auth";

export interface ProjectDecision {
  id: ProjectDecisionId;
  /** Short label for the form field. */
  label: string;
  /** The question wording used when asked mid-run instead. */
  question: string;
  /** Why the answer matters. */
  detail: string;
  choices: QuestionChoice[];
  /** What is assumed when nobody answers. */
  defaultAnswer: string;
}

export const PROJECT_DECISIONS: ProjectDecision[] = [
  {
    id: "dataStore",
    label: "Data store",
    question: "Which data store should this project use?",
    detail: "Decides the schema layer, the dependencies, and whether a server must be running to try it.",
    choices: [
      { value: "SQLite", label: "SQLite", detail: "Zero setup, single file — runs immediately", recommended: true },
      { value: "PostgreSQL", label: "PostgreSQL", detail: "Production-shaped, needs a running server" },
      { value: "in-memory", label: "In-memory", detail: "Fastest to try, data lost on restart" },
    ],
    defaultAnswer: "SQLite",
  },
  {
    id: "auth",
    label: "Authentication",
    question: "Should this project include user authentication?",
    detail: "Retrofitting auth later touches every route and page; including it unwanted is dead weight.",
    choices: [
      { value: "no authentication", label: "None", detail: "Simplest — anyone can use it", recommended: true },
      { value: "simple email and password authentication", label: "Email + password", detail: "Local accounts" },
      { value: "OAuth via a third-party provider", label: "OAuth", detail: "Google/GitHub sign-in" },
    ],
    defaultAnswer: "no authentication",
  },
];

/**
 * Which decisions the prompt leaves genuinely open.
 *
 * A prompt that already names its database must not be asked about it — the
 * fastest way to make a clarifying question feel broken is to ask something
 * the user just told you.
 */
export function openDecisions(prompt: string): ProjectDecision[] {
  const p = prompt.toLowerCase();
  const out: ProjectDecision[] = [];

  const mentionsStore =
    /\b(postgres|postgresql|mysql|maria|sqlite|mongo|mongodb|redis|supabase|firebase|prisma|in-?memory|no database|dynamodb|cosmos|sql server)\b/.test(p);
  const needsStore =
    /\b(api|backend|server|crud|database|store|persist|users?|auth|login|todo|notes?|inventory|orders?|blog|tasks?|records?)\b/.test(p);
  if (!mentionsStore && needsStore) out.push(PROJECT_DECISIONS[0]);

  const mentionsAuth = /\b(auth|authentication|login|sign ?in|sign ?up|oauth|jwt|session|password|accounts?)\b/.test(p);
  const looksLikeApp = /\b(app|application|dashboard|portal|site|website|saas|platform)\b/.test(p);
  if (!mentionsAuth && looksLikeApp) out.push(PROJECT_DECISIONS[1]);

  return out;
}

export function getDecision(id: ProjectDecisionId): ProjectDecision | undefined {
  return PROJECT_DECISIONS.find((d) => d.id === id);
}

/**
 * Render form-collected answers as a prompt section.
 *
 * Phrased as settled fact, not as a suggestion: these came from the user
 * before planning, and a worker must not "reconsider" them.
 */
export function formatDecisionsForPrompt(answers: Partial<Record<ProjectDecisionId, string>>): string {
  const lines: string[] = [];
  for (const decision of PROJECT_DECISIONS) {
    const value = answers[decision.id];
    if (value && value.trim()) lines.push(`- ${decision.label}: ${value.trim()}`);
  }
  if (lines.length === 0) return "";
  return `## Decisions the user has already made\nThese were chosen before planning. Build to them; do not substitute alternatives.\n${lines.join("\n")}\n\n---\n\n`;
}

/** Default answers for every decision, for callers with no user input. */
export function defaultAnswers(): Record<ProjectDecisionId, string> {
  return PROJECT_DECISIONS.reduce(
    (acc, d) => ({ ...acc, [d.id]: d.defaultAnswer }),
    {} as Record<ProjectDecisionId, string>
  );
}
