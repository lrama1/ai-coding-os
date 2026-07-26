/**
 * Shared types between extension host and webview.
 * Kept framework-agnostic — no vscode import.
 */

export interface ASTNode {
  kind: string;
  name?: string;
  filePath?: string;
  line?: number;
  endLine?: number;
  exported?: boolean;
  text?: string;
  children?: ASTNode[];
}

/** Local disposable interface (avoids global Symbol.dispose mismatch). */
export interface IDisposable {
  dispose(): void;
}

export type Provider = "openai" | "anthropic" | "cohere" | "local" | "copilot" | "openrouter";

export interface ModelConfig {
  provider: Provider;
  modelId: string;
  temperature: number;
  maxTokens: number;
  fallbackModelId?: string;
  costTier?: "cheap" | "balanced" | "expensive";
}

export interface AgentConfig {
  id: string;
  displayName: string;
  modelConfig: ModelConfig;
  /** Explicit user model choice; bypasses automatic env-provider routing. */
  modelPinned?: boolean;
  tools: string[];
  memoryScopes: string[];
  visibility: string[]; // project / subsystem names
  maxImpactFiles?: number;
}

/** Stable internal worker implementations. These IDs remain persisted. */
export type WorkerAgentId =
  | "architect"
  | "refactor"
  | "test"
  | "debugger"
  | "style"
  | "inline"
  | "navigation"
  | "scaffold"
  | "verifier"
  | "reviewer";

/** User-facing roles shown in the main prompt selector. */
export type CatalogAgentId =
  | "auto"
  | "architect"
  | "software-engineer"
  | "debugger"
  | "qa-engineer"
  | "code-reviewer";

/** Backward-compatible alias for internal code. */
export type AgentId = WorkerAgentId;

export type AgentDomain =
  | "general"
  | "frontend"
  | "backend"
  | "data"
  | "infrastructure"
  | "security"
  | "documentation"
  | "integration";

export interface CatalogAgentDefinition {
  id: CatalogAgentId;
  displayName: string;
  description: string;
  defaultWorkerId: WorkerAgentId;
}

/** Runtime identity for one task-scoped worker instance. */
export interface AgentInstance {
  instanceId: string;
  workerId: WorkerAgentId;
  roleId: CatalogAgentId;
  nodeId: string;
  displayName: string;
  domain: AgentDomain;
  readScopes: string[];
  writeScopes: string[];
}

/** A file to be created (used by the Scaffold agent). */
export interface FileCreation {
  path: string;
  content: string;
  /** If true, overwrite if the file already exists. */
  overwrite?: boolean;
}

export interface ContextProfile {
  id: string;
  name: string;
  included: string[];
  excluded: string[];
  agentVisibility: Record<string, string[]>;
}

export interface SearchResult {
  filePath: string;
  score: number;
  snippet?: string;
  symbol?: string;
  line?: number;
}

export interface TraceResult {
  symbol: string;
  references: Array<{ filePath: string; line: number; kind: string }>;
}

export interface TaskGraphNode {
  id: string;
  type: string;
  agentId: WorkerAgentId;
  /** Runtime worker identity; generated when omitted by the planner. */
  instanceId?: string;
  /** Public role that owns this task. */
  roleId?: CatalogAgentId;
  domain?: AgentDomain;
  displayName?: string;
  readScopes?: string[];
  writeScopes?: string[];
  inputs: any;
  outputs?: any;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  logs: string[];
  dependsOn?: string[];
}

export interface TaskGraph {
  id: string;
  nodes: TaskGraphNode[];
  createdAt: number;
}

/** Complete renderable state retained for one prompt's Flow Graph. */
export interface FlowGraphSnapshot {
  graph: TaskGraph;
  messages: AgentMessage[];
  /**
   * Stack-aware setup/run instructions derived from the generated files
   * (venv creation, installs, dev servers). Markdown: commands arrive as
   * `inline code` or fenced blocks and the view renders them as code.
   */
  setupSteps?: string[];
}

