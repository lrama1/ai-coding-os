import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, DetectedKey, Provider } from "../../../shared/types";

export function KeysView() {
  const vscode = useVsCodeApi();
  const [keys, setKeys] = React.useState<DetectedKey[]>([]);
  const [provider, setProvider] = React.useState<Provider>("openai");
  const [keyInput, setKeyInput] = React.useState("");
  const [validating, setValidating] = React.useState(false);
  const [validationResult, setValidationResult] = React.useState<{ ok: boolean; message: string } | null>(null);

  React.useEffect(() => {
    vscode?.postMessage({ type: "request-detected-keys" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "detected-keys") setKeys(msg.keys);
    else if (msg.type === "validate-key-result" && msg.provider === provider) {
      setValidating(false);
      setValidationResult({ ok: msg.ok, message: msg.message });
    }
  });

  function store() {
    if (!keyInput.trim()) return;
    vscode?.postMessage({ type: "store-key", provider, key: keyInput });
    setKeyInput("");
    setValidationResult(null);
  }

  function validate() {
    if (!keyInput.trim()) return;
    setValidating(true);
    setValidationResult(null);
    vscode?.postMessage({ type: "validate-key", provider, key: keyInput });
  }

  function remove(p: Provider) {
    vscode?.postMessage({ type: "remove-key", provider: p });
  }

  return (
    <div className="app">
      <h1>Key Management</h1>
      <section>
        <h2>Detected environment keys</h2>
        <table>
          <thead>
            <tr><th>Provider</th><th>Env var</th><th>Present</th><th>Stored</th><th></th></tr>
          </thead>
          <tbody>
            {keys.map((k, i) => (
              <tr key={i}>
                <td>{k.provider}</td>
                <td>{k.envVar}</td>
                <td>{k.present ? "✓" : "—"}</td>
                <td>{k.storedInSecretStorage ? "✓" : "—"}</td>
                <td>{k.storedInSecretStorage && <button onClick={() => remove(k.provider)}>Remove</button>}</td>
              </tr>
            ))}
            {keys.length === 0 && (
              <tr><td colSpan={5} className="muted">No keys detected. Run "AI Coding OS: Scan Environment for API Keys".</td></tr>
            )}
          </tbody>
        </table>
      </section>
      <section>
        <h2>Store a key</h2>
        <label>Provider
          <select value={provider} onChange={(e) => { setProvider(e.target.value as Provider); setValidationResult(null); }}>
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="openrouter">openrouter</option>
            <option value="cohere">cohere</option>
          </select>
        </label>
        <label>API key <input type="password" value={keyInput} onChange={(e) => { setKeyInput(e.target.value); setValidationResult(null); }} /></label>
        <div>
          <button onClick={validate} disabled={validating || !keyInput.trim()}>
            {validating ? "Validating…" : "Validate"}
          </button>{" "}
          <button onClick={store} disabled={!keyInput.trim()}>Store securely</button>
        </div>
        {validationResult && (
          <p className={validationResult.ok ? "" : "error"}>{validationResult.message}</p>
        )}
      </section>
    </div>
  );
}
