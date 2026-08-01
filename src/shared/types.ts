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
  /**
   * "waiting" means the worker asked the user a question and its deadline is
   * paused. It is a live state, not a terminal one — the executor never
   * treats it as finished, and a reload marks it interrupted like "running".
   */
  status: "pending" | "running" | "waiting" | "done" | "failed" | "skipped";
  logs: string[];
  dependsOn?: string[];
}

export interface TaskGraph {
  id: string;
  nodes: TaskGraphNode[];
  createdAt: number;
}

/** A selectable answer to an agent's follow-up question. */
export interface QuestionChoice {
  /** The value sent back to the agent. */
  value: string;
  /** Short label shown on the option. */
  label: string;
  /** Why this option, or what it implies. */
  detail?: string;
  /** Marks the agent's own preference. */
  recommended?: boolean;
}

/**
 * A clarifying question from an agent, awaiting the user.
 *
 * Questions are answered in the chat panel (stacked cards, never modals —
 * parallel workers can ask at once) and mirrored on the Flow Graph so it is
 * obvious WHICH worker is blocked.
 */
export interface AgentQuestion {
  id: string;
  runId: string;
  /** Task graph node that is waiting, when the question came from one. */
  nodeId?: string;
  /** Worker identity for attribution, e.g. "Backend Engineer". */
  askedBy: string;
  question: string;
  /** Extra context: why the agent needs this. */
  detail?: string;
  choices: QuestionChoice[];
  /** Whether a typed answer is accepted alongside the choices. */
  allowFreeform: boolean;
  /** What the agent will assume if the user defers or does not answer. */
  defaultAnswer?: string;
  askedAt: number;
  /** When the agent will proceed on its own, if a soft deadline is set. */
  expiresAt?: number;
}

export interface QuestionAnswer {
  questionId: string;
  value: string;
  source: "user" | "default" | "timeout" | "cancelled";
}

/** One prompt/response exchange in the chat panel, as persisted. */
export interface ChatTurn {
  /** The run id — also links the turn to its retained Flow Graph. */
  id: string;
  prompt: string;
  agentId: string;
  timestamp: number;
  status: "running" | "done" | "error";
  result?: string;
  summary?: string;
  nextSteps?: string[];
  error?: string;
}

/**
 * A persisted conversation. Diffs and file creations are deliberately NOT
 * stored: they are large, and re-offering a stale diff after a restart
 * would invite applying an edit against files that have since changed.
 */
export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Which workspace this conversation happened in, when there was one. */
  workspaceKey?: string;
  turns: ChatTurn[];
}

/** Complete renderable state retained for one prompt's Flow Graph. */
export interface FlowGraphSnapshot {
  /** Prompt run that owns this retained graph; used by the Flow Graph stop button. */
  runId?: string;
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

/** One row of the Context section's lazy file tree. */
export interface ContextTreeEntry {
  name: string;
  fsPath: string;
  isDir: boolean;
  /** Included in the active profile (or profile has no restrictions). */
  checked: boolean;
}

/** Accordion sections of the sidebar webview. */
export type SidebarSection = "chat" | "context" | "index" | "agents" | "settings";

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
  | { type: "open-key-management" }
  | { type: "run-prompt"; runId: string; prompt: string; contextProfileId?: string; agentId?: CatalogAgentId; modelOverride?: ModelConfig; conversationHistory?: Array<{ role: "user" | "assistant"; content: string; agentId?: string; timestamp?: number }> }
  | { type: "cancel-run"; runId: string }
  | { type: "retry-node"; runId: string; nodeId: string }
  | { type: "answer-question"; questionId: string; value: string }
  | { type: "defer-question"; questionId: string }
  | { type: "save-session"; session: ChatSession }
  | { type: "request-sessions" }
  | { type: "load-session"; sessionId: string }
  | { type: "delete-session"; sessionId: string }
  | { type: "approve-diffs"; diffs: DiffEntry[]; approved: boolean }
  | { type: "reindex" }
  | { type: "request-settings" }
  | { type: "save-settings"; settings: Record<string, any> }
  | { type: "show-log" }
  | { type: "log-line"; line: string }
  | { type: "open-flow-graph"; runId: string }
  | { type: "request-context-tree"; parentPath?: string }
  | { type: "context-toggle"; fsPath: string; checked: boolean }
  | { type: "set-active-profile"; profileId?: string }
  | { type: "open-context-picker" }
  | { type: "open-agent-config" };

export type HostMessage =
  | { type: "index-status"; status: IndexStatus }
  | { type: "context-profiles"; profiles: ContextProfile[]; activeId?: string }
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
  | { type: "sessions"; sessions: SessionSummary[] }
  | { type: "session-restored"; session: ChatSession }
  | { type: "pending-questions"; questions: AgentQuestion[] }
  | { type: "context-tree"; parentPath?: string; entries: ContextTreeEntry[] }
  | { type: "context-tree-changed" }
  | { type: "expand-section"; section: SidebarSection }
  | { type: "validate-key-result"; provider: Provider; ok: boolean; message: string }
  | { type: "error"; runId?: string; message: string }
  | { type: "info"; message: string };

/** A session as listed in the panel's history picker. */
export interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceKey?: string;
  turnCount: number;
}
