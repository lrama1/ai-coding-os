import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import { StepText } from "../components/StepText";
import { QuestionCard } from "../components/QuestionCard";
import type { HostMessage, WebviewMessage, IndexStatus, CatalogAgentDefinition, CatalogAgentId, ContextProfile, FileCreation, DiffEntry, TaskGraph, ChatSession, SessionSummary, AgentQuestion } from "../../../shared/types";

interface HistoryEntry {
  id: string;
  prompt: string;
  agentId: string;
  timestamp: number;
  status: "running" | "done" | "error";
  result?: string;
  files?: FileCreation[];
  diffs?: DiffEntry[];
  taskGraph?: TaskGraph;
  error?: string;
  summary?: string;
  nextSteps?: string[];
}

function newSessionId(): string {
  return typeof crypto.randomUUID === "function"
    ? `session-${crypto.randomUUID()}`
    : `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function MainView() {
  const vscode = useVsCodeApi();
  const [prompt, setPrompt] = React.useState("");
  const [status, setStatus] = React.useState<IndexStatus | undefined>();
  const [roles, setRoles] = React.useState<CatalogAgentDefinition[]>([]);
  const [profiles, setProfiles] = React.useState<ContextProfile[]>([]);
  const [selectedAgent, setSelectedAgent] = React.useState<CatalogAgentId>("auto");
  const [selectedProfile, setSelectedProfile] = React.useState<string>("");
  const [progress, setProgress] = React.useState<string>("");
  const [history, setHistory] = React.useState<HistoryEntry[]>([]);
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  const [showSessions, setShowSessions] = React.useState(false);
  const [questions, setQuestions] = React.useState<AgentQuestion[]>([]);
  const currentRunId = React.useRef<string | undefined>();
  // The conversation's identity, stable across turns and restarts.
  const sessionId = React.useRef<string>(newSessionId());
  const sessionCreatedAt = React.useRef<number>(Date.now());
  // A restore must not immediately re-save what it just loaded, and the
  // first render must not persist an empty session over a real one.
  const suppressSave = React.useRef(true);

  React.useEffect(() => {
    vscode?.postMessage({ type: "webview-ready" });
    vscode?.postMessage({ type: "request-index-status" });
    vscode?.postMessage({ type: "request-agents" });
    vscode?.postMessage({ type: "request-roles" });
    vscode?.postMessage({ type: "request-context-profiles" });
    vscode?.postMessage({ type: "request-sessions" });
  }, [vscode]);

  /**
   * Persist the transcript host-side after every change. The webview is the
   * source of truth for the conversation; the host just stores what it is
   * told, which avoids reconciling per-turn deltas against React state.
   */
  React.useEffect(() => {
    if (suppressSave.current) {
      suppressSave.current = false;
      return;
    }
    if (history.length === 0) return;
    const session: ChatSession = {
      id: sessionId.current,
      title: "",
      createdAt: sessionCreatedAt.current,
      updatedAt: Date.now(),
      turns: history.map((h) => ({
        id: h.id,
        prompt: h.prompt,
        agentId: h.agentId,
        timestamp: h.timestamp,
        status: h.status,
        result: h.result,
        summary: h.summary,
        nextSteps: h.nextSteps,
        error: h.error,
      })),
    };
    vscode?.postMessage({ type: "save-session", session });
  }, [history, vscode]);

  /**
   * Forward a log line to the host, which appends it to the VS Code
   * Output channel ("AI Coding OS"). Logs no longer accumulate in the
   * webview — they live in the standard Output panel alongside
   * Problems, Terminal, etc.
   */
  function addLog(line: string) {
    vscode?.postMessage({ type: "log-line", line });
  }

  useHostMessages<HostMessage>((msg) => {
    switch (msg.type) {
      case "index-status":
        setStatus(msg.status);
        addLog(`Index status: ${msg.status.state} — ${msg.status.filesIndexed} files — ${msg.status.message ?? ""}`);
        break;
      case "agents":
        addLog(`Loaded ${msg.agents.length} internal workers`);
        break;
      case "roles":
        setRoles(msg.roles);
        addLog(`Loaded ${msg.roles.length} roles`);
        break;
      case "context-profiles":
        setProfiles(msg.profiles);
        addLog(`Loaded ${msg.profiles.length} context profiles`);
        break;
      case "prompt-progress":
        if (msg.runId && msg.runId !== currentRunId.current) break;
        setProgress(`${msg.phase}: ${msg.message}`);
        addLog(`Progress: ${msg.phase} — ${msg.message}`);
        break;
      case "audit-entry":
        // The host already appends every audit entry to the Output channel
        // before broadcasting it here. Forwarding it back with addLog wrote
        // each line to that same channel a second time.
        break;
      case "prompt-result": {
        const resultRunId = msg.runId ?? currentRunId.current;
        setProgress("");
        addLog(`Result received (${msg.result.length} chars${msg.diffs ? `, ${msg.diffs.length} diffs` : ""}${msg.files ? `, ${msg.files.length} files` : ""})`);
        if (resultRunId) {
          const { summary, nextSteps } = buildSummary(msg.result, msg.files, msg.diffs, msg.taskGraph);
          setHistory((prev) =>
            prev.map((h) =>
              h.id === resultRunId
                ? {
                    ...h,
                    status: "done" as const,
                    result: msg.result,
                    files: msg.files,
                    diffs: msg.diffs,
                    taskGraph: msg.taskGraph,
                    summary,
                    nextSteps,
                  }
                : h
            )
          );
        }
        // Clear the prompt textarea after a successful run
        setPrompt("");
        if (resultRunId === currentRunId.current) currentRunId.current = undefined;
        break;
      }
      case "error": {
        const errorRunId = msg.runId ?? currentRunId.current;
        setProgress("");
        addLog(`ERROR: ${msg.message}`);
        if (errorRunId) {
          setHistory((prev) =>
            prev.map((h) =>
              h.id === errorRunId
                ? { ...h, status: "error" as const, error: msg.message }
                : h
            )
          );
        }
        if (errorRunId === currentRunId.current) currentRunId.current = undefined;
        break;
      }
      case "sessions": {
        setSessions(msg.sessions);
        break;
      }
      case "pending-questions": {
        setQuestions(msg.questions);
        for (const q of msg.questions) addLog(`Question from ${q.askedBy}: ${q.question}`);
        break;
      }
      case "session-restored": {
        // Replacing the transcript must not echo straight back as a save.
        suppressSave.current = true;
        sessionId.current = msg.session.id;
        sessionCreatedAt.current = msg.session.createdAt;
        setHistory(
          msg.session.turns.map((t) => ({
            id: t.id,
            prompt: t.prompt,
            agentId: t.agentId,
            timestamp: t.timestamp,
            status: t.status,
            result: t.result,
            summary: t.summary,
            nextSteps: t.nextSteps,
            error: t.error,
          }))
        );
        setProgress("");
        setShowSessions(false);
        addLog(`Restored conversation "${msg.session.title}" (${msg.session.turns.length} turn(s)).`);
        break;
      }
      case "info": {
        addLog(msg.message);
        break;
      }
    }
  });

  function run() {
    if (!prompt.trim()) return;
    const runId = typeof crypto.randomUUID === "function"
      ? `run-${crypto.randomUUID()}`
      : `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    currentRunId.current = runId;
    setProgress("Dispatching…");
    addLog(`Running prompt with agent "${selectedAgent}": ${prompt.slice(0, 200)}${prompt.length > 200 ? "…" : ""}`);
    // Add to history immediately as "running"
    const entry: HistoryEntry = {
      id: runId,
      prompt,
      agentId: selectedAgent,
      timestamp: Date.now(),
      status: "running",
    };
    setHistory((prev) => [...prev, entry]);
    // Build conversation history from previous completed entries
    // (last 6 turns) so the agent has context from prior turns
    const conversationHistory = history
      .filter((h) => h.status === "done" && h.result)
      .slice(-6)
      .flatMap((h) => [
        { role: "user" as const, content: h.prompt, timestamp: h.timestamp },
        { role: "assistant" as const, content: h.result ?? "", agentId: h.agentId, timestamp: h.timestamp },
      ]);
    const msg: WebviewMessage = {
      type: "run-prompt",
      runId,
      prompt,
      agentId: selectedAgent,
      contextProfileId: selectedProfile || undefined,
      conversationHistory,
    };
    vscode?.postMessage(msg);
  }

  /**
   * Start a fresh conversation. The previous one stays on disk (reachable
   * from the History picker) — "Clear" used to destroy it outright, which
   * is the wrong default now that transcripts are durable.
   */
  function startNewSession() {
    suppressSave.current = true;
    sessionId.current = newSessionId();
    sessionCreatedAt.current = Date.now();
    setHistory([]);
    setProgress("");
    setShowSessions(false);
    vscode?.postMessage({ type: "request-sessions" });
  }

  function loadSession(id: string) {
    vscode?.postMessage({ type: "load-session", sessionId: id });
  }

  function deleteSession(id: string) {
    vscode?.postMessage({ type: "delete-session", sessionId: id });
    if (id === sessionId.current) startNewSession();
  }

  function cancelRun() {
    const runId = currentRunId.current;
    if (!runId || !progress) return;
    setProgress("Cancelling…");
    addLog(`Cancellation requested for ${runId}.`);
    vscode?.postMessage({ type: "cancel-run", runId });
  }

  return (
    <div className="app">
      <header className="header">
        <h1>AI Coding OS</h1>
        <div className="status">
          {status ? (
            <>
              <span className={`badge badge-${status.state}`}>{status.state}</span>
              <span>{status.filesIndexed} files</span>
              {status.message && <span className="muted">· {status.message}</span>}
            </>
          ) : (
            <span className="muted">loading…</span>
          )}
        </div>
      </header>

      {/* Session controls — conversations persist across restarts */}
      <section className="row" style={{ gap: 6, alignItems: "center" }}>
        <button
          onClick={startNewSession}
          className="log-btn"
          title="Start a new conversation (the current one is kept in History)"
          disabled={!!progress}
        >
          + New Chat
        </button>
        <button
          onClick={() => {
            setShowSessions((v) => !v);
            vscode?.postMessage({ type: "request-sessions" });
          }}
          className="log-btn"
          title="Reopen a previous conversation"
        >
          History ({sessions.length})
        </button>
      </section>

      {showSessions && (
        <section className="history">
          <div className="history-header">
            <span className="history-title">Previous conversations</span>
            <button onClick={() => setShowSessions(false)} className="log-btn" title="Close">×</button>
          </div>
          <div className="history-list">
            {sessions.length === 0 && <div className="muted" style={{ padding: 6, fontSize: 11 }}>No saved conversations yet.</div>}
            {sessions.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  gap: 6,
                  alignItems: "center",
                  padding: "4px 6px",
                  borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
                  background: s.id === sessionId.current ? "var(--vscode-list-activeSelectionBackground, #04395e)" : undefined,
                }}
              >
                <button
                  onClick={() => loadSession(s.id)}
                  className="log-btn"
                  style={{ flex: 1, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={`${s.turnCount} turn(s) · ${new Date(s.updatedAt).toLocaleString()}`}
                >
                  {s.title || "Untitled"}
                </button>
                <span className="muted" style={{ fontSize: 10, flexShrink: 0 }}>{s.turnCount}</span>
                <button
                  onClick={() => deleteSession(s.id)}
                  className="log-btn"
                  title="Delete this conversation"
                  style={{ flexShrink: 0 }}
                >
                  🗑
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Conversation history (Copilot-style) */}
      {history.length > 0 && (
        <section className="history">
          <div className="history-header">
            <span className="history-title">Conversation ({history.length})</span>
            <button onClick={startNewSession} className="log-btn" title="Start a new conversation" disabled={!!progress}>New</button>
          </div>
          <div className="history-list">
            {history.map((h) => (
              <HistoryItem
                key={h.id}
                entry={h}
                onOpenGraph={(runId) => vscode?.postMessage({ type: "open-flow-graph", runId })}
              />
            ))}
          </div>
        </section>
      )}

      {/* Outstanding agent questions — stacked, so two workers asking at
          once are both answerable, in any order. Placed directly above the
          prompt box: the eye already goes there, and answering is the same
          gesture as typing. */}
      {questions.length > 0 && (
        <section style={{ marginBottom: 10 }}>
          {questions.length > 1 && (
            <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
              {questions.length} agents are waiting on you
            </div>
          )}
          {questions.map((q) => (
            <QuestionCard
              key={q.id}
              question={q}
              onAnswer={(value) => vscode?.postMessage({ type: "answer-question", questionId: q.id, value })}
              onDefer={() => vscode?.postMessage({ type: "defer-question", questionId: q.id })}
            />
          ))}
        </section>
      )}

      {/* Prompt input */}
      <section className="row">
        <label>
          Agent
          <select value={selectedAgent} onChange={(e) => setSelectedAgent(e.target.value as CatalogAgentId)}>
            {roles.map((role) => (
              <option key={role.id} value={role.id} title={role.description}>
                {role.displayName}
              </option>
            ))}
          </select>
        </label>
        <label>
          Context
          <select value={selectedProfile} onChange={(e) => setSelectedProfile(e.target.value)}>
            <option value="">(default)</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      </section>

      <section className="prompt">
        <textarea
          placeholder="Describe what you want the agents to do…"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              run();
            }
          }}
          rows={4}
        />
        <div className="prompt-actions">
          <span className="muted" style={{ fontSize: 10 }}>Ctrl+Enter to run</span>
          {progress && (
            <button
              onClick={cancelRun}
              style={{ background: "var(--vscode-testing-iconFailed, #d73a49)", color: "#fff", fontWeight: 700 }}
              title="Stop the current AI Coding OS run"
            >
              ■ Cancel Run
            </button>
          )}
          <button onClick={run} disabled={!prompt.trim() || !!progress}>
            {progress ? "Running…" : "Run"}
          </button>
        </div>
      </section>

      {progress && <div className="progress">{progress}</div>}

      {/* Log lives in the VS Code Output panel now — show a button to
          jump to it instead of an inline collapsible panel. */}
      <section className="log-link">
        <button
          onClick={() => vscode?.postMessage({ type: "show-log" })}
          className="log-btn"
          title="Open the AI Coding OS log in the VS Code Output panel"
        >
          Show Log in Output
        </button>
      </section>
    </div>
  );
}

