import { TaskGraph, TaskGraphNode } from "../shared/types";
import { AuditLog } from "./auditLog";
import { RunCancellation, RunCancelledError } from "./cancellation";

/**
 * Reset a failed/skipped node — and everything downstream of it that failed
 * or was skipped — back to pending so the executor re-runs exactly that
 * subtree. Done nodes are left alone: their outputs are prior work the
 * retry builds on. Returns the ids that were reset (empty = not retryable).
 */
export function resetForRetry(graph: TaskGraph, nodeId: string): string[] {
  const target = graph.nodes.find((n) => n.id === nodeId);
  if (!target || (target.status !== "failed" && target.status !== "skipped")) return [];
  const reset = new Set<string>([nodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of graph.nodes) {
      if (reset.has(node.id)) continue;
      if (node.status !== "failed" && node.status !== "skipped") continue;
      if ((node.dependsOn ?? []).some((dep) => reset.has(dep))) {
        reset.add(node.id);
        changed = true;
      }
    }
  }
  for (const node of graph.nodes) {
    if (!reset.has(node.id)) continue;
    node.status = "pending";
    node.logs.push("retry requested by user");
  }
  return [...reset];
}

/**
 * TaskGraphExecutor — schedules and runs TaskGraph nodes.
 *
 * Supports parallel execution: nodes with no dependencies (or whose
 * dependencies are all complete) run concurrently via Promise.all.
 * A failed node blocks all downstream nodes, which are marked skipped.
 */
export class TaskGraphExecutor {
  private onNodeUpdate?: (node: TaskGraphNode) => void;
  private audit?: AuditLog;

  /** Set a callback to receive node status updates (for UI). */
  setNodeUpdateCallback(cb: (node: TaskGraphNode) => void): void {
    this.onNodeUpdate = cb;
  }

  setAuditLog(audit: AuditLog): void {
    this.audit = audit;
  }

  async execute(
    graph: TaskGraph,
    runNode: (node: TaskGraphNode) => Promise<void>,
    cancellation?: RunCancellation
  ): Promise<void> {
    // Nodes already "done" are treated as completed work — this is what
    // makes retry-from-a-failed-node possible without re-running (and
    // re-paying for) the successful part of the graph. Failed/skipped
    // nodes not reset by the caller keep blocking their dependents.
    const pending = new Map<string, TaskGraphNode>();
    const completed = new Set<string>();
    const failed = new Set<string>();
    const skipped = new Set<string>();
    for (const node of graph.nodes) {
      if (node.status === "done") completed.add(node.id);
      else if (node.status === "failed") failed.add(node.id);
      else if (node.status === "skipped") skipped.add(node.id);
      else pending.set(node.id, node);
    }

    while (pending.size > 0) {
      cancellation?.throwIfCancelled();
      // A node must never run when an upstream dependency failed or was
      // skipped. Mark it skipped with a visible reason, then allow that
      // state to propagate to its own dependents on the next iteration.
      const blocked = Array.from(pending.values()).filter((node) =>
        (node.dependsOn ?? []).some((dependency) => failed.has(dependency) || skipped.has(dependency))
      );
      if (blocked.length > 0) {
        for (const node of blocked) {
          const blockingDependencies = (node.dependsOn ?? []).filter(
            (dependency) => failed.has(dependency) || skipped.has(dependency)
          );
          const message = `Skipped because dependency failed or was skipped: ${blockingDependencies.join(", ")}`;
          node.status = "skipped";
          node.logs.push(message);
          skipped.add(node.id);
          pending.delete(node.id);
          this.audit?.log("agent", `Node ${node.id} (${node.agentId}) skipped: ${message}`);
          this.onNodeUpdate?.(node);
        }
        continue;
      }

      // Find all nodes whose dependencies completed successfully.
      const ready = Array.from(pending.values()).filter((n) => {
        if (!n.dependsOn || n.dependsOn.length === 0) return true;
        return n.dependsOn.every((d) => completed.has(d));
      });

      if (ready.length === 0) {
        throw new Error("Task graph has unresolvable dependencies (cycle?).");
      }

      // Run all ready nodes in parallel
      await Promise.all(
        ready.map(async (node) => {
          cancellation?.throwIfCancelled();
          node.status = "running";
          this.onNodeUpdate?.(node);
          try {
            await runNode(node);
            node.status = "done";
            completed.add(node.id);
          } catch (e: any) {
            if (e instanceof RunCancelledError) throw e;
            node.status = "failed";
            const errMsg = String(e?.message ?? e);
            node.logs.push(errMsg);
            failed.add(node.id);
            this.audit?.log("agent", `Node ${node.id} (${node.agentId}) failed: ${errMsg}`);
            // Don't rethrow: independent siblings may complete. Dependent
            // nodes are marked skipped on the next scheduler iteration.
          }
          this.onNodeUpdate?.(node);
          pending.delete(node.id);
        })
      );
    }

    // Failed and skipped nodes remain in the graph for partial-result
    // reporting and visual diagnostics; callers inspect node statuses.
    if (failed.size > 0) {
      // Don't throw — just return. The caller can check node statuses.
      return;
    }
  }
}
