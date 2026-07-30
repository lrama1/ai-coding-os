import { strict as assert } from "assert";
import { QuestionBroker, formatAnswerForPrompt } from "../src/orchestration/questionBroker";
import { childCancellation, RunCancellation } from "../src/orchestration/cancellation";
import { AgentQuestion } from "../src/shared/types";

function question(over: Partial<AgentQuestion> = {}): AgentQuestion {
  return {
    id: "q1",
    runId: "run-1",
    askedBy: "Backend Engineer",
    question: "Which data store?",
    choices: [{ value: "SQLite", label: "SQLite", recommended: true }],
    allowFreeform: true,
    defaultAnswer: "SQLite",
    askedAt: 1000,
    ...over,
  };
}

describe("QuestionBroker", () => {
  it("resolves with the user's answer", async () => {
    const broker = new QuestionBroker();
    const pending = broker.ask(question());
    assert.equal(broker.list().length, 1);
    assert.equal(broker.answer("q1", "PostgreSQL"), true);
    const answer = await pending;
    assert.equal(answer.value, "PostgreSQL");
    assert.equal(answer.source, "user");
    assert.equal(broker.list().length, 0);
  });

  it("supports concurrent questions from parallel workers", async () => {
    const broker = new QuestionBroker();
    const a = broker.ask(question({ id: "qa", askedBy: "Frontend" }));
    const b = broker.ask(question({ id: "qb", askedBy: "Backend", askedAt: 2000 }));
    assert.deepEqual(broker.list().map((q) => q.id), ["qa", "qb"]);
    // Answered out of order — a modal could not represent this at all.
    broker.answer("qb", "second");
    broker.answer("qa", "first");
    assert.equal((await a).value, "first");
    assert.equal((await b).value, "second");
  });

  it("resolves with the default when the user defers", async () => {
    const broker = new QuestionBroker();
    const pending = broker.ask(question());
    broker.useDefault("q1");
    const answer = await pending;
    assert.equal(answer.value, "SQLite");
    assert.equal(answer.source, "default");
  });

  it("self-answers with the default after the soft deadline", async () => {
    const broker = new QuestionBroker();
    const answer = await broker.ask(question(), { timeoutMs: 20 });
    assert.equal(answer.source, "timeout");
    assert.equal(answer.value, "SQLite");
    assert.equal(broker.list().length, 0);
  });

  it("settles outstanding questions when a run is cancelled — never leaves an agent hanging", async () => {
    const broker = new QuestionBroker();
    const pending = broker.ask(question());
    broker.cancelRun("run-1");
    const answer = await pending;
    assert.equal(answer.source, "cancelled");
    assert.equal(broker.list().length, 0);
  });

  it("does not touch questions belonging to another run", async () => {
    const broker = new QuestionBroker();
    const other = broker.ask(question({ id: "q2", runId: "run-2" }));
    broker.cancelRun("run-1");
    assert.equal(broker.list().length, 1);
    broker.answer("q2", "x");
    await other;
  });

  it("reports unknown question ids instead of throwing", () => {
    const broker = new QuestionBroker();
    assert.equal(broker.answer("nope", "x"), false);
    assert.equal(broker.useDefault("nope"), false);
  });

  it("counts questions per run for budgeting", async () => {
    const broker = new QuestionBroker();
    const a = broker.ask(question({ id: "qa" }));
    broker.ask(question({ id: "qb" }));
    assert.equal(broker.askedCount("run-1"), 2);
    assert.equal(broker.askedCount("run-9"), 0);
    broker.cancelRun("run-1");
    await a;
  });

  it("notifies listeners on ask and on answer", async () => {
    const broker = new QuestionBroker();
    const counts: number[] = [];
    broker.onChange((qs) => counts.push(qs.length));
    const pending = broker.ask(question());
    broker.answer("q1", "x");
    await pending;
    assert.deepEqual(counts, [1, 0]);
  });

  it("filters pending questions by run", async () => {
    const broker = new QuestionBroker();
    broker.ask(question({ id: "qa", runId: "run-1" }));
    broker.ask(question({ id: "qb", runId: "run-2" }));
    assert.deepEqual(broker.listForRun("run-2").map((q) => q.id), ["qb"]);
    broker.cancelRun("run-1");
    broker.cancelRun("run-2");
  });
});

describe("formatAnswerForPrompt", () => {
  it("states a user answer as the user's decision", () => {
    const text = formatAnswerForPrompt(question(), { questionId: "q1", value: "PostgreSQL", source: "user" });
    assert.match(text, /user answered/i);
    assert.match(text, /PostgreSQL/);
  });

  it("labels a deferred answer as an assumption to be noted", () => {
    const text = formatAnswerForPrompt(question(), { questionId: "q1", value: "SQLite", source: "default" });
    assert.match(text, /deferred/i);
    assert.match(text, /assumption/i);
  });

  it("labels a timed-out answer as an assumption to state clearly", () => {
    const text = formatAnswerForPrompt(question(), { questionId: "q1", value: "SQLite", source: "timeout" });
    assert.match(text, /No answer arrived/i);
    assert.match(text, /state this assumption/i);
  });

  it("handles an empty answer without pretending a choice was made", () => {
    const text = formatAnswerForPrompt(question(), { questionId: "q1", value: "   ", source: "user" });
    assert.match(text, /no preference given/i);
  });
});

describe("childCancellation pause/resume (waiting must not burn the node deadline)", () => {
  it("does not time out while paused", async () => {
    const guard = childCancellation(undefined, 60);
    guard.pause();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(guard.timedOut(), false, "a paused node must not time out");
    guard.dispose();
  });

  it("resumes with the remaining budget, not a fresh one", async () => {
    const guard = childCancellation(undefined, 80);
    await new Promise((r) => setTimeout(r, 40));
    guard.pause();
    await new Promise((r) => setTimeout(r, 100));
    guard.resume();
    // ~40ms of budget was left; it must expire shortly after resuming.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(guard.timedOut(), true);
    guard.dispose();
  });

  it("still honours a parent cancellation while paused", () => {
    const parent = new RunCancellation();
    const guard = childCancellation(parent, 10000);
    guard.pause();
    parent.cancel();
    assert.equal(guard.cancellation.cancelled, true);
    assert.equal(guard.timedOut(), false, "a cancel is not a timeout");
    guard.dispose();
  });

  it("pause and resume are idempotent", async () => {
    const guard = childCancellation(undefined, 60);
    guard.pause();
    guard.pause();
    guard.resume();
    guard.resume();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(guard.timedOut(), true);
    guard.dispose();
  });
});
