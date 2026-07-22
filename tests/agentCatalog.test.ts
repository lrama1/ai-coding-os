import { strict as assert } from "assert";
import { AGENT_CATALOG, listCatalogAgents } from "../src/shared/agentCatalog";
import { DEFAULT_AGENTS } from "../src/shared/defaultAgents";

describe("agent catalog", () => {
  it("exposes the six user-facing roles", () => {
    assert.deepEqual(
      listCatalogAgents().map((role) => role.id),
      ["auto", "architect", "software-engineer", "debugger", "qa-engineer", "code-reviewer"]
    );
  });

  it("maps every public role to a real internal worker", () => {
    for (const role of listCatalogAgents()) {
      assert.ok(DEFAULT_AGENTS[role.defaultWorkerId], `${role.id} maps to ${role.defaultWorkerId}`);
    }
  });

  it("keeps scaffold and refactor internal", () => {
    assert.equal((AGENT_CATALOG as Record<string, unknown>).scaffold, undefined);
    assert.equal((AGENT_CATALOG as Record<string, unknown>).refactor, undefined);
    assert.ok(DEFAULT_AGENTS.scaffold);
    assert.ok(DEFAULT_AGENTS.refactor);
  });

  it("configures reviewer as read-only", () => {
    assert.ok(DEFAULT_AGENTS.reviewer.tools.includes("read"));
    assert.ok(DEFAULT_AGENTS.reviewer.tools.includes("search"));
    assert.ok(!DEFAULT_AGENTS.reviewer.tools.includes("write"));
  });
});