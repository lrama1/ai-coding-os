/**
 * Run-state persistence — a paused or failed run must survive a reload.
 *
 * Three things kill the extension host mid-run and previously destroyed all
 * in-memory run state with it: adding the FIRST folder to an empty window
 * (exactly what opening a freshly generated project does), the user
 * reloading the window, and VS Code updating. Losses were concrete: a run
 * paused for diff approval could never resume, retryable graphs vanished,
 * the Flow Graph went blank, and repair prompts lost the generator's
 * context.
 *
 * This module serializes that state to one JSON file in global storage
 * (global, not workspace — an empty window has no workspace storage, and
 * that is precisely the window that restarts). Consumers save on every
 * meaningful change and restore once at activation.
 *
 * Everything here is plain data in/out with injected storage — no `vscode`
 * import, unit tested directly.
 */

import { DiffEntry, FileCreation, FlowGraphSnapshot, TaskGraph } from "../shared/types";
import { GenerationRecord } from "../execution/generationContext";
import { ConversationTurn } from "./agent";

/** Matches AgentHost's PendingApprovalContinuation (kept structurally). */
export interface PersistedContinuation {
  runId: string;
  prompt: string;
  targetDir?: string;
  conversationHistory?: ConversationTurn[];
  originalResult: string;
  diffs?: DiffEntry[];
  files?: FileCreation[];
  taskGraph?: TaskGraph;
}

export interface PersistedRetryableRun {
  runId: string;
  prompt: string;
  conversationHistory?: ConversationTurn[];
  targetDir?: string;
  taskGraph: TaskGraph;
}

export interface PersistedRunState {
  version: number;
  savedAt: number;
  pendingApprovalContinuation?: PersistedContinuation;
  retryableRuns: PersistedRetryableRun[];
  generationRecords: Array<{ projectDir: string; record: GenerationRecord }>;
  flowSnapshots: Array<{ runId: string; snapshot: FlowGraphSnapshot }>;
  lastTargetDir?: string;
}

export interface RunStateStorage {
  read(): string | undefined;
  write(content: string): void;
}

const STATE_VERSION = 1;
/**
 * State older than this is stale context, not a resumable run — the user
 * has moved on, and restoring a week-old approval prompt is noise.
 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Keep the file bounded; graphs and diffs can be large. */
const MAX_FLOW_SNAPSHOTS = 5;
const MAX_RETRYABLE = 5;
const MAX_GENERATION_RECORDS = 8;

export function emptyRunState(): PersistedRunState {
  return {
    version: STATE_VERSION,
    savedAt: Date.now(),
    retryableRuns: [],
    generationRecords: [],
    flowSnapshots: [],
  };
}

/** Serialize with caps applied. Never throws. */
export function serializeRunState(state: Omit<PersistedRunState, "version" | "savedAt">): string {
  const bounded: PersistedRunState = {
    version: STATE_VERSION,
    savedAt: Date.now(),
    pendingApprovalContinuation: state.pendingApprovalContinuation,
    retryableRuns: state.retryableRuns.slice(-MAX_RETRYABLE),
    generationRecords: state.generationRecords.slice(-MAX_GENERATION_RECORDS),
    flowSnapshots: state.flowSnapshots.slice(-MAX_FLOW_SNAPSHOTS),
    lastTargetDir: state.lastTargetDir,
  };
  try {
    return JSON.stringify(bounded);
  } catch {
    return JSON.stringify(emptyRunState());
  }
}

/**
 * Parse persisted state, returning undefined for anything unusable:
 * missing, corrupt, from a different schema version, or expired. The caller
 * treats undefined as "fresh start" — restoring bad state is worse than
 * restoring none.
 */
export function deserializeRunState(raw: string | undefined, now = Date.now()): PersistedRunState | undefined {
  if (!raw) return undefined;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || parsed.version !== STATE_VERSION) return undefined;
  if (typeof parsed.savedAt !== "number" || now - parsed.savedAt > MAX_AGE_MS) return undefined;
  return {
    version: STATE_VERSION,
    savedAt: parsed.savedAt,
    pendingApprovalContinuation: isContinuation(parsed.pendingApprovalContinuation)
      ? parsed.pendingApprovalContinuation
      : undefined,
    retryableRuns: Array.isArray(parsed.retryableRuns) ? parsed.retryableRuns.filter(isRetryableRun) : [],
    generationRecords: Array.isArray(parsed.generationRecords)
      ? parsed.generationRecords.filter(
          (e: any) => e && typeof e.projectDir === "string" && e.record && typeof e.record.request === "string"
        )
      : [],
    flowSnapshots: Array.isArray(parsed.flowSnapshots) ? parsed.flowSnapshots.filter(isFlowSnapshot) : [],
    lastTargetDir: typeof parsed.lastTargetDir === "string" ? parsed.lastTargetDir : undefined,
  };
}

function isContinuation(c: any): c is PersistedContinuation {
  return !!c && typeof c.runId === "string" && typeof c.prompt === "string" && typeof c.originalResult === "string";
}

function isRetryableRun(r: any): r is PersistedRetryableRun {
  return (
    !!r &&
    typeof r.runId === "string" &&
    typeof r.prompt === "string" &&
    !!r.taskGraph &&
    Array.isArray(r.taskGraph.nodes)
  );
}

function isFlowSnapshot(s: any): s is { runId: string; snapshot: FlowGraphSnapshot } {
  return !!s && typeof s.runId === "string" && !!s.snapshot?.graph && Array.isArray(s.snapshot.graph.nodes);
}

/**
 * Restoring a snapshot whose nodes read "running" would show a run that no
 * longer exists as alive (and offer a Cancel button with nothing behind
 * it). The extension host restarted; anything that was running is dead.
 */
export function markInterruptedNodes(state: PersistedRunState): PersistedRunState {
  // "waiting" counts as in-flight: the agent that asked the question died
  // with the extension host, so nobody is left to receive an answer.
  const inFlight = (status: string) => status === "running" || status === "pending" || status === "waiting";
  for (const entry of state.flowSnapshots) {
    for (const node of entry.snapshot.graph.nodes) {
      if (inFlight(node.status)) {
        node.status = "failed";
        node.logs.push("Interrupted: the VS Code window was reloaded while this node was in flight.");
      }
    }
  }
  for (const run of state.retryableRuns) {
    for (const node of run.taskGraph.nodes) {
      if (inFlight(node.status)) {
        node.status = "failed";
        node.logs.push("Interrupted: the VS Code window was reloaded while this node was in flight.");
      }
    }
  }
  return state;
}
