import { strict as assert } from "assert";
import {
  buildIntentPrompt,
  classifyIntent,
  heuristicIntent,
  parseIntent,
} from "../src/orchestration/intentRouter";

describe("heuristicIntent (fast path)", () => {
  it("recognizes an unambiguous new-project request", () => {
    assert.equal(heuristicIntent("Create a new todo app with React and Express from scratch"), "new-project");
    assert.equal(heuristicIntent("build a new REST API service"), "new-project");
  });

  it("does NOT call an anchored edit a new project", () => {
    assert.notEqual(heuristicIntent("add a new settings page to my app"), "new-project");
    assert.notEqual(heuristicIntent("create a new component in this project"), "new-project");
  });

  it("recognizes pure questions", () => {
    assert.equal(heuristicIntent("How does the auth flow work?"), "question");
    assert.equal(heuristicIntent("Where is the retry logic defined?"), "question");
    assert.equal(heuristicIntent("Explain the indexing pipeline"), "question");
  });

  it("does not call a question-phrased edit a question", () => {
    // "can you add..." contains an edit verb — must escalate, not answer read-only.
    assert.notEqual(heuristicIntent("Can you add pagination to the users list?"), "question");
  });

  it("recognizes debug from error artifacts and failure language", () => {
    assert.equal(heuristicIntent("Clicking save throws TypeError: cannot read properties of undefined"), "debug");
    assert.equal(heuristicIntent("The server crashes on startup"), "debug");
    assert.equal(heuristicIntent("Login is broken after the last change"), "debug");
  });

  it("classifies pasted package-manager failures as debug (regression: pip error routed to folder picker)", () => {
    // The exact failure class from the field: a pip install error pasted
    // after a generation. These MUST route to debug even when the text
    // mentions the app/project (which matches the new-project regex).
    assert.equal(
      heuristicIntent(
        "When I ran pip install for the backend of the app you generated I got: " +
          "error: subprocess-exited-with-error × Failed building wheel for pydantic-core"
      ),
      "debug"
    );
    assert.equal(
      heuristicIntent("pip install fails with: No matching distribution found for fastapi==99.0.0"),
      "debug"
    );
    assert.equal(
      heuristicIntent("npm ERR! ERESOLVE unable to resolve dependency tree in the project you built"),
      "debug"
    );
  });

  it("does not call a feature request a debug", () => {
    assert.notEqual(heuristicIntent("Add support for failed-login lockout"), "debug");
  });

  it("returns undefined for genuinely ambiguous prompts", () => {
    assert.equal(heuristicIntent("the users list"), undefined);
    assert.equal(heuristicIntent("make the dashboard better"), undefined);
  });
});

describe("parseIntent", () => {
  it("accepts a bare intent word", () => {
    assert.equal(parseIntent("edit"), "edit");
    assert.equal(parseIntent(" Debug.\n"), "debug");
  });
  it("accepts a prefixed reply", () => {
    assert.equal(parseIntent("Intent: new-project"), "new-project");
    assert.equal(parseIntent("the intent is question"), "question");
  });
  it("rejects nonsense", () => {
    assert.equal(parseIntent("I think this is a refactoring task"), undefined);
    assert.equal(parseIntent(""), undefined);
  });
  it("normalizes the two-word form", () => {
    assert.equal(parseIntent("new project"), "new-project");
  });
});

describe("classifyIntent", () => {
  const ctx = { hasWorkspace: true, followUpToGeneratedProject: false };

  it("uses the heuristic tier without calling the model", async () => {
    let called = 0;
    const decision = await classifyIntent("How does caching work here?", ctx, async () => {
      called++;
      return "edit";
    });
    assert.equal(decision.intent, "question");
    assert.equal(decision.source, "heuristic");
    assert.equal(called, 0);
  });

  it("escalates ambiguous prompts to the model", async () => {
    const decision = await classifyIntent("make the dashboard better", ctx, async () => "edit");
    assert.equal(decision.intent, "edit");
    assert.equal(decision.source, "llm");
  });

  it("falls back to edit when the model answers nonsense", async () => {
    const decision = await classifyIntent("make the dashboard better", ctx, async () => "definitely a refactor");
    assert.equal(decision.intent, "edit");
    assert.equal(decision.source, "fallback");
  });

  it("falls back to edit when the model call throws", async () => {
    const decision = await classifyIntent("make the dashboard better", ctx, async () => {
      throw new Error("provider down");
    });
    assert.equal(decision.intent, "edit");
    assert.equal(decision.source, "fallback");
  });

  it("falls back to edit with no model at all", async () => {
    const decision = await classifyIntent("make the dashboard better", ctx);
    assert.equal(decision.intent, "edit");
    assert.equal(decision.source, "fallback");
  });
});

describe("buildIntentPrompt", () => {
  it("states workspace context and caps the prompt", () => {
    const long = "x".repeat(3000);
    const text = buildIntentPrompt(long, { hasWorkspace: false, followUpToGeneratedProject: true });
    assert.match(text, /No workspace is open/);
    assert.match(text, /previously generated a project/);
    assert.ok(text.length < 2400);
  });
});
