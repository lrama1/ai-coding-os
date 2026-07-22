import type { CatalogAgentDefinition, CatalogAgentId } from "./types";

export const AGENT_CATALOG: Record<CatalogAgentId, CatalogAgentDefinition> = {
  auto: {
    id: "auto",
    displayName: "Auto / Team Lead",
    description: "Plans, delegates, coordinates specialists, and verifies completion.",
    defaultWorkerId: "architect",
  },
  architect: {
    id: "architect",
    displayName: "Architect",
    description: "Produces read-only architecture analysis and implementation plans.",
    defaultWorkerId: "architect",
  },
  "software-engineer": {
    id: "software-engineer",
    displayName: "Software Engineer",
    description: "Implements features and chooses between existing-project edits and scaffolding.",
    defaultWorkerId: "refactor",
  },
  debugger: {
    id: "debugger",
    displayName: "Debugger",
    description: "Reproduces failures, diagnoses root causes, and recommends focused fixes.",
    defaultWorkerId: "debugger",
  },
  "qa-engineer": {
    id: "qa-engineer",
    displayName: "QA Engineer",
    description: "Creates tests and validates acceptance criteria and runtime behavior.",
    defaultWorkerId: "test",
  },
  "code-reviewer": {
    id: "code-reviewer",
    displayName: "Code Reviewer",
    description: "Performs independent, read-only correctness and maintainability review.",
    defaultWorkerId: "reviewer",
  },
};

export const CATALOG_AGENT_IDS = Object.keys(AGENT_CATALOG) as CatalogAgentId[];

export function listCatalogAgents(): CatalogAgentDefinition[] {
  return CATALOG_AGENT_IDS.map((id) => AGENT_CATALOG[id]);
}