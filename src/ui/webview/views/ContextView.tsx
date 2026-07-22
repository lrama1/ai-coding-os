import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, ContextProfile } from "../../../shared/types";

export function ContextView() {
  const vscode = useVsCodeApi();
  const [profiles, setProfiles] = React.useState<ContextProfile[]>([]);
  const [name, setName] = React.useState("");
  const [included, setIncluded] = React.useState("");
  const [excluded, setExcluded] = React.useState("");

  React.useEffect(() => {
    vscode?.postMessage({ type: "request-context-profiles" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "context-profiles") setProfiles(msg.profiles);
  });

  function save() {
    if (!name.trim()) return;
    const profile: ContextProfile = {
      id: name.toLowerCase().replace(/\s+/g, "-"),
      name,
      included: included.split(",").map((s) => s.trim()).filter(Boolean),
      excluded: excluded.split(",").map((s) => s.trim()).filter(Boolean),
      agentVisibility: {},
    };
    vscode?.postMessage({ type: "save-context-profile", profile });
    setName("");
    setIncluded("");
    setExcluded("");
  }

  return (
    <div className="app">
      <h1>Context Profiles</h1>
      <section>
        <label>Name <input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Included (comma-separated paths) <input value={included} onChange={(e) => setIncluded(e.target.value)} /></label>
        <label>Excluded (comma-separated paths) <input value={excluded} onChange={(e) => setExcluded(e.target.value)} /></label>
        <button onClick={save}>Save profile</button>
      </section>
      <section>
        <h2>Saved profiles</h2>
        <ul>
          {profiles.map((p) => (
            <li key={p.id}>
              <strong>{p.name}</strong> — included: {p.included.join(", ") || "(all)"} · excluded: {p.excluded.join(", ") || "(none)"}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
