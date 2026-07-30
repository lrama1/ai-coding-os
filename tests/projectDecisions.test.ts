import { strict as assert } from "assert";
import {
  PROJECT_DECISIONS,
  defaultAnswers,
  formatDecisionsForPrompt,
  getDecision,
  openDecisions,
} from "../src/orchestration/projectDecisions";

describe("PROJECT_DECISIONS", () => {
  it("gives every decision a default and exactly one recommended choice", () => {
    for (const d of PROJECT_DECISIONS) {
      assert.ok(d.defaultAnswer, `${d.id} needs a default — a question with none can stall a run`);
      const recommended = d.choices.filter((c) => c.recommended);
      assert.equal(recommended.length, 1, `${d.id} should have exactly one recommended choice`);
      assert.equal(recommended[0].value, d.defaultAnswer, `${d.id}: recommended choice must match the default`);
    }
  });

  it("is addressable by id", () => {
    assert.equal(getDecision("dataStore")?.label, "Data store");
    assert.equal(getDecision("auth")?.label, "Authentication");
    assert.equal(getDecision("nope" as any), undefined);
  });
});

describe("openDecisions", () => {
  it("asks about the data store for a backend request that names none", () => {
    const ids = openDecisions("create a notes app with a React UI and a Python API").map((d) => d.id);
    assert.ok(ids.includes("dataStore"));
  });

  it("does NOT ask about a store the request already named", () => {
    for (const named of [
      "build a todo api with PostgreSQL",
      "create an app using MongoDB",
      "make a service backed by sqlite",
      "an in-memory task api",
      "a notes app with supabase",
    ]) {
      const ids = openDecisions(named).map((d) => d.id);
      assert.ok(!ids.includes("dataStore"), named);
    }
  });

  it("asks about auth for an app that does not mention it", () => {
    const ids = openDecisions("create a dashboard application").map((d) => d.id);
    assert.ok(ids.includes("auth"));
  });

  it("does NOT ask about auth the request already covered", () => {
    for (const named of [
      "an app with login",
      "a site with OAuth sign-in",
      "a dashboard with JWT authentication",
      "an app with user accounts",
    ]) {
      assert.ok(!openDecisions(named).map((d) => d.id).includes("auth"), named);
    }
  });

  it("asks nothing for a request that implies neither", () => {
    assert.deepEqual(openDecisions("write a CLI that converts CSV to JSON"), []);
  });

  it("can return both decisions at once — the case that used to cost three interactions", () => {
    const ids = openDecisions("create a notes app with a React UI and a Python API").map((d) => d.id);
    assert.deepEqual(ids, ["dataStore", "auth"]);
  });
});

describe("formatDecisionsForPrompt", () => {
  it("renders answers as settled fact, not as suggestions", () => {
    const text = formatDecisionsForPrompt({ dataStore: "PostgreSQL", auth: "no authentication" });
    assert.match(text, /already made/i);
    assert.match(text, /do not substitute/i);
    assert.match(text, /Data store: PostgreSQL/);
    assert.match(text, /Authentication: no authentication/);
  });

  it("omits decisions with no answer", () => {
    const text = formatDecisionsForPrompt({ dataStore: "SQLite" });
    assert.match(text, /Data store: SQLite/);
    assert.ok(!text.includes("Authentication"));
  });

  it("returns an empty string when nothing was answered", () => {
    assert.equal(formatDecisionsForPrompt({}), "");
    assert.equal(formatDecisionsForPrompt({ dataStore: "   " }), "");
  });
});

describe("defaultAnswers", () => {
  it("covers every decision", () => {
    const defaults = defaultAnswers();
    for (const d of PROJECT_DECISIONS) {
      assert.equal(defaults[d.id], d.defaultAnswer);
    }
  });
});
