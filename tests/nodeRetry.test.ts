import { strict as assert } from "assert";
import { childCancellation, RunCancellation, RunCancelledError } from "../src/orchestration/cancellation";
import { TaskGraphExecutor, resetForRetry } from "../src/orchestration/taskGraphExecutor";
import { TaskGraph, TaskGraphNode } from "../src/shared/types";

function node(id: string, status: TaskGraphNode["status"], dependsOn?: string[]): TaskGraphNode {
  return { id, type: "refactor", agentId: "refactor", inputs: { prompt: `task ${id}` }, status, logs: [], dependsOn };
}

function graph(nodes: TaskGraphNode[]): TaskGraph {
  return { id: "g", nodes, createdAt: Date.now() };
}

describe("childCancellation (per-node timeout)", () => {
  it("fires on timeout and reports timedOut", async () => {
    const { cancellation, timedOut, dispose } = childCancellation(undefined, 20);
    assert.equal(cancellation.cancelled, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(cancellation.cancelled, true);
    assert.equal(timedOut(), true);
    dispose();
  });

  it("chains to the parent without counting as a timeout", () => {
    const parent = new RunCancellation();
    const { cancellation, timedOut, dispose } = childCancellation(parent, 0);
    parent.cancel();
    assert.equal(cancellation.cancelled, true);
    assert.equal(timedOut(), false);
    dispose();
  });

  it("is already cancelled when the parent was cancelled first", () => {
    const parent = new RunCancellation();
    parent.cancel();
    const { cancellation, dispose } = childCancellation(parent, 0);
    assert.equal(cancellation.cancelled, true);
    dispose();
  });

  it("dispose stops a pending timer from firing", async () => {
    const { cancellation, dispose } = childCancellation(undefined, 20);
    dispose();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(cancellation.cancelled, false);
  });
});

describe("resetForRetry", () => {
  it("resets a failed node and its failed/skipped descendants", () => {
    const g = graph([
      node("a", "done"),
      node("b", "failed", ["a"]),
      node("c", "skipped", ["b"]),
      node("d", "skipped", ["c"]),
    ]);
    const reset = resetForRetry(g, "b");
    assert.deepEqual(reset.sort(), ["b", "c", "d"]);
    assert.equal(g.nodes[0].status, "done");
    assert.equal(g.nodes[1].status, "pending");
    assert.equal(g.nodes[2].status, "pending");
    assert.equal(g.nodes[3].status, "pending");
  });

  it("leaves untouched siblings alone", () => {
    const g = graph([
      node("a", "done"),
      node("b", "failed", ["a"]),
      node("sibling", "done", ["a"]),
      node("join", "skipped", ["b", "sibling"]),
    ]);
    const reset = resetForRetry(g, "b");
    assert.deepEqual(reset.sort(), ["b", "join"]);
    assert.equal(g.nodes.find((n) => n.id === "sibling")!.status, "done");
  });

  it("refuses to retry a done or running node", () => {
    assert.deepEqual(resetForRetry(graph([node("a", "done")]), "a"), []);
    assert.deepEqual(resetForRetry(graph([node("a", "running")]), "a"), []);
    assert.deepEqual(resetForRetry(graph([node("a", "pending")]), "missing"), []);
  });
});

describe("TaskGraphExecutor resume", () => {
  it("skips pre-completed nodes and runs only the reset subtree", async () => {
    const g = graph([
      node("scaffold", "done"),
      node("worker", "failed", ["scaffold"]),
      node("verify", "skipped", ["worker"]),
    ]);
    resetForRetry(g, "worker");
    const executed: string[] = [];
    const executor = new TaskGraphExecutor();

    await executor.execute(g, async (n) => {
      executed.push(n.id);
    });

    assert.deepEqual(executed, ["worker", "verify"]);
    assert.equal(g.nodes.every((n) => n.status === "done"), true);
  });

  it("still skips dependents when a pre-failed node is not reset", async () => {
    const g = graph([
      node("a", "failed"),
      node("b", "pending", ["a"]),
    ]);
    const executed: string[] = [];
    const executor = new TaskGraphExecutor();

    await executor.execute(g, async (n) => {
      executed.push(n.id);
    });

    assert.deepEqual(executed, []);
    assert.equal(g.nodes[1].status, "skipped");
  });

  it("a resumed run can still be cancelled", async () => {
    const g = graph([node("a", "done"), node("b", "pending", ["a"]), node("c", "pending", ["b"])]);
    const cancellation = new RunCancellation();
    const executed: string[] = [];
    const executor = new TaskGraphExecutor();

    await assert.rejects(
      executor.execute(g, async (n) => {
        executed.push(n.id);
        cancellation.cancel();
      }, cancellation),
      RunCancelledError
    );
    assert.deepEqual(executed, ["b"]);
  });
});
