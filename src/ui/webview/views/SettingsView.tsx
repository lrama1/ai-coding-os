import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, WebviewMessage, DetectedKey, Provider } from "../../../shared/types";

const BYOK_PROVIDERS: Array<{ id: Provider; label: string }> = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "cohere", label: "Cohere" },
];

interface SettingsState {
  "aiCodingOS.defaults.maxTokens": number;
  "aiCodingOS.defaults.model": string;
  "aiCodingOS.defaults.temperature": number;
  "aiCodingOS.defaults.timeoutMs": number;
  "aiCodingOS.indexing.debounceMs": number;
  "aiCodingOS.indexing.batchDebounceMs": number;
  "aiCodingOS.indexing.maxFiles": number;
  "aiCodingOS.indexing.autoIndexOnStartup": boolean;
  "aiCodingOS.indexing.embeddingsBackend": string;
  "aiCodingOS.indexing.excludeGlobs": string[];
  "aiCodingOS.copilot.enabled": boolean;
  "aiCodingOS.envScan.enabled": boolean;
  "aiCodingOS.guardrails.maxFilesPerChange": number;
  "aiCodingOS.guardrails.scaffoldMaxFiles": number;
  "aiCodingOS.guardrails.requireApproval": boolean;
  "aiCodingOS.guardrails.autoApproveLowRisk": boolean;
  "aiCodingOS.agents.parallelExecution": boolean;
  "aiCodingOS.agents.maxRecoveryAttempts": number;
  "aiCodingOS.runtimeVerification.enabled": boolean;
  "aiCodingOS.runtimeVerification.installDependencies": boolean;
  "aiCodingOS.runtimeVerification.commandTimeoutMs": number;
  "aiCodingOS.audit.log": boolean;
}

const DEFAULTS: SettingsState = {
  "aiCodingOS.defaults.maxTokens": 8000,
  "aiCodingOS.defaults.model": "",
  "aiCodingOS.defaults.temperature": 0.2,
  "aiCodingOS.defaults.timeoutMs": 120000,
  "aiCodingOS.indexing.debounceMs": 400,
  "aiCodingOS.indexing.batchDebounceMs": 1000,
  "aiCodingOS.indexing.maxFiles": 50000,
  "aiCodingOS.indexing.autoIndexOnStartup": true,
  "aiCodingOS.indexing.embeddingsBackend": "local-tfidf",
  "aiCodingOS.indexing.excludeGlobs": [
    "**/node_modules/**",
    "**/.git/**",
    "**/out/**",
    "**/dist/**",
    "**/build/**",
    "**/.ai-coding/**",
  ],
  "aiCodingOS.copilot.enabled": true,
  "aiCodingOS.envScan.enabled": true,
  "aiCodingOS.guardrails.maxFilesPerChange": 20,
  "aiCodingOS.guardrails.scaffoldMaxFiles": 100,
  "aiCodingOS.guardrails.requireApproval": true,
  "aiCodingOS.guardrails.autoApproveLowRisk": false,
  "aiCodingOS.agents.parallelExecution": true,
  "aiCodingOS.agents.maxRecoveryAttempts": 3,
  "aiCodingOS.runtimeVerification.enabled": true,
  "aiCodingOS.runtimeVerification.installDependencies": true,
  "aiCodingOS.runtimeVerification.commandTimeoutMs": 120000,
  "aiCodingOS.audit.log": true,
};

