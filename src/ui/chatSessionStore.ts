/**
 * Chat session persistence — conversations survive a restart.
 *
 * The prompt panel's history lived only in React state, so reloading the
 * window (or the extension-host restart caused by opening a generated
 * project) erased the entire conversation. Two costs, one visible and one
 * not: the visible one is losing the transcript; the invisible one is
 * losing multi-turn context, so a follow-up like "I'm still getting that
 * error" arrived with no idea what "that error" was.
 *
 * Sessions are stored host-side in global storage (not workspace storage —
 * the empty window that restarts has none) and tagged with the workspace
 * they belong to so the UI can show the relevant ones first.
 *
 * Storage is injected and there is no `vscode` import — unit tested.
 */

import { ChatSession, ChatTurn } from "../shared/types";

export interface ChatSessionStorage {
  read(): string | undefined;
  write(content: string): void;
}

const STATE_VERSION = 1;
/** Sessions retained in total, newest first. */
const MAX_SESSIONS = 30;
/** Turns retained per session — the tail is what carries context. */
const MAX_TURNS_PER_SESSION = 40;
/**
 * Per-turn result cap. A scaffold result can be 100KB of markdown; keeping
 * it whole for 30 sessions would make the file unusable. The head of a
 * result carries the summary and next steps, which is what a restored
 * transcript is for.
 */
const MAX_RESULT_CHARS = 20000;
const MAX_PROMPT_CHARS = 8000;

interface PersistedSessions {
  version: number;
  sessions: ChatSession[];
}

/** Trim one turn to its persistable form (diffs/files are NOT persisted). */
export function trimTurn(turn: ChatTurn): ChatTurn {
  const trimmed: ChatTurn = {
    id: turn.id,
    prompt: turn.prompt.length > MAX_PROMPT_CHARS ? `${turn.prompt.slice(0, MAX_PROMPT_CHARS)}…[truncated]` : turn.prompt,
    agentId: turn.agentId,
    timestamp: turn.timestamp,
    // A turn still "running" when the window closed did not finish; it is
    // restored as an error so the UI never shows a spinner with nothing
    // behind it.
    status: turn.status === "running" ? "error" : turn.status,
  };
  if (turn.result !== undefined) {
    trimmed.result =
      turn.result.length > MAX_RESULT_CHARS ? `${turn.result.slice(0, MAX_RESULT_CHARS)}\n\n…[result truncated]` : turn.result;
  }
  if (turn.summary !== undefined) trimmed.summary = turn.summary;
  if (turn.nextSteps !== undefined) trimmed.nextSteps = turn.nextSteps;
  if (turn.error !== undefined) trimmed.error = turn.error;
  else if (turn.status === "running") trimmed.error = "Interrupted: the window was closed or reloaded while this run was in flight.";
  return trimmed;
}

/** A short human label for the session list, derived from the first prompt. */
export function deriveTitle(session: ChatSession): string {
  const first = session.turns[0]?.prompt?.trim() ?? "";
  if (!first) return "Empty conversation";
  const oneLine = first.replace(/\s+/g, " ");
  return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
}

export class ChatSessionStore {
  private sessions: ChatSession[] = [];

  constructor(private storage?: ChatSessionStorage) {
    this.load();
  }

  private load(): void {
    try {
      const raw = this.storage?.read();
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersistedSessions;
      if (!parsed || parsed.version !== STATE_VERSION || !Array.isArray(parsed.sessions)) return;
      this.sessions = parsed.sessions.filter(isSession).map((s) => ({ ...s, turns: s.turns.map(trimTurn) }));
    } catch {
      // A corrupt store costs the transcript, never the extension.
      this.sessions = [];
    }
  }

  private persist(): void {
    try {
      this.storage?.write(JSON.stringify({ version: STATE_VERSION, sessions: this.sessions } satisfies PersistedSessions));
    } catch {
      // Read-only disk: degrade to in-memory.
    }
  }

  /** Every session, newest first. */
  list(): ChatSession[] {
    return [...this.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Sessions for a workspace, newest first. `undefined` workspace returns
   * sessions recorded without one (an empty window) plus all others, since
   * a project generated from an empty window is the common case and its
   * transcript must not disappear once the folder is opened.
   */
  listForWorkspace(workspaceKey: string | undefined): ChatSession[] {
    const all = this.list();
    if (!workspaceKey) return all;
    return [
      ...all.filter((s) => s.workspaceKey === workspaceKey),
      ...all.filter((s) => s.workspaceKey !== workspaceKey),
    ];
  }

  get(sessionId: string): ChatSession | undefined {
    return this.sessions.find((s) => s.id === sessionId);
  }

  /** The session the panel should reopen on activation. */
  mostRecent(workspaceKey: string | undefined): ChatSession | undefined {
    return this.listForWorkspace(workspaceKey).find((s) => s.turns.length > 0);
  }

  /**
   * Insert or replace a session. The webview owns the transcript and sends
   * the whole thing, which keeps one source of truth rather than trying to
   * reconcile per-turn deltas against the panel's React state.
   */
  save(session: ChatSession): void {
    if (!session.id || session.turns.length === 0) return;
    const trimmed: ChatSession = {
      ...session,
      title: session.title || deriveTitle(session),
      turns: session.turns.slice(-MAX_TURNS_PER_SESSION).map(trimTurn),
      updatedAt: session.updatedAt || Date.now(),
    };
    const index = this.sessions.findIndex((s) => s.id === session.id);
    if (index >= 0) this.sessions[index] = trimmed;
    else this.sessions.push(trimmed);
    // Evict the oldest beyond the cap.
    if (this.sessions.length > MAX_SESSIONS) {
      this.sessions = this.list().slice(0, MAX_SESSIONS);
    }
    this.persist();
  }

  delete(sessionId: string): void {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((s) => s.id !== sessionId);
    if (this.sessions.length !== before) this.persist();
  }

  clear(): void {
    this.sessions = [];
    this.persist();
  }
}

function isSession(s: any): s is ChatSession {
  return (
    !!s &&
    typeof s.id === "string" &&
    typeof s.createdAt === "number" &&
    typeof s.updatedAt === "number" &&
    Array.isArray(s.turns) &&
    s.turns.every((t: any) => t && typeof t.id === "string" && typeof t.prompt === "string")
  );
}
