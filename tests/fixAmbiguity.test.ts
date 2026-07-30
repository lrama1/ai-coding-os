import { strict as assert } from "assert";
import { AMBIGUITY_PROTOCOL, parseFixAmbiguity, stripFixAmbiguity } from "../src/orchestration/fixAmbiguity";

const WITH_BLOCK = `## Root cause
The assertion in \`sum.test.ts:12\` expects 6 but \`sum()\` returns 5.

AMBIGUOUS-FIX
QUESTION: Is the implementation wrong, or does the test encode the wrong expectation?
OPTION: Fix the implementation | Make sum() include the final element
OPTION: Fix the test | Change the expected value to 5
RECOMMENDED: Fix the implementation
END-AMBIGUOUS-FIX`;

describe("parseFixAmbiguity", () => {
  it("parses a well-formed block", () => {
    const parsed = parseFixAmbiguity(WITH_BLOCK);
    assert.ok(parsed);
    assert.match(parsed!.question, /implementation wrong/);
    assert.equal(parsed!.options.length, 2);
    assert.equal(parsed!.options[0].label, "Fix the implementation");
    assert.equal(parsed!.options[0].detail, "Make sum() include the final element");
    assert.equal(parsed!.recommended, "Fix the implementation");
  });

  it("returns undefined for the normal case — no block, no question", () => {
    assert.equal(parseFixAmbiguity("## Root cause\nA typo on line 4. Fix the typo."), undefined);
  });

  it("treats a malformed block as absent rather than erroring", () => {
    // Only one option: not a fork.
    assert.equal(
      parseFixAmbiguity("AMBIGUOUS-FIX\nQUESTION: which?\nOPTION: only one\nEND-AMBIGUOUS-FIX"),
      undefined
    );
    // No question.
    assert.equal(
      parseFixAmbiguity("AMBIGUOUS-FIX\nOPTION: a | x\nOPTION: b | y\nEND-AMBIGUOUS-FIX"),
      undefined
    );
  });

  it("falls back to the first option when RECOMMENDED names nothing real", () => {
    const parsed = parseFixAmbiguity(
      "AMBIGUOUS-FIX\nQUESTION: which?\nOPTION: alpha | x\nOPTION: beta | y\nRECOMMENDED: gamma\nEND-AMBIGUOUS-FIX"
    );
    assert.equal(parsed!.recommended, "alpha");
  });

  it("matches RECOMMENDED case-insensitively", () => {
    const parsed = parseFixAmbiguity(
      "AMBIGUOUS-FIX\nQUESTION: which?\nOPTION: Alpha | x\nOPTION: Beta | y\nRECOMMENDED: alpha\nEND-AMBIGUOUS-FIX"
    );
    assert.equal(parsed!.recommended, "Alpha");
  });

  it("tolerates a missing RECOMMENDED line", () => {
    const parsed = parseFixAmbiguity(
      "AMBIGUOUS-FIX\nQUESTION: which?\nOPTION: alpha | x\nOPTION: beta | y\nEND-AMBIGUOUS-FIX"
    );
    assert.equal(parsed!.recommended, "alpha");
  });

  it("handles an option with no detail", () => {
    const parsed = parseFixAmbiguity(
      "AMBIGUOUS-FIX\nQUESTION: which?\nOPTION: alpha\nOPTION: beta\nRECOMMENDED: beta\nEND-AMBIGUOUS-FIX"
    );
    assert.equal(parsed!.options[0].detail, undefined);
    assert.equal(parsed!.recommended, "beta");
  });

  it("parses a truncated block that never got its END marker", () => {
    const parsed = parseFixAmbiguity(
      "analysis\n\nAMBIGUOUS-FIX\nQUESTION: which?\nOPTION: alpha | x\nOPTION: beta | y\nRECOMMENDED: beta"
    );
    assert.ok(parsed);
    assert.equal(parsed!.recommended, "beta");
  });
});

describe("stripFixAmbiguity", () => {
  it("removes the block, leaving the analysis intact", () => {
    const stripped = stripFixAmbiguity(WITH_BLOCK);
    assert.match(stripped, /Root cause/);
    assert.ok(!stripped.includes("AMBIGUOUS-FIX"));
    assert.ok(!stripped.includes("RECOMMENDED"));
  });

  it("removes a truncated block too — machinery must never reach the user", () => {
    const stripped = stripFixAmbiguity("analysis here\n\nAMBIGUOUS-FIX\nQUESTION: which?\nOPTION: a | b");
    assert.equal(stripped.trim(), "analysis here");
  });

  it("leaves text with no block untouched", () => {
    const text = "## Root cause\nA typo on line 4.";
    assert.equal(stripFixAmbiguity(text), text);
  });
});

describe("AMBIGUITY_PROTOCOL", () => {
  it("tells the model to omit the block in the normal case", () => {
    assert.match(AMBIGUITY_PROTOCOL, /Omit the block entirely/i);
  });

  it("forbids using it to ask permission or confirm analysis", () => {
    assert.match(AMBIGUITY_PROTOCOL, /Never use it to ask permission/i);
  });

  it("requires a recommendation that doubles as the default", () => {
    assert.match(AMBIGUITY_PROTOCOL, /RECOMMENDED must match one OPTION label/i);
  });
});
