import { strict as assert } from "assert";
import { FailurePatternStore, seedPatterns, signatureFor } from "../src/execution/failurePatterns";

/** In-memory storage double. */
function memStorage(initial?: string) {
  let content = initial;
  return {
    read: () => content,
    write: (c: string) => {
      content = c;
    },
    get: () => content,
  };
}

describe("FailurePatternStore", () => {
  it("starts with the seeded patterns", () => {
    const store = new FailurePatternStore();
    const ids = store.list().map((p) => p.id);
    assert.ok(ids.includes("pm-mismatch-pnpm-npm"));
    assert.ok(ids.includes("workspace-protocol-npm"));
  });

  it("matches failure output by trigger substring, case-insensitively", () => {
    const store = new FailurePatternStore();
    const matched = store.match("npm ERR! code EUNSUPPORTEDPROTOCOL\nUnsupported URL Type \"workspace:\"");
    assert.ok(matched.some((p) => p.id === "workspace-protocol-npm"));
  });

  it("filters matches by phase", () => {
    const store = new FailurePatternStore();
    const forScaffold = store.match("'vite' is not recognized as an internal or external command", "scaffold");
    // pm-mismatch applies only to buildRepair, so a scaffold-phase match excludes it.
    assert.ok(!forScaffold.some((p) => p.id === "pm-mismatch-pnpm-npm"));
  });

  it("bumps hit counts on match and persists them", () => {
    const storage = memStorage();
    const store = new FailurePatternStore(storage);
    store.match("EADDRINUSE: address already in use :::3000");
    const reloaded = new FailurePatternStore(storage);
    const pattern = reloaded.list().find((p) => p.id === "port-in-use");
    assert.equal(pattern?.hits, 1);
  });

  it("records new lessons and strengthens repeated ones", () => {
    const storage = memStorage();
    const store = new FailurePatternStore(storage);
    const lesson = {
      id: "ts-strict-null-init",
      triggers: ["TS2564"],
      problem: "Class properties are declared without initializers under strict mode.",
      remedy: "Initialize class properties at declaration or in the constructor.",
      appliesTo: ["scaffold"] as Array<"scaffold" | "buildRepair" | "testRepair">,
    };
    store.recordLesson(lesson);
    store.recordLesson(lesson);
    const entry = store.list().find((p) => p.id === "ts-strict-null-init");
    assert.equal(entry?.hits, 2);
    assert.equal(store.list().filter((p) => p.id === "ts-strict-null-init").length, 1);
  });

  it("never overwrites a seed's remedy from a learned lesson", () => {
    const store = new FailurePatternStore(memStorage());
    const before = store.list().find((p) => p.id === "port-in-use")!.remedy;
    store.recordLesson({
      id: "port-in-use",
      triggers: ["EADDRINUSE"],
      problem: "something else",
      remedy: "do something wrong",
      appliesTo: ["testRepair"],
    });
    assert.equal(store.list().find((p) => p.id === "port-in-use")!.remedy, before);
  });

  it("ignores empty or trigger-less lessons", () => {
    const store = new FailurePatternStore(memStorage());
    const count = store.list().length;
    store.recordLesson({ id: "x", triggers: [], problem: "p", remedy: "r", appliesTo: ["scaffold"] });
    store.recordLesson({ id: "", triggers: ["t"], problem: "p", remedy: "r", appliesTo: ["scaffold"] });
    assert.equal(store.list().length, count);
  });

  it("survives a corrupt persisted store by falling back to seeds", () => {
    const store = new FailurePatternStore(memStorage("{not json"));
    assert.equal(store.list().length, seedPatterns().length);
  });

  it("renders a bounded prompt section for a phase", () => {
    const store = new FailurePatternStore(memStorage());
    const section = store.promptSection("scaffold");
    assert.match(section, /Known failure patterns/);
    assert.match(section, /workspace:\*/);
    assert.ok(section.length < 2600);
  });

  it("renders only output-matched patterns when output is provided", () => {
    const store = new FailurePatternStore(memStorage());
    const section = store.promptSection("buildRepair", "error TS7016: Could not find a declaration file for module 'lodash'");
    assert.match(section, /@types/);
    assert.ok(!section.includes("EADDRINUSE"));
  });

  it("returns an empty string when nothing matches", () => {
    const store = new FailurePatternStore(memStorage());
    assert.equal(store.promptSection("buildRepair", "everything is fine"), "");
  });

  it("keeps learned entries across reload", () => {
    const storage = memStorage();
    const first = new FailurePatternStore(storage);
    first.recordLesson({
      id: "learned-1",
      triggers: ["SOME_ERROR"],
      problem: "p",
      remedy: "specific remedy",
      appliesTo: ["buildRepair"],
    });
    const second = new FailurePatternStore(storage);
    assert.ok(second.list().some((p) => p.id === "learned-1"));
  });
});

describe("signatureFor", () => {
  it("builds a stable slug from an error class", () => {
    assert.equal(signatureFor("TypeError: Cannot read properties"), "typeerror-cannot-read-properties");
  });
  it("caps length and trims dashes", () => {
    const sig = signatureFor("  ***  " + "x".repeat(200));
    assert.ok(sig.length <= 60);
    assert.ok(!sig.startsWith("-") && !sig.endsWith("-"));
  });
});