/** Render a single history entry (prompt + result + summary + next steps). */
function HistoryItem({ entry, onOpenGraph }: { entry: HistoryEntry; onOpenGraph: (runId: string) => void }) {
  const [expanded, setExpanded] = React.useState(false);
  const time = new Date(entry.timestamp).toLocaleTimeString();
  const agentName = entry.agentId.charAt(0).toUpperCase() + entry.agentId.slice(1);

  return (
    <div className={`history-item history-item-${entry.status}`}>
      <div className="history-item-header" onClick={() => setExpanded(!expanded)}>
        <span className="history-item-prompt">{entry.prompt.slice(0, 120)}{entry.prompt.length > 120 ? "…" : ""}</span>
        <span className="history-item-meta">
          <button
            className="history-graph-link"
            title="Open this conversation's Flow Graph"
            onClick={(event) => {
              event.stopPropagation();
              onOpenGraph(entry.id);
            }}
          >
            Flow Graph
          </button>
          <span className="muted">{agentName}</span>
          <span className="muted">{time}</span>
          <span className={`badge badge-${entry.status === "running" ? "indexing" : entry.status === "error" ? "error" : "ready"}`}>
            {entry.status}
          </span>
        </span>
      </div>
      {expanded && (
        <div className="history-item-body">
          <div className="history-section">
            <strong>Prompt</strong>
            <pre className="history-prompt">{entry.prompt}</pre>
          </div>
          {entry.error && (
            <div className="history-section error">{entry.error}</div>
          )}
          {entry.summary && (
            <div className="history-section">
              <strong>Summary</strong>
              <pre className="history-result">{entry.summary}</pre>
            </div>
          )}
          {entry.nextSteps && entry.nextSteps.length > 0 && (
            <div className="history-section">
              <strong>Next steps</strong>
              <ul className="next-steps">
                {entry.nextSteps.map((s, i) => (
                  <li key={i}><StepText text={s} /></li>
                ))}
              </ul>
            </div>
          )}
          {entry.files && entry.files.length > 0 && (
            <div className="history-section">
              <strong>Files ({entry.files.length})</strong>
              <ul className="diff-list">
                {entry.files.map((f, i) => (
                  <li key={i} className="diff-item">
                    <strong>{f.path}</strong>
                    <div className="diff-stats">{f.content.length} bytes{f.overwrite ? " · overwrite" : " · new"}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {entry.diffs && entry.diffs.length > 0 && (
            <div className="history-section">
              <strong>Proposed changes ({entry.diffs!.length} file{entry.diffs!.length !== 1 ? "s" : ""})</strong>
              <ul className="diff-list">
                {entry.diffs!.map((d, i) => (
                  <li key={i} className="diff-item">
                    <strong>{d.filePath}</strong>
                    <div className="diff-stats">
                      {d.before.length === 0 ? "new file" : "modified"} · {d.after.length} bytes
                    </div>
                  </li>
                ))}
              </ul>
              <p className="muted" style={{ margin: "4px 0 0", fontSize: 11 }}>
                Approval is handled by the VS Code confirmation dialog.
              </p>
            </div>
          )}
          {entry.result && (
            <div className="history-section">
              <strong>Full result</strong>
              <pre className="history-result">{entry.result}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Build a user-facing summary and next-steps list from the result.
 * The summary is a short version of the result; next steps are actionable
 * instructions derived from what happened (files created, diffs proposed, etc.).
 */
function buildSummary(
  result: string,
  files?: FileCreation[],
  _diffs?: DiffEntry[],
  taskGraph?: TaskGraph
): { summary: string; nextSteps: string[] } {
  const nextSteps: string[] = [];
  const lines: string[] = [];

  // Extract key sections from the result
  const projectLocationMatch = result.match(/## Project location\nFiles were written to: `([^`]+)`/);
  const failedNodesMatch = result.match(/## (?:Failed|Unsuccessful) nodes\n([\s\S]*?)(?=\n##|\n$|$)/);
  const proposedChangesMatch = result.match(/## Proposed changes \((\d+) files/);
  const appliedChangesMatch = result.match(/## Applied changes \((\d+) files/);
  const noChangesMatch = result.match(/## No file changes proposed/);
  const developerNextStepsMatch = result.match(/## Developer next steps\n([\s\S]*?)(?=\n##|\n$|$)/);

  if (projectLocationMatch) {
    lines.push(`✅ Project created at: ${projectLocationMatch[1]}`);
    nextSteps.push(`Open the project folder: ${projectLocationMatch[1]}`);
    nextSteps.push("Run `npm install` in the project root and sub-packages");
    nextSteps.push("Review the generated files and adjust as needed");
  }

  if (files && files.length > 0) {
    lines.push(`📁 ${files.length} file(s) created`);
  }

  if (appliedChangesMatch) {
    const count = appliedChangesMatch[1];
    lines.push(`✅ ${count} file change(s) applied to disk`);
    nextSteps.push("Review the changes in the affected files");
  }

  if (proposedChangesMatch) {
    const count = proposedChangesMatch[1];
    lines.push(`📝 ${count} file change(s) proposed — awaiting approval`);
    nextSteps.push("Review the proposed files here, then use the VS Code approval dialog to approve or reject the changes");
  }

  if (noChangesMatch && !failedNodesMatch) {
    lines.push("ℹ️ No file changes were proposed");
    nextSteps.push("Try refining your prompt with more specific instructions");
  }

  if (failedNodesMatch) {
    lines.push(`⚠️ Some agent nodes failed — see full result for details`);
    nextSteps.push("Check the log panel for error details");
    nextSteps.push("Copy the log and report the issue if needed");
  }

  if (developerNextStepsMatch) {
    // Steps are "- " items whose continuation lines (fenced command blocks)
    // are indented. Split on item starts, not on every newline — a naive
    // line split would turn each command inside a fence into its own step.
    const block = developerNextStepsMatch[1];
    const items: string[] = [];
    for (const line of block.split("\n")) {
      if (/^[-*]\s/.test(line)) {
        items.push(line.replace(/^[-*]\s*/, ""));
      } else if (items.length > 0 && line.startsWith("  ")) {
        items[items.length - 1] += "\n" + line.slice(2);
      } else if (items.length > 0 && line.trim() !== "") {
        items[items.length - 1] += "\n" + line;
      }
    }
    nextSteps.push(...items.map((s) => s.trim()).filter(Boolean));
  }

  if (taskGraph && taskGraph.nodes.length > 0) {
    const done = taskGraph.nodes.filter((n) => n.status === "done").length;
    const failed = taskGraph.nodes.filter((n) => n.status === "failed").length;
    const skipped = taskGraph.nodes.filter((n) => n.status === "skipped").length;
    lines.push(`🔧 Task graph: ${done} completed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`);
  }

  if (nextSteps.length === 0) {
    nextSteps.push("Review the full result below");
  }

  return {
    summary: lines.join("\n"),
    nextSteps,
  };
}
