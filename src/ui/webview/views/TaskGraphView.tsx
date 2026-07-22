import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, TaskGraph, DiffEntry } from "../../../shared/types";

export function TaskGraphView() {
  const vscode = useVsCodeApi();
  const [graph, setGraph] = React.useState<TaskGraph | undefined>();
  const [diffs, setDiffs] = React.useState<DiffEntry[]>([]);

  React.useEffect(() => {
    vscode?.postMessage({ type: "webview-ready" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "prompt-result") {
      if (msg.taskGraph) setGraph(msg.taskGraph);
      if (msg.diffs) setDiffs(msg.diffs);
    }
  });

  function approveAll() {
    const approved = diffs.map((d) => ({ ...d, approved: true }));
    vscode?.postMessage({ type: "approve-diffs", diffs: approved, approved: true });
    setDiffs([]);
  }

  function rejectAll() {
    vscode?.postMessage({ type: "approve-diffs", diffs, approved: false });
    setDiffs([]);
  }

  function toggleDiff(idx: number) {
    const next = [...diffs];
    next[idx] = { ...next[idx], approved: !next[idx].approved };
    setDiffs(next);
  }

  return (
    <div className="app">
      <h1>Task Graph</h1>

      <section>
        <h2>Graph</h2>
        {graph && graph.nodes.length > 0 ? (
          <div className="graph">
            {graph.nodes.map((n) => (
              <div key={n.id} className={`graph-node graph-node-${n.status}`}>
                <div className="graph-node-header">
                  <strong>{n.id}</strong>
                  <span className="muted">{n.agentId}</span>
                </div>
                <div className="graph-node-status">{n.status}</div>
                {n.dependsOn && n.dependsOn.length > 0 && (
                  <div className="muted">depends: {n.dependsOn.join(", ")}</div>
                )}
                {typeof n.inputs?.prompt === "string" && (
                  <div className="graph-node-prompt">{n.inputs.prompt.slice(0, 200)}</div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="muted">No task graph yet. Run a prompt from the sidebar to see the Architect's plan.</p>
        )}
      </section>

      <section>
        <h2>Proposed changes ({diffs.length})</h2>
        {diffs.length > 0 ? (
          <>
            <div className="row">
              <button onClick={approveAll}>Approve all</button>
              <button onClick={rejectAll}>Reject all</button>
            </div>
            <ul className="diff-list">
              {diffs.map((d, i) => (
                <li key={i} className="diff-item">
                  <label>
                    <input
                      type="checkbox"
                      checked={!!d.approved}
                      onChange={() => toggleDiff(i)}
                    />
                    <strong>{d.filePath}</strong>
                  </label>
                  <div className="diff-stats">
                    {d.before.length} → {d.after.length} bytes
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted">No pending diffs.</p>
        )}
      </section>
    </div>
  );
}
