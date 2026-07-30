import * as React from "react";
import type { AgentQuestion } from "../../../shared/types";

/**
 * One agent's follow-up question, rendered inline in the conversation.
 *
 * Cards rather than modals, because parallel workers can ask at the same
 * moment: cards stack and stay answerable in any order, while a modal hides
 * the second question behind the first, steals focus, and loses the answer
 * if dismissed.
 *
 * "Let the agent decide" is always present — a question must never be a dead
 * end, and the agent always carries a default it can proceed with.
 */
export function QuestionCard({
  question,
  onAnswer,
  onDefer,
}: {
  question: AgentQuestion;
  onAnswer: (value: string) => void;
  onDefer: () => void;
}) {
  const recommended = question.choices.find((c) => c.recommended);
  const [selected, setSelected] = React.useState<string>(recommended?.value ?? question.choices[0]?.value ?? "");
  const [freeform, setFreeform] = React.useState("");
  const [submitted, setSubmitted] = React.useState(false);
  const [now, setNow] = React.useState(Date.now());

  // Keep the countdown honest — the agent really will proceed on its own.
  React.useEffect(() => {
    if (!question.expiresAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [question.expiresAt]);

  const value = freeform.trim() || selected;
  const canSubmit = !submitted && value.length > 0;
  const secondsLeft = question.expiresAt ? Math.max(0, Math.round((question.expiresAt - now) / 1000)) : undefined;

  const submit = () => {
    if (!canSubmit) return;
    setSubmitted(true);
    onAnswer(value);
  };

  return (
    <div
      style={{
        border: "1px solid var(--vscode-focusBorder, #007fd4)",
        borderLeftWidth: 3,
        borderRadius: 4,
        padding: "10px 12px",
        marginBottom: 8,
        background: "var(--vscode-editorWidget-background, #161b22)",
        opacity: submitted ? 0.6 : 1,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <strong style={{ fontSize: 12 }}>{question.askedBy} needs a decision</strong>
        {secondsLeft !== undefined && (
          <span className="muted" style={{ fontSize: 10, flexShrink: 0 }} title="The agent proceeds with its default when this runs out">
            ⏱ {formatCountdown(secondsLeft)}
          </span>
        )}
      </div>

      <div style={{ marginTop: 6, fontSize: 13 }}>{question.question}</div>
      {question.detail && (
        <div className="muted" style={{ marginTop: 4, fontSize: 11 }}>{question.detail}</div>
      )}

      {question.choices.length > 0 && (
        <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
          {question.choices.map((choice) => (
            <label
              key={choice.value}
              style={{
                display: "flex",
                gap: 6,
                alignItems: "flex-start",
                padding: "4px 6px",
                borderRadius: 3,
                cursor: submitted ? "default" : "pointer",
                background:
                  selected === choice.value && !freeform.trim()
                    ? "var(--vscode-list-activeSelectionBackground, #04395e)"
                    : "transparent",
              }}
            >
              <input
                type="radio"
                name={`q-${question.id}`}
                checked={selected === choice.value && !freeform.trim()}
                disabled={submitted}
                onChange={() => {
                  setSelected(choice.value);
                  setFreeform("");
                }}
                style={{ marginTop: 2 }}
              />
              <span style={{ fontSize: 12 }}>
                {choice.label}
                {choice.recommended && (
                  <span style={{ color: "#2ea043", fontSize: 10, marginLeft: 6 }}>recommended</span>
                )}
                {choice.detail && (
                  <span className="muted" style={{ display: "block", fontSize: 10 }}>{choice.detail}</span>
                )}
              </span>
            </label>
          ))}
        </div>
      )}

      {question.allowFreeform && (
        <input
          value={freeform}
          disabled={submitted}
          onChange={(e) => setFreeform(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          placeholder={question.choices.length > 0 ? "…or type your own answer" : "Your answer"}
          style={{ width: "100%", marginTop: 8, padding: "4px 6px", fontSize: 12 }}
        />
      )}

      <div style={{ display: "flex", gap: 6, marginTop: 10, alignItems: "center" }}>
        <button onClick={submit} disabled={!canSubmit} style={{ fontWeight: 600 }}>
          {submitted ? "Sent" : "Submit"}
        </button>
        <button
          onClick={() => {
            setSubmitted(true);
            onDefer();
          }}
          disabled={submitted}
          className="log-btn"
          title={question.defaultAnswer ? `The agent will use: ${question.defaultAnswer}` : "The agent will choose"}
        >
          Let the agent decide
        </button>
        {question.defaultAnswer && !submitted && (
          <span className="muted" style={{ fontSize: 10 }}>default: {question.defaultAnswer}</span>
        )}
      </div>
    </div>
  );
}

function formatCountdown(seconds: number): string {
  if (seconds <= 0) return "proceeding…";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}
