import { strict as assert } from "assert";
import { HistoryTurn, buildHistoryBlock, truncateMiddle } from "../src/orchestration/historyBudget";

function user(content: string): HistoryTurn {
  return { role: "user", content };
}
function assistant(content: string, agentId?: string): HistoryTurn {
  return { role: "assistant", content, agentId };
}
/** ~1 token per 4 chars, so this is roughly `tokens` tokens. */
function bulk(tokens: number, fill = "x"): string {
  return fill.repeat(tokens * 4);
}

describe("truncateMiddle", () => {
  it("returns short text untouched", () => {
    assert.equal(truncateMiddle("hello", 100), "hello");
  });

  it("keeps both the beginning and the end", () => {
    const text = "START" + "-".repeat(500) + "END";
    const out = truncateMiddle(text, 200);
    assert.ok(out.startsWith("START"));
    assert.ok(out.endsWith("END"));
    assert.ok(out.includes("characters omitted"));
  });

  it("never exceeds the requested size", () => {
    for (const max of [100, 250, 999]) {
      const out = truncateMiddle("y".repeat(10000), max);
      assert.ok(out.length <= max, `got ${out.length} for max ${max}`);
    }
  });

  it("falls back to a plain cut when there is no room for the marker", () => {
    const out = truncateMiddle("z".repeat(500), 40);
    assert.equal(out.length, 40);
    assert.ok(!out.includes("omitted"));
  });

  it("returns nothing for a zero budget", () => {
    assert.equal(truncateMiddle("anything", 0), "");
  });
});

describe("buildHistoryBlock", () => {
  it("returns nothing for an empty history", () => {
    const built = buildHistoryBlock([]);
    assert.equal(built.text, "");
    assert.equal(built.includedTurns, 0);
  });

  it("keeps turns in chronological order", () => {
    const built = buildHistoryBlock([user("first"), assistant("second"), user("third")]);
    assert.ok(built.text.indexOf("first") < built.text.indexOf("second"));
    assert.ok(built.text.indexOf("second") < built.text.indexOf("third"));
    assert.equal(built.includedTurns, 3);
    assert.equal(built.omittedTurns, 0);
  });

  it("labels assistant turns with the agent that produced them", () => {
    const built = buildHistoryBlock([assistant("done", "refactor")]);
    assert.ok(built.text.includes("[refactor]: done"));
  });

  it("falls back to a generic assistant label", () => {
    const built = buildHistoryBlock([assistant("done")]);
    assert.ok(built.text.includes("[Assistant]: done"));
  });

  it("drops the oldest turns when the budget is exhausted", () => {
    const turns = [user(bulk(400, "a")), user(bulk(400, "b")), user(bulk(400, "c"))];
    const built = buildHistoryBlock(turns, { maxTokens: 900 });
    // Newest wins: "c" must survive, "a" must not.
    assert.ok(built.text.includes("ccc"));
    assert.ok(!built.text.includes("aaa"));
    assert.ok(built.omittedTurns >= 1);
  });

  it("keeps many small turns instead of an arbitrary six", () => {
    const turns = Array.from({ length: 12 }, (_, i) => user(`turn ${i}`));
    const built = buildHistoryBlock(turns, { maxTokens: 6000 });
    assert.equal(built.includedTurns, 12);
    assert.ok(built.text.includes("turn 0"));
  });

  it("respects the hard turn ceiling regardless of budget", () => {
    const turns = Array.from({ length: 50 }, (_, i) => user(`turn ${i}`));
    const built = buildHistoryBlock(turns, { maxTokens: 100000, maxTurns: 5 });
    assert.equal(built.includedTurns, 5);
    assert.equal(built.omittedTurns, 45);
    assert.ok(built.text.includes("turn 49"));
    assert.ok(!built.text.includes("turn 44"));
  });

  it("shortens a turn that nearly fits rather than dropping it", () => {
    const built = buildHistoryBlock([user("OPENING" + "-".repeat(8000) + "CLOSING")], {
      maxTokens: 1000,
    });
    assert.equal(built.includedTurns, 1);
    assert.equal(built.truncatedTurns, 1);
    assert.ok(built.text.includes("OPENING"));
    assert.ok(built.text.includes("CLOSING"));
  });

  it("drops rather than shortens when too little room is left", () => {
    // First turn consumes nearly the whole budget; the next would be a stub.
    const turns = [user(bulk(500, "a")), user(bulk(500, "b"))];
    const built = buildHistoryBlock(turns, { maxTokens: 560 });
    assert.equal(built.includedTurns, 1);
    assert.equal(built.truncatedTurns, 0);
    assert.ok(built.text.includes("bbb"));
  });

  it("sends no history at all for a zero budget", () => {
    const built = buildHistoryBlock([user("hello")], { maxTokens: 0 });
    assert.equal(built.text, "");
    assert.equal(built.omittedTurns, 1);
  });

  it("says how many turns were left out", () => {
    const turns = Array.from({ length: 10 }, (_, i) => user(`turn ${i}`));
    const built = buildHistoryBlock(turns, { maxTurns: 3, maxTokens: 6000 });
    assert.ok(built.text.includes("7 older turn(s) omitted"));
  });

  it("applies the condense hook before measuring", () => {
    const turns = [assistant("keep" + bulk(5000, "z"))];
    const built = buildHistoryBlock(turns, {
      maxTokens: 1000,
      condense: (t) => t.content.slice(0, 4),
    });
    assert.equal(built.truncatedTurns, 0);
    assert.ok(built.text.includes("keep"));
    assert.ok(!built.text.includes("zzz"));
  });

  it("skips turns that condense to nothing", () => {
    const built = buildHistoryBlock([user("real"), assistant("   ")]);
    assert.equal(built.includedTurns, 1);
  });
});
