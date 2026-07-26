import { strict as assert } from "assert";
import { buildRecoveryGuidance } from "../src/orchestration/recoveryGuidance";

describe("buildRecoveryGuidance", () => {
  it("tells an over-sized change to narrow its scope, not change approach", () => {
    // "Try a different strategy" is the wrong correction here: the approach
    // was fine, the scope was not.
    const out = buildRecoveryGuidance("Guardrails blocked the proposed changes: 35 files exceeds the 20-file limit");
    assert.ok(/smallest set of files/i.test(out));
    assert.ok(/do not switch strategies/i.test(out));
    assert.ok(!/materially different strategy/i.test(out));
  });

  it("recognises the limit message whatever the numbers are", () => {
    const out = buildRecoveryGuidance("120 files exceeds the 100-file limit");
    assert.ok(/smallest set of files/i.test(out));
  });

  it("asks for alternatives for any other failure", () => {
    const out = buildRecoveryGuidance("LLM call failed: connection reset");
    assert.ok(/materially different strategy/i.test(out));
    assert.ok(!/smallest set of files/i.test(out));
  });

  it("does not mistake an unrelated mention of files for the limit", () => {
    const out = buildRecoveryGuidance("could not read 20 files from disk");
    assert.ok(/materially different strategy/i.test(out));
  });

  it("tells a worker that edited a teammate's file to stay in its lane, not change approach", () => {
    const out = buildRecoveryGuidance(
      "Worker renderer-library-004 proposed client/src/App.tsx, which belongs to concurrent worker frontend-ui-002. Coordinate through the plan."
    );
    assert.ok(/teammate/i.test(out));
    assert.ok(/do not switch strategies/i.test(out));
    assert.ok(/message bus/i.test(out));
    assert.ok(!/materially different strategy/i.test(out));
  });
});
