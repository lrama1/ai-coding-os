import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, ContextProfile, ContextTreeEntry } from "../../../shared/types";

/**
 * Context section of the sidebar accordion. Replaces the native
 * ContextTreeProvider tree view: same checkable workspace tree, same
 * profile semantics, but rendered in the webview so it can participate
 * in the exclusive accordion.
 *
 * The tree is lazy: one `request-context-tree` per expanded directory.
 * After a toggle the host broadcasts `context-tree-changed` and every
 * expanded level is re-fetched (checked state may have changed anywhere).
 */
export function ContextSection() {
  const vscode = useVsCodeApi();
  const [profiles, setProfiles] = React.useState<ContextProfile[]>([]);
  const [activeId, setActiveId] = React.useState<string>("");
  // Keyed by parentPath ("" = workspace roots).
  const [levels, setLevels] = React.useState<Record<string, ContextTreeEntry[]>>({});
  const [expanded, setExpanded] = React.useState<Set<string>>(new Set());
  // Refs so the message handler always re-requests the CURRENT expansion.
  const expandedRef = React.useRef(expanded);
  expandedRef.current = expanded;

  const requestLevel = React.useCallback(
    (parentPath?: string) => {
      vscode?.postMessage({ type: "request-context-tree", parentPath });
    },
    [vscode]
  );

  React.useEffect(() => {
    vscode?.postMessage({ type: "request-context-profiles" });
    requestLevel(undefined);
  }, [vscode, requestLevel]);

  useHostMessages<HostMessage>((msg) => {
    switch (msg.type) {
      case "context-profiles":
        setProfiles(msg.profiles);
        if (msg.activeId !== undefined) setActiveId(msg.activeId);
        break;
      case "context-tree":
        setLevels((prev) => ({ ...prev, [msg.parentPath ?? ""]: msg.entries }));
        break;
      case "context-tree-changed":
        // Checked state can change at any depth — refresh root and all
        // currently expanded levels.
        requestLevel(undefined);
        for (const p of expandedRef.current) requestLevel(p);
        break;
    }
  });

  function toggleExpand(fsPath: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(fsPath)) {
        next.delete(fsPath);
      } else {
        next.add(fsPath);
        if (!levels[fsPath]) requestLevel(fsPath);
      }
      return next;
    });
  }

  function toggleCheck(entry: ContextTreeEntry) {
    vscode?.postMessage({ type: "context-toggle", fsPath: entry.fsPath, checked: !entry.checked });
  }

  function setProfile(id: string) {
    setActiveId(id);
    vscode?.postMessage({ type: "set-active-profile", profileId: id || undefined });
  }

  function renderLevel(parentPath: string, depth: number): React.ReactNode {
    const entries = levels[parentPath];
    if (!entries) {
      return depth === 0 ? <div className="muted" style={{ padding: 4 }}>Loading…</div> : null;
    }
    if (entries.length === 0 && depth === 0) {
      return <div className="muted" style={{ padding: 4 }}>No workspace folders open.</div>;
    }
    return entries.map((e) => (
      <div key={e.fsPath}>
        <div className="ctx-row" style={{ paddingLeft: 4 + depth * 14 }} title={e.fsPath}>
          {e.isDir ? (
            <button
              className="ctx-twist"
              onClick={() => toggleExpand(e.fsPath)}
              aria-label={expanded.has(e.fsPath) ? "Collapse" : "Expand"}
            >
              {expanded.has(e.fsPath) ? "▾" : "▸"}
            </button>
          ) : (
            <span className="ctx-twist" />
          )}
          <input
            type="checkbox"
            checked={e.checked}
            onChange={() => toggleCheck(e)}
            title={e.checked ? "Exclude from context" : "Include in context"}
          />
          <span className="ctx-name">{e.isDir ? `${e.name}/` : e.name}</span>
        </div>
        {e.isDir && expanded.has(e.fsPath) && renderLevel(e.fsPath, depth + 1)}
      </div>
    ));
  }

  return (
    <div className="embedded-view">
      <div className="row" style={{ alignItems: "center", gap: 6 }}>
        <label style={{ flex: 1 }}>
          Active profile
          <select value={activeId} onChange={(e) => setProfile(e.target.value)}>
            <option value="">(default — everything)</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        <button
          className="log-btn"
          style={{ alignSelf: "flex-end" }}
          onClick={() => vscode?.postMessage({ type: "open-context-picker" })}
          title="Open the full context profile editor in an editor tab"
        >
          Edit profiles…
        </button>
      </div>
      <div className="ctx-tree">{renderLevel("", 0)}</div>
    </div>
  );
}
