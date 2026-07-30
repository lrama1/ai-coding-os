import { strict as assert } from "assert";
import { RunCancellation, RunCancelledError, raceWithCancellation } from "../src/orchestration/cancellation";
import { TaskGraphExecutor } from "../src/orchestration/taskGraphExecutor";
import { TaskGraph } from "../src/shared/types";

describe("run cancellation", () => {
  it("is idempotent and exposes an aborted signal", () => {
    const cancellation = new RunCancellation();
    assert.equal(cancellation.cancelled, false);
    cancellation.cancel();
    cancellation.cancel();
    assert.equal(cancellation.cancelled, true);
    assert.equal(cancellation.signal.aborted, true);
    assert.throws(() => cancellation.throwIfCancelled(), RunCancelledError);
  });

  it("rejects pending work as soon as a run is cancelled", async () => {
    const cancellation = new RunCancellation();
    const pending = new Promise<string>(() => undefined);
    const stopped = raceWithCancellation(pending, cancellation);
    cancellation.cancel();
    await assert.rejects(stopped, RunCancelledError);
  });

  it("does not schedule nodes after the run is cancelled", async () => {
    const graph: TaskGraph = {
      id: "cancel-test",
      createdAt: Date.now(),
      nodes: [
        { id: "first", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [] },
        { id: "second", type: "test", agentId: "test", inputs: {}, status: "pending", logs: [], dependsOn: ["first"] },
      ],
    };
    const cancellation = new RunCancellation();
    const executed: string[] = [];
    const executor = new TaskGraphExecutor();

    await assert.rejects(
      executor.execute(graph, async (node) => {
        executed.push(node.id);
        cancellation.cancel();
      }, cancellation),
      RunCancelledError
    );

    assert.deepEqual(executed, ["first"]);
    assert.equal(graph.nodes[1].status, "pending");
  });
});