export function SettingsView() {
  const vscode = useVsCodeApi();
  const [settings, setSettings] = React.useState<SettingsState>(DEFAULTS);
  const [excludeGlobsText, setExcludeGlobsText] = React.useState(
    DEFAULTS["aiCodingOS.indexing.excludeGlobs"].join("\n")
  );
  const [saved, setSaved] = React.useState(false);
  const [keys, setKeys] = React.useState<DetectedKey[]>([]);

  React.useEffect(() => {
    // Only request settings — NOT webview-ready. This view now mounts
    // lazily inside the sidebar accordion, and webview-ready triggers the
    // host's full initial state including session-restored, which would
    // clobber the live Chat transcript when Settings is first expanded.
    vscode?.postMessage({ type: "request-settings" });
    vscode?.postMessage({ type: "request-detected-keys" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "settings") {
      setSettings({ ...DEFAULTS, ...msg.settings });
      setExcludeGlobsText(
        (msg.settings["aiCodingOS.indexing.excludeGlobs"] ?? DEFAULTS["aiCodingOS.indexing.excludeGlobs"]).join("\n")
      );
    } else if (msg.type === "detected-keys") {
      setKeys(msg.keys);
    }
  });

  function keyStatus(provider: Provider): { label: string; ok: boolean } {
    const rows = keys.filter((k) => k.provider === provider);
    if (rows.some((k) => k.storedInSecretStorage)) return { label: "✓ stored (SecretStorage)", ok: true };
    const envVars = rows.filter((k) => k.present).map((k) => k.envVar);
    if (envVars.length > 0) return { label: `✓ will use env (${envVars.join(", ")})`, ok: true };
    if (keys.length === 0) return { label: "unknown (no env scan run)", ok: false };
    return { label: "— missing", ok: false };
  }

  function update<K extends keyof SettingsState>(key: K, value: SettingsState[K]) {
    setSettings((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  }

  function save() {
    const globs = excludeGlobsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const toSave = {
      ...settings,
      "aiCodingOS.indexing.excludeGlobs": globs,
    };
    vscode?.postMessage({ type: "save-settings", settings: toSave } as WebviewMessage);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  function reset() {
    setSettings(DEFAULTS);
    setExcludeGlobsText(DEFAULTS["aiCodingOS.indexing.excludeGlobs"].join("\n"));
    setSaved(false);
  }

  return (
    <div className="app">
      <h1>Settings</h1>

      <section>
        <h2>Defaults</h2>
        <label>
          Max tokens (default for LLM completions)
          <input
            type="number"
            value={settings["aiCodingOS.defaults.maxTokens"]}
            onChange={(e) => update("aiCodingOS.defaults.maxTokens", Number(e.target.value))}
          />
        </label>
        <label>
          Temperature (default)
          <input
            type="number"
            step="0.1"
            min="0"
            max="2"
            value={settings["aiCodingOS.defaults.temperature"]}
            onChange={(e) => update("aiCodingOS.defaults.temperature", Number(e.target.value))}
          />
        </label>
        <label>
          Timeout per LLM call (ms)
          <input
            type="number"
            value={settings["aiCodingOS.defaults.timeoutMs"]}
            onChange={(e) => update("aiCodingOS.defaults.timeoutMs", Number(e.target.value))}
          />
        </label>
      </section>

      <section>
        <h2>Indexing</h2>
        <label>
          Debounce — typing (ms)
          <input
            type="number"
            value={settings["aiCodingOS.indexing.debounceMs"]}
            onChange={(e) => update("aiCodingOS.indexing.debounceMs", Number(e.target.value))}
          />
        </label>
        <label>
          Debounce — batch / git pull (ms)
          <input
            type="number"
            value={settings["aiCodingOS.indexing.batchDebounceMs"]}
            onChange={(e) => update("aiCodingOS.indexing.batchDebounceMs", Number(e.target.value))}
          />
        </label>
        <label>
          Max files to index
          <input
            type="number"
            value={settings["aiCodingOS.indexing.maxFiles"]}
            onChange={(e) => update("aiCodingOS.indexing.maxFiles", Number(e.target.value))}
          />
        </label>
        <label>
          Embeddings backend
          <select
            value={settings["aiCodingOS.indexing.embeddingsBackend"]}
            onChange={(e) => update("aiCodingOS.indexing.embeddingsBackend", e.target.value)}
          >
            <option value="local-tfidf">local-tfidf (offline)</option>
            <option value="none">none (disable semantic search)</option>
          </select>
        </label>
        <label>
          Exclude globs (one per line)
          <textarea
            rows={6}
            value={excludeGlobsText}
            onChange={(e) => {
              setExcludeGlobsText(e.target.value);
              setSaved(false);
            }}
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.indexing.autoIndexOnStartup"]}
            onChange={(e) => update("aiCodingOS.indexing.autoIndexOnStartup", e.target.checked)}
          />
          Auto-index workspace on startup
        </label>
      </section>

      <section>
        <h2>LLM Providers</h2>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.copilot.enabled"]}
            onChange={(e) => update("aiCodingOS.copilot.enabled", e.target.checked)}
          />
          Use GitHub Copilot via VS Code LM API
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.envScan.enabled"]}
            onChange={(e) => update("aiCodingOS.envScan.enabled", e.target.checked)}
          />
          Allow environment variable scanning for API keys
        </label>

        <h3>API Keys (BYOK)</h3>
        <p className="muted">
          Keys are stored in VS Code SecretStorage, never in settings.json.
          Environment variables are used as a fallback.
        </p>
        <table>
          <thead>
            <tr><th>Provider</th><th>Status</th></tr>
          </thead>
          <tbody>
            {BYOK_PROVIDERS.map((p) => {
              const status = keyStatus(p.id);
              return (
                <tr key={p.id}>
                  <td>{p.label}</td>
                  <td className={status.ok ? "" : "muted"}>{status.label}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <button onClick={() => vscode?.postMessage({ type: "open-key-management" })}>
          Manage Keys…
        </button>
      </section>

      <section>
        <h2>Guardrails</h2>
        <label>
          Max files per change (non-scaffold)
          <input
            type="number"
            value={settings["aiCodingOS.guardrails.maxFilesPerChange"]}
            onChange={(e) => update("aiCodingOS.guardrails.maxFilesPerChange", Number(e.target.value))}
          />
        </label>
        <label>
          Max files for scaffold agent
          <input
            type="number"
            value={settings["aiCodingOS.guardrails.scaffoldMaxFiles"]}
            onChange={(e) => update("aiCodingOS.guardrails.scaffoldMaxFiles", Number(e.target.value))}
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.guardrails.requireApproval"]}
            onChange={(e) => update("aiCodingOS.guardrails.requireApproval", e.target.checked)}
          />
          Require explicit approval before applying diffs
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.guardrails.autoApproveLowRisk"]}
            onChange={(e) => update("aiCodingOS.guardrails.autoApproveLowRisk", e.target.checked)}
          />
          Auto-approve low-risk diffs (bypasses approval prompt)
        </label>
      </section>

      <section>
        <h2>Agents</h2>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.agents.parallelExecution"]}
            onChange={(e) => update("aiCodingOS.agents.parallelExecution", e.target.checked)}
          />
          Run independent task graph nodes in parallel
        </label>
        <label>
          Alternative-solution retries after a worker failure
          <input
            type="number"
            min="0"
            max="5"
            value={settings["aiCodingOS.agents.maxRecoveryAttempts"]}
            onChange={(e) => update("aiCodingOS.agents.maxRecoveryAttempts", Math.max(0, Math.min(5, Number(e.target.value))))}
          />
        </label>
      </section>

      <section>
        <h2>Runtime Verification</h2>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.runtimeVerification.enabled"]}
            onChange={(e) => update("aiCodingOS.runtimeVerification.enabled", e.target.checked)}
          />
          Run safe local build, compile, and runtime checks after generated changes
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.runtimeVerification.installDependencies"]}
            onChange={(e) => update("aiCodingOS.runtimeVerification.installDependencies", e.target.checked)}
          />
          Install missing dependencies before runtime checks
        </label>
        <label>
          Command timeout (ms)
          <input
            type="number"
            min="1000"
            step="1000"
            value={settings["aiCodingOS.runtimeVerification.commandTimeoutMs"]}
            onChange={(e) => update("aiCodingOS.runtimeVerification.commandTimeoutMs", Math.max(1000, Number(e.target.value)))}
          />
        </label>
        <p className="muted" style={{ fontSize: 11 }}>
          Commands always request permission. Long-lived servers and browser UIs are not launched automatically.
        </p>
      </section>

      <section>
        <h2>Audit</h2>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={settings["aiCodingOS.audit.log"]}
            onChange={(e) => update("aiCodingOS.audit.log", e.target.checked)}
          />
          Write audit log to .ai-coding/audit.log
        </label>
      </section>

      <section className="row">
        <button onClick={save}>Save settings</button>
        <button onClick={reset}>Reset to defaults</button>
        {saved && <span className="muted" style={{ alignSelf: "center" }}>✓ Saved</span>}
      </section>
      <p className="muted" style={{ fontSize: 11 }}>
        Settings are written to VS Code's workspace settings. Some changes (like indexing debounce) take effect immediately; others require a re-index or extension reload.
      </p>
    </div>
  );
}
