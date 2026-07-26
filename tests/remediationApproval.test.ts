import { strict as assert } from "assert";
import { DiffEntry } from "../src/shared/types";
import { decideAutoApprove } from "../src/orchestration/remediationApproval";

function diff(filePath: string): DiffEntry {
  return { filePath, before: "a", after: "b", approved: false };
}

const opts = { enabled: true, roundsRemaining: 3 };

describe("decideAutoApprove", () => {
  it("approves a fix that stays inside the approved files", () => {
    const decision = decideAutoApprove(
      [diff("src/app.ts")],
      ["src/app.ts", "src/util.ts"],
      opts
    );
    assert.equal(decision.approve, true);
  });

  it("refuses a fix that touches a file outside the approved set", () => {
    const decision = decideAutoApprove(
      [diff("src/app.ts"), diff("src/new-file.ts")],
      ["src/app.ts"],
      opts
    );
    assert.equal(decision.approve, false);
    assert.match(decision.reason, /new-file\.ts/);
  });

  it("matches a relative approved path against an absolute remediation path", () => {
    const decision = decideAutoApprove(
      [diff("D:\\proj\\client\\src\\App.tsx")],
      ["client/src/App.tsx"],
      opts
    );
    assert.equal(decision.approve, true);
  });

  it("matches an absolute approved path against a relative remediation path", () => {
    const decision = decideAutoApprove(
      [diff("client/src/App.tsx")],
      ["D:/proj/client/src/App.tsx"],
      opts
    );
    assert.equal(decision.approve, true);
  });

  it("does not let suffix matching cover a different file with the same name", () => {
    const decision = decideAutoApprove(
      [diff("server/src/App.tsx")],
      ["client/src/App.tsx"],
      opts
    );
    assert.equal(decision.approve, false);
  });

  it("is case-insensitive, as Windows paths are", () => {
    const decision = decideAutoApprove([diff("SRC/App.TS")], ["src/app.ts"], opts);
    assert.equal(decision.approve, true);
  });

  it("refuses when disabled", () => {
    const decision = decideAutoApprove([diff("a.ts")], ["a.ts"], { enabled: false, roundsRemaining: 3 });
    assert.equal(decision.approve, false);
    assert.match(decision.reason, /disabled/);
  });

  it("refuses when the round budget is spent", () => {
    const decision = decideAutoApprove([diff("a.ts")], ["a.ts"], { enabled: true, roundsRemaining: 0 });
    assert.equal(decision.approve, false);
    assert.match(decision.reason, /round limit/);
  });

  it("refuses an empty diff set", () => {
    assert.equal(decideAutoApprove([], ["a.ts"], opts).approve, false);
  });

  it("refuses when nothing was ever approved", () => {
    const decision = decideAutoApprove([diff("a.ts")], [], opts);
    assert.equal(decision.approve, false);
    assert.match(decision.reason, /no approved file set/);
  });
});
