import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import {
  ProjectSetupPrefill,
  TargetWarning,
  canSubmit,
  composeTargetPath,
  describeNameProblem,
  validateProjectName,
} from "../../projectSetupModel";
import type { ProjectDecision } from "../../../orchestration/projectDecisions";

type HostMsg =
  | { type: "setup-prefill"; prefill: ProjectSetupPrefill }
  | { type: "setup-parent-picked"; parentDir: string }
  | { type: "setup-target-status"; targetDir: string; warnings: TargetWarning[] };

/**
 * The new-project form. Replaces two stacked VS Code quick inputs that were
 * easy to miss, showed no resulting path, and never warned about writing
 * into an existing folder.
 */
export function ProjectSetupView() {
  const vscode = useVsCodeApi();
  const [name, setName] = React.useState("");
  const [parentDir, setParentDir] = React.useState("");
  const [requirements, setRequirements] = React.useState("");
  const [prompt, setPrompt] = React.useState("");
  const [warnings, setWarnings] = React.useState<TargetWarning[]>([]);
  const [decisions, setDecisions] = React.useState<ProjectDecision[]>([]);
  const [answers, setAnswers] = React.useState<Record<string, string>>({});
  const nameRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    vscode?.postMessage({ type: "setup-ready" });
  }, [vscode]);

  useHostMessages<HostMsg>((msg) => {
    switch (msg.type) {
      case "setup-prefill":
        setName(msg.prefill.name);
        setParentDir(msg.prefill.parentDir);
        setPrompt(msg.prefill.prompt);
        setDecisions(msg.prefill.decisions ?? []);
        // Pre-select each decision's recommended option, so submitting the
        // form unchanged is a deliberate, sensible choice rather than a gap.
        setAnswers(
          Object.fromEntries(
            (msg.prefill.decisions ?? []).map((d) => [
              d.id,
              d.choices.find((c) => c.recommended)?.value ?? d.defaultAnswer,
            ])
          )
        );
        // Select the inferred name so typing over it is one keystroke.
        window.setTimeout(() => nameRef.current?.select(), 50);
        break;
      case "setup-parent-picked":
        setParentDir(msg.parentDir);
        break;
      case "setup-target-status":
        setWarnings(msg.warnings);
        break;
    }
  });

  // Ask the host to check the path whenever it changes — only the host can
  // touch the filesystem.
  React.useEffect(() => {
    if (!parentDir) return;
    const timer = window.setTimeout(() => {
      vscode?.postMessage({ type: "setup-inspect", name, parentDir });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [name, parentDir, vscode]);

  const nameProblem = validateProjectName(name);
  const targetPath = composeTargetPath(parentDir, name);
  const ready = canSubmit(name, warnings);

  const submit = () => {
    if (!ready) return;
    vscode?.postMessage({
      type: "setup-submit",
      name,
      parentDir,
      additionalRequirements: requirements,
      decisions: answers,
    });
  };

  return (
    <div className="app" style={{ maxWidth: 720, margin: "0 auto", padding: "18px 20px" }}>
      <header className="header" style={{ display: "block", marginBottom: 14 }}>
        <h1 style={{ marginBottom: 4 }}>Create a new project</h1>
        <div className="muted" style={{ fontSize: 12 }}>
          AI Coding OS will generate the project here, then verify that it builds and runs.
        </div>
      </header>

      {prompt && (
        <section style={{ marginBottom: 16 }}>
          <label style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>Your request</label>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 3,
              background: "var(--vscode-textCodeBlock-background, #0d1117)",
              border: "1px solid var(--vscode-panel-border, #30363d)",
              fontSize: 12,
              maxHeight: 120,
              overflow: "auto",
              whiteSpace: "pre-wrap",
            }}
          >
            {prompt}
          </div>
        </section>
      )}

      <section style={{ marginBottom: 14 }}>
        <label htmlFor="project-name" style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
          Project folder name
        </label>
        <input
          id="project-name"
          ref={nameRef}
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          placeholder="my-full-stack-app"
          style={{ width: "100%", padding: "6px 8px", fontSize: 13 }}
        />
        {nameProblem && (
          <div style={{ color: "var(--vscode-editorError-foreground, #f85149)", fontSize: 11, marginTop: 4 }}>
            {describeNameProblem(nameProblem)}
          </div>
        )}
      </section>

      <section style={{ marginBottom: 14 }}>
        <label htmlFor="project-parent" style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
          Location
        </label>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            id="project-parent"
            value={parentDir}
            onChange={(e) => setParentDir(e.target.value)}
            placeholder="Parent folder"
            style={{ flex: 1, padding: "6px 8px", fontSize: 13 }}
          />
          <button onClick={() => vscode?.postMessage({ type: "setup-browse", parentDir })} title="Browse for a folder">
            Browse…
          </button>
        </div>
      </section>

      <section style={{ marginBottom: 14 }}>
        <label style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>Will be created at</label>
        <code
          style={{
            display: "block",
            padding: "8px 10px",
            borderRadius: 3,
            background: "var(--vscode-textCodeBlock-background, #0d1117)",
            border: "1px solid var(--vscode-panel-border, #30363d)",
            fontSize: 12,
            wordBreak: "break-all",
          }}
        >
          {targetPath || "—"}
        </code>
        {warnings.map((w, i) => (
          <div
            key={i}
            style={{
              marginTop: 6,
              padding: "6px 8px",
              borderRadius: 3,
              fontSize: 11,
              background: w.level === "error" ? "rgba(215,58,73,0.12)" : "rgba(240,160,32,0.12)",
              border: `1px solid ${w.level === "error" ? "#d73a49" : "#f0a020"}`,
              color: w.level === "error" ? "#ffb4b4" : "#ffd79a",
            }}
          >
            {w.level === "error" ? "⛔ " : "⚠ "}
            {w.message}
          </div>
        ))}
      </section>

      {decisions.length > 0 && (
        <section style={{ marginBottom: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 2 }}>Choices your request left open</div>
          <div className="muted" style={{ fontSize: 11, marginBottom: 8 }}>
            Settling these now means the agents will not have to stop and ask mid-run.
          </div>
          {decisions.map((decision) => (
            <div key={decision.id} style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>{decision.label}</div>
              <div className="muted" style={{ fontSize: 10, marginBottom: 4 }}>{decision.detail}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {decision.choices.map((choice) => {
                  const selected = answers[decision.id] === choice.value;
                  return (
                    <label
                      key={choice.value}
                      title={choice.detail}
                      style={{
                        display: "flex",
                        gap: 5,
                        alignItems: "center",
                        padding: "4px 8px",
                        borderRadius: 3,
                        fontSize: 12,
                        cursor: "pointer",
                        border: `1px solid ${selected ? "var(--vscode-focusBorder, #007fd4)" : "var(--vscode-panel-border, #30363d)"}`,
                        background: selected ? "var(--vscode-list-activeSelectionBackground, #04395e)" : "transparent",
                      }}
                    >
                      <input
                        type="radio"
                        name={`decision-${decision.id}`}
                        checked={selected}
                        onChange={() => setAnswers((prev) => ({ ...prev, [decision.id]: choice.value }))}
                      />
                      <span>
                        {choice.label}
                        {choice.recommended && <span style={{ color: "#2ea043", fontSize: 9, marginLeft: 4 }}>rec</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </section>
      )}

      <section style={{ marginBottom: 18 }}>
        <label htmlFor="project-extra" style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
          Anything else the agents should know? <span className="muted" style={{ fontWeight: 400 }}>(optional)</span>
        </label>
        <textarea
          id="project-extra"
          value={requirements}
          onChange={(e) => setRequirements(e.target.value)}
          rows={4}
          placeholder={"e.g. use PostgreSQL rather than SQLite; include Docker files; target Python 3.12; no authentication needed"}
          style={{ width: "100%", padding: "6px 8px", fontSize: 12 }}
        />
        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
          Added to the request before planning — cheaper to say now than to fix afterwards.
        </div>
      </section>

      <section style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button onClick={() => vscode?.postMessage({ type: "setup-cancel" })} className="log-btn">
          Cancel
        </button>
        <button
          onClick={submit}
          disabled={!ready}
          style={{
            fontWeight: 700,
            background: ready ? "var(--vscode-button-background, #238636)" : undefined,
            color: ready ? "var(--vscode-button-foreground, #fff)" : undefined,
          }}
          title={ready ? "Start generating" : "Fix the problems above first"}
        >
          Create project →
        </button>
      </section>
    </div>
  );
}
