/**
 * Run-scoped cancellation — one signal shared by every agent, tool loop,
 * command, and task-graph node in a user request.
 *
 * VS Code's CancellationToken is tied to individual API calls; an AI Coding
 * OS run spans many of them (parallel nodes, model calls, test commands,
 * healing rounds). This small, vscode-free coordinator is the durable unit
 * of "Stop this run". It uses AbortSignal so command execution can kill its
 * child process, while `throwIfCancelled()` gives orchestration code a
 * consistent, non-recoverable error to propagate.
 */

export class RunCancelledError extends Error {
  constructor(message = "Run cancelled by user.") {
    super(message);
    this.name = "RunCancelledError";
  }
}

export function isRunCancelledError(error: unknown): boolean {
  return error instanceof RunCancelledError ||
    (error instanceof Error && error.name === "RunCancelledError");
}

export class RunCancellation {
  private readonly controller = new AbortController();
  private reason = "Run cancelled by user.";

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get cancelled(): boolean {
    return this.controller.signal.aborted;
  }

  cancel(reason = "Run cancelled by user."): void {
    if (this.cancelled) return;
    this.reason = reason;
    this.controller.abort();
  }

  throwIfCancelled(): void {
    if (this.cancelled) throw new RunCancelledError(this.reason);
  }
}

/**
 * A child cancellation chained to a parent, with an optional deadline.
 *
 * Used for per-node timeouts: the node's agents/commands observe the child,
 * the child fires when EITHER the parent run is cancelled or the deadline
 * passes, and `timedOut()` lets the caller tell the two apart — a timeout
 * fails one node; a parent cancellation aborts the run.
 */
export interface ChildCancellation {
  cancellation: RunCancellation;
  timedOut: () => boolean;
  /**
   * Stop the clock — used while a node waits for a human answer. Time spent
   * waiting must not count against the node's deadline, or asking a question
   * would kill the node that asked it.
   */
  pause: () => void;
  /** Restart the clock with the remaining budget. */
  resume: () => void;
  dispose: () => void;
}

export function childCancellation(parent?: RunCancellation, timeoutMs?: number): ChildCancellation {
  const cancellation = new RunCancellation();
  let timedOut = false;
  const onParentAbort = () => cancellation.cancel();
  if (parent?.cancelled) cancellation.cancel();
  else parent?.signal.addEventListener("abort", onParentAbort, { once: true });

  const budget = timeoutMs && timeoutMs > 0 ? timeoutMs : 0;
  let remaining = budget;
  let startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let paused = false;

  const fire = () => {
    timedOut = true;
    cancellation.cancel(`Node timed out after ${Math.round(budget / 1000)}s.`);
  };
  const arm = () => {
    if (remaining <= 0 || cancellation.cancelled) return;
    startedAt = Date.now();
    timer = setTimeout(fire, remaining);
  };
  const disarm = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  if (budget > 0) arm();

  return {
    cancellation,
    timedOut: () => timedOut,
    pause: () => {
      if (paused || budget === 0) return;
      paused = true;
      disarm();
      remaining = Math.max(1, remaining - (Date.now() - startedAt));
    },
    resume: () => {
      if (!paused) return;
      paused = false;
      arm();
    },
    dispose: () => {
      disarm();
      parent?.signal.removeEventListener("abort", onParentAbort);
    },
  };
}

/** Race a promise against a run cancellation without swallowing its failure. */
export async function raceWithCancellation<T>(promise: Promise<T>, cancellation?: RunCancellation): Promise<T> {
  if (!cancellation) return promise;
  cancellation.throwIfCancelled();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RunCancelledError());
    cancellation.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cancellation.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        cancellation.signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}
