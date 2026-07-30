import * as vscode from "vscode";

/**
 * Read/write the aiCodingOS settings surface used by the Settings section.
 * Shared by the sidebar accordion (primary) and any webview panel that
 * still renders the settings view.
 */

const SETTING_KEYS = [
  "defaults.maxTokens",
  "defaults.model",
  "defaults.temperature",
  "defaults.timeoutMs",
  "indexing.debounceMs",
  "indexing.batchDebounceMs",
  "indexing.maxFiles",
  "indexing.autoIndexOnStartup",
  "indexing.embeddingsBackend",
  "indexing.excludeGlobs",
  "copilot.enabled",
  "envScan.enabled",
  "guardrails.maxFilesPerChange",
  "guardrails.scaffoldMaxFiles",
  "guardrails.requireApproval",
  "guardrails.autoApproveLowRisk",
  "agents.parallelExecution",
  "agents.maxRecoveryAttempts",
  "runtimeVerification.enabled",
  "runtimeVerification.installDependencies",
  "runtimeVerification.commandTimeoutMs",
  "audit.log",
] as const;

export function readSettings(): Record<string, any> {
  const cfg = vscode.workspace.getConfiguration("aiCodingOS");
  const settings: Record<string, any> = {};
  for (const key of SETTING_KEYS) settings[`aiCodingOS.${key}`] = cfg.get(key);
  return settings;
}

export async function saveSettings(settings: Record<string, any>): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("aiCodingOS");
  // Use Workspace target if a workspace is open, otherwise Global.
  const configTarget = vscode.workspace.workspaceFolders
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  for (const [fullKey, value] of Object.entries(settings)) {
    const key = fullKey.replace(/^aiCodingOS\./, "");
    try {
      await cfg.update(key, value, configTarget);
    } catch {
      try {
        await cfg.update(key, value, vscode.ConfigurationTarget.Global);
      } catch {
        // ignore — read-only settings targets degrade silently
      }
    }
  }
}