/** A peer-to-peer message between agents (moved from agentMessageBus to avoid circular deps). */
export interface AgentMessage {
  id: string;
  from: WorkerAgentId;
  to: WorkerAgentId | "all";
  fromInstanceId?: string;
  toInstanceId?: string;
  kind: "info" | "question" | "answer" | "request" | "finding" | "decision" | "handoff";
  text: string;
  timestamp: number;
  nodeId?: string;
  filePath?: string;
  line?: number;
}

export interface DiffEntry {
  filePath: string;
  before: string;
  after: string;
  approved: boolean;
  /**
   * The content is already on disk (the Scaffold agent writes immediately so
   * later agents can read the project) and this entry exists only for review.
   * Re-applying it at approval time would erase every repair the verifier and
   * build-healing rounds made in between.
   */
  writtenToDisk?: boolean;
}

export interface AuditEntry {
  ts: number;
  category: "model" | "agent" | "context" | "diff" | "guardrail";
  message: string;
  meta?: Record<string, unknown>;
}

export interface IndexStatus {
  state: "idle" | "indexing" | "ready" | "error";
  filesIndexed: number;
  projects: string[];
  lastUpdated: number;
  message?: string;
}

export interface DetectedKey {
  provider: Provider;
  envVar: string;
  present: boolean;
  validated: boolean;
  storedInSecretStorage: boolean;
}

export interface AvailableModel {
  provider: Provider;
  modelId: string;
  displayName: string;
  contextWindow?: number;
}

export type WebviewMessage =
  | { type: "webview-ready" }
  | { type: "request-index-status" }
  | { type: "request-context-profiles" }
  | { type: "request-agents" }
  | { type: "request-roles" }
  | { type: "request-detected-keys" }
  | { type: "request-available-models" }
  | { type: "save-context-profile"; profile: ContextProfile }
  | { type: "save-agent"; agent: AgentConfig }
  | { type: "store-key"; provider: Provider; key: string }
  | { type: "remove-key"; provider: Provider }
  | { type: "validate-key"; provider: Provider; key: string }
  | { type: "run-prompt"; runId: string; prompt: string; contextProfileId?: string; agentId?: CatalogAgentId; modelOverride?: ModelConfig; conversationHistory?: Array<{ role: "user" | "assistant"; content: string; agentId?: string; timestamp?: number }> }
  | { type: "approve-diffs"; diffs: DiffEntry[]; approved: boolean }
  | { type: "reindex" }
  | { type: "request-settings" }
  | { type: "save-settings"; settings: Record<string, any> }
  | { type: "show-log" }
  | { type: "log-line"; line: string }
  | { type: "open-flow-graph"; runId: string };

export type HostMessage =
  | { type: "index-status"; status: IndexStatus }
  | { type: "context-profiles"; profiles: ContextProfile[] }
  | { type: "agents"; agents: AgentConfig[]; effectiveModels?: Record<string, { provider: Provider; modelId: string; source: string }> }
  | { type: "roles"; roles: CatalogAgentDefinition[] }
  | { type: "detected-keys"; keys: DetectedKey[] }
  | { type: "available-models"; models: AvailableModel[] }
  | { type: "prompt-progress"; runId?: string; phase: string; message: string }
  | { type: "audit-entry"; category: string; message: string }
  | { type: "prompt-result"; runId?: string; result: string; diffs?: DiffEntry[]; files?: FileCreation[]; taskGraph?: TaskGraph }
  | { type: "diff-preview"; diffs: DiffEntry[] }
  | { type: "settings"; settings: Record<string, any> }
  | { type: "task-graph-update"; nodes: TaskGraphNode[] }
  | { type: "flow-graph-state"; snapshot: FlowGraphSnapshot }
  | { type: "agent-message"; message: AgentMessage }
  | { type: "error"; runId?: string; message: string }
  | { type: "info"; message: string };
