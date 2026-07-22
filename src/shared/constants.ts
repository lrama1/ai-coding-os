/** Message type constants shared between host and webview. */
export const MSG = {
  WEBVIEW_READY: "webview-ready",
  REQUEST_INDEX_STATUS: "request-index-status",
  REQUEST_CONTEXT_PROFILES: "request-context-profiles",
  REQUEST_AGENTS: "request-agents",
  REQUEST_ROLES: "request-roles",
  REQUEST_DETECTED_KEYS: "request-detected-keys",
  REQUEST_AVAILABLE_MODELS: "request-available-models",
  SAVE_CONTEXT_PROFILE: "save-context-profile",
  SAVE_AGENT: "save-agent",
  STORE_KEY: "store-key",
  REMOVE_KEY: "remove-key",
  VALIDATE_KEY: "validate-key",
  RUN_PROMPT: "run-prompt",
  APPROVE_DIFFS: "approve-diffs",
  REINDEX: "reindex",
  INDEX_STATUS: "index-status",
  CONTEXT_PROFILES: "context-profiles",
  AGENTS: "agents",
  ROLES: "roles",
  DETECTED_KEYS: "detected-keys",
  AVAILABLE_MODELS: "available-models",
  PROMPT_PROGRESS: "prompt-progress",
  PROMPT_RESULT: "prompt-result",
  DIFF_PREVIEW: "diff-preview",
  ERROR: "error",
} as const;

export const ENV_KEY_VARS: Record<string, string[]> = {
  openai: ["OPENAI_API_KEY", "AZURE_OPENAI_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  local: ["HUGGINGFACE_API_KEY", "MISTRAL_API_KEY", "AI21_API_KEY", "REPLICATE_API_TOKEN"],
};

export const DEFAULT_AGENT_IDS = [
  "architect",
  "refactor",
  "test",
  "debugger",
  "style",
  "inline",
  "navigation",
  "scaffold",
  "verifier",
  "reviewer",
] as const;
