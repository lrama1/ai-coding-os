import { strict as assert } from "assert";
import { ChatSessionStore, deriveTitle, trimTurn } from "../src/ui/chatSessionStore";
import { ChatSession, ChatTurn } from "../src/shared/types";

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

function turn(over: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: "run-1",
    prompt: "add pagination",
    agentId: "auto",
    timestamp: 1000,
    status: "done",
    result: "done it",
    ...over,
  };
}

function session(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "session-1",
    title: "",
    createdAt: 1000,
    updatedAt: 2000,
    turns: [turn()],
    ...over,
  };
}

describe("trimTurn", () => {
  it("caps an oversized result and says so", () => {
    const t = trimTurn(turn({ result: "x".repeat(50000) }));
    assert.ok(t.result!.length < 50000);
    assert.ok(t.result!.includes("[result truncated]"));
  });

  it("caps an oversized prompt", () => {
    const t = trimTurn(turn({ prompt: "y".repeat(20000) }));
    assert.ok(t.prompt.length < 20000);
    assert.ok(t.prompt.includes("[truncated]"));
  });

  it("converts an in-flight turn to an error rather than a stuck spinner", () => {
    const t = trimTurn(turn({ status: "running", result: undefined }));
    assert.equal(t.status, "error");
    assert.match(t.error!, /Interrupted/);
  });

  it("does not persist diffs or files (they are not part of ChatTurn)", () => {
    const t = trimTurn(turn());
    assert.deepEqual(Object.keys(t).sort(), ["agentId", "id", "prompt", "result", "status", "timestamp"]);
  });
});

describe("deriveTitle", () => {
  it("uses the first prompt, collapsed to one line", () => {
    assert.equal(deriveTitle(session({ turns: [turn({ prompt: "fix\n  the   build" })] })), "fix the build");
  });
  it("truncates a long prompt", () => {
    const title = deriveTitle(session({ turns: [turn({ prompt: "z".repeat(200) })] }));
    assert.ok(title.length <= 61);
    assert.ok(title.endsWith("…"));
  });
  it("handles an empty session", () => {
    assert.equal(deriveTitle(session({ turns: [] })), "Empty conversation");
  });
});

describe("ChatSessionStore", () => {
  it("round-trips a session through storage", () => {
    const storage = memStorage();
    new ChatSessionStore(storage).save(session());
    const reloaded = new ChatSessionStore(storage);
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.get("session-1")!.turns[0].prompt, "add pagination");
  });

  it("derives a title when none is supplied", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session());
    assert.equal(store.get("session-1")!.title, "add pagination");
  });

  it("replaces a session on re-save instead of duplicating it", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session());
    store.save(session({ turns: [turn(), turn({ id: "run-2", prompt: "and sorting" })] }));
    assert.equal(store.list().length, 1);
    assert.equal(store.get("session-1")!.turns.length, 2);
  });

  it("ignores empty sessions", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session({ turns: [] }));
    store.save(session({ id: "", turns: [turn()] }));
    assert.equal(store.list().length, 0);
  });

  it("lists newest first", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session({ id: "old", updatedAt: 1000 }));
    store.save(session({ id: "new", updatedAt: 5000 }));
    assert.deepEqual(store.list().map((s) => s.id), ["new", "old"]);
  });

  it("puts the current workspace's sessions first without hiding the others", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session({ id: "other", workspaceKey: "d:/other", updatedAt: 9000 }));
    store.save(session({ id: "mine", workspaceKey: "d:/mine", updatedAt: 1000 }));
    const listed = store.listForWorkspace("d:/mine").map((s) => s.id);
    assert.deepEqual(listed, ["mine", "other"]);
  });

  it("mostRecent skips sessions with no turns", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session({ id: "real", updatedAt: 1000 }));
    assert.equal(store.mostRecent(undefined)!.id, "real");
    assert.equal(new ChatSessionStore(memStorage()).mostRecent(undefined), undefined);
  });

  it("caps retained sessions", () => {
    const store = new ChatSessionStore(memStorage());
    for (let i = 0; i < 40; i++) store.save(session({ id: `s${i}`, updatedAt: 1000 + i }));
    assert.ok(store.list().length <= 30);
    // The newest survive the cap.
    assert.equal(store.list()[0].id, "s39");
  });

  it("caps turns per session, keeping the most recent", () => {
    const many = Array.from({ length: 60 }, (_, i) => turn({ id: `run-${i}`, prompt: `p${i}` }));
    const store = new ChatSessionStore(memStorage());
    store.save(session({ turns: many }));
    const kept = store.get("session-1")!.turns;
    assert.ok(kept.length <= 40);
    assert.equal(kept.at(-1)!.prompt, "p59");
  });

  it("deletes and clears", () => {
    const store = new ChatSessionStore(memStorage());
    store.save(session());
    store.delete("session-1");
    assert.equal(store.list().length, 0);
    store.save(session());
    store.clear();
    assert.equal(store.list().length, 0);
  });

  it("survives a corrupt or wrong-version store", () => {
    assert.equal(new ChatSessionStore(memStorage("{nope")).list().length, 0);
    assert.equal(
      new ChatSessionStore(memStorage(JSON.stringify({ version: 99, sessions: [session()] }))).list().length,
      0
    );
  });

  it("drops malformed sessions while keeping valid ones", () => {
    const raw = JSON.stringify({ version: 1, sessions: [session(), { id: "bad" }, null] });
    assert.equal(new ChatSessionStore(memStorage(raw)).list().length, 1);
  });

  it("works with no storage at all (in-memory only)", () => {
    const store = new ChatSessionStore();
    store.save(session());
    assert.equal(store.list().length, 1);
  });
});
