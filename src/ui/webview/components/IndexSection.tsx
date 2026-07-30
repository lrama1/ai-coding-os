import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, IndexStatus } from "../../../shared/types";

/**
 * Index Status section of the sidebar accordion. Replaces the native
 * IndexStatusProvider tree view: the same four status rows plus the
 * "Re-index" action that used to live in the view title bar.
 */
export function IndexSection() {
  const vscode = useVsCodeApi();
  const [status, setStatus] = React.useState<IndexStatus | undefined>();

  React.useEffect(() => {
    vscode?.postMessage({ type: "request-index-status" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "index-status") setStatus(msg.status);
  });

  if (!status) return <div className="embedded-view muted">Loading index status…</div>;

  return (
    <div className="embedded-view">
      <table className="kv-table">
        <tbody>
          <tr>
            <td className="muted">State</td>
            <td><span className={`badge badge-${status.state}`}>{status.state}</span></td>
          </tr>
          <tr>
            <td className="muted">Files</td>
            <td>{status.filesIndexed}</td>
          </tr>
          <tr>
            <td className="muted">Projects</td>
            <td>{status.projects.join(", ") || "(none)"}</td>
          </tr>
          <tr>
            <td className="muted">Updated</td>
            <td>{status.lastUpdated ? new Date(status.lastUpdated).toLocaleTimeString() : "—"}</td>
          </tr>
          {status.message && (
            <tr>
              <td className="muted">Note</td>
              <td>{status.message}</td>
            </tr>
          )}
        </tbody>
      </table>
      <button
        onClick={() => vscode?.postMessage({ type: "reindex" })}
        disabled={status.state === "indexing"}
        title="Rebuild the AST/symbol/embeddings index for all workspace folders"
      >
        {status.state === "indexing" ? "Indexing…" : "Re-index Workspace"}
      </button>
    </div>
  );
}
