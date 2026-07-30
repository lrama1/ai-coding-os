import { strict as assert } from "assert";
import {
  deserializeRunState,
  emptyRunState,
  markInterruptedNodes,
  serializeRunState,
} from "../src/orchestration/runStatePersistence";
import { TaskGraph, TaskGraphNode } from "../src/shared/types";

function node(id: string, status: TaskGraphNode["status"]): TaskGraphNode {
  return { id, type: "refactor", agentId: "refactor", inputs: {}, status, logs: [] };
}

function graph(nodes: TaskGraphNode[]): TaskGraph {
  return { id: "g", nodes, createdAt: Date.now() };
}

function sampleState() {
  return {
    pendingApprovalContinuation: {
      runId: "run-1",
      prompt: "build a thing",
      originalResult: "## Proposed changes",
      diffs: [{ filePath: "src/a.ts", before: "", after: "x", approved: false }] as any,
    },
    retryableRuns: [
      { runId: "run-0", prompt: "earlier task", taskGraph: graph([node("a", "done"), node("b", "failed")]) },
    ],
    generationRecords: [
      { projectDir: "d:/proj", record: { request: "make an app", createdAt: Date.now() } },
    ],
    flowSnapshots: [
      { runId: "run-1", snapshot: { runId: "run-1", graph: graph([node("a", "running")]), messages: [] } },
    ],
    lastTargetDir: "d:/proj",
  };
}

describe("run-state persistence", () => {
  it("round-trips a full state", () => {
    const restored = deserializeRunState(serializeRunState(sampleState()));
    assert.ok(restored);
    assert.equal(restored!.pendingApprovalContinuation?.runId, "run-1");
    assert.equal(restored!.retryableRuns.length, 1);
    assert.equal(restored!.generationRecords.length, 1);
    assert.equal(restored!.flowSnapshots.length, 1);
    assert.equal(restored!.lastTargetDir, "d:/proj");
  });

  it("returns undefined for missing, corrupt, or wrong-version input", () => {
    assert.equal(deserializeRunState(undefined), undefined);
    assert.equal(deserializeRunState("{oops"), undefined);
    assert.equal(deserializeRunState(JSON.stringify({ version: 99, savedAt: Date.now() })), undefined);
  });

  it("expires stale state instead of restoring a week-old approval", () => {
    const raw = serializeRunState(sampleState());
    const future = Date.now() + 25 * 60 * 60 * 1000;
    assert.equal(deserializeRunState(raw, future), undefined);
  });

  it("drops malformed entries while keeping valid ones", () => {
    const state = emptyRunState();
    const raw = JSON.stringify({
      ...state,
      retryableRuns: [
        { runId: "ok", prompt: "p", taskGraph: graph([node("a", "failed")]) },
        { runId: 42 },
        null,
      ],
      flowSnapshots: [{ runId: "ok", snapshot: { graph: graph([]), messages: [] } }, { bogus: true }],
      generationRecords: [{ projectDir: "d:/x", record: { request: "r", createdAt: 1 } }, { nope: 1 }],
      pendingApprovalContinuation: { runId: "r" }, // missing prompt/originalResult
    });
    const restored = deserializeRunState(raw);
    assert.ok(restored);
    assert.equal(restored!.retryableRuns.length, 1);
    assert.equal(restored!.flowSnapshots.length, 1);
    assert.equal(restored!.generationRecords.length, 1);
    assert.equal(restored!.pendingApprovalContinuation, undefined);
  });

  it("caps the number of retained snapshots and runs", () => {
    const many = sampleState();
    many.flowSnapshots = Array.from({ length: 12 }, (_, i) => ({
      runId: `run-${i}`,
      snapshot: { runId: `run-${i}`, graph: graph([]), messages: [] },
    }));
    many.retryableRuns = Array.from({ length: 12 }, (_, i) => ({
      runId: `run-${i}`,
      prompt: "p",
      taskGraph: graph([]),
    }));
    const restored = deserializeRunState(serializeRunState(many));
    assert.ok(restored);
    assert.ok(restored!.flowSnapshots.length <= 5);
    assert.ok(restored!.retryableRuns.length <= 5);
    // The newest entries survive the cap.
    assert.equal(restored!.flowSnapshots.at(-1)!.runId, "run-11");
  });

  it("marks in-flight nodes as interrupted so a dead run doesn't look alive", () => {
    const restored = deserializeRunState(serializeRunState(sampleState()))!;
    markInterruptedNodes(restored);
    const snapNode = restored.flowSnapshots[0].snapshot.graph.nodes[0];
    assert.equal(snapNode.status, "failed");
    assert.match(snapNode.logs.at(-1)!, /reloaded/);
    // Done/failed nodes in retryable runs are untouched.
    const retryNodes = restored.retryableRuns[0].taskGraph.nodes;
    assert.equal(retryNodes[0].status, "done");
    assert.equal(retryNodes[1].status, "failed");
  });
});
