import { strict as assert } from "assert";
import { TaskGraph } from "../src/shared/types";
import { TaskGraphExecutor } from "../src/orchestration/taskGraphExecutor";

function graph(nodes: TaskGraph["nodes"]): TaskGraph {
  return { id: "test-graph", nodes, createdAt: Date.now() };
}

describe("TaskGraphExecutor", () => {
  it("skips direct dependents after an upstream node fails", async () => {
    const subject = graph([
      { id: "implement", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [] },
      { id: "test", type: "test", agentId: "test", inputs: {}, status: "pending", logs: [], dependsOn: ["implement"] },
    ]);
    const executor = new TaskGraphExecutor();
    const executed: string[] = [];

    await executor.execute(subject, async (node) => {
      executed.push(node.id);
      if (node.id === "implement") throw new Error("implementation failed");
    });

    assert.deepEqual(executed, ["implement"]);
    assert.equal(subject.nodes[0].status, "failed");
    assert.equal(subject.nodes[1].status, "skipped");
    assert.match(subject.nodes[1].logs[0], /implement/);
  });

  it("propagates skipped status through multiple dependency levels", async () => {
    const subject = graph([
      { id: "implement", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [] },
      { id: "integration", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [], dependsOn: ["implement"] },
      { id: "verify", type: "verify", agentId: "verifier", inputs: {}, status: "pending", logs: [], dependsOn: ["integration"] },
    ]);
    const executor = new TaskGraphExecutor();
    const executed: string[] = [];

    await executor.execute(subject, async (node) => {
      executed.push(node.id);
      throw new Error("implementation failed");
    });

    assert.deepEqual(executed, ["implement"]);
    assert.equal(subject.nodes[1].status, "skipped");
    assert.equal(subject.nodes[2].status, "skipped");
    assert.match(subject.nodes[2].logs[0], /integration/);
  });

  it("continues independent sibling nodes after a failure", async () => {
    const subject = graph([
      { id: "frontend", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [] },
      { id: "backend", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [] },
      { id: "integrate", type: "refactor", agentId: "refactor", inputs: {}, status: "pending", logs: [], dependsOn: ["frontend", "backend"] },
    ]);
    const executor = new TaskGraphExecutor();

    await executor.execute(subject, async (node) => {
      if (node.id === "frontend") throw new Error("frontend failed");
    });

    assert.equal(subject.nodes[0].status, "failed");
    assert.equal(subject.nodes[1].status, "done");
    assert.equal(subject.nodes[2].status, "skipped");
  });
});
