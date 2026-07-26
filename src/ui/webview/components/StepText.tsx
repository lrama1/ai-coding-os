import * as React from "react";

/**
 * StepText — render a next-step string with its markdown code intact.
 *
 * Steps produced by the host carry commands as markdown (`inline code` and
 * ```fenced blocks```). The panels used to drop them into plain <li> text,
 * so "Run npm install." read as a sentence with the command buried in it.
 * This renders the code parts as actual code — fenced blocks become styled
 * <pre> blocks with a copy button, inline code becomes <code> — without
 * pulling in a markdown library for two constructs.
 */

const codeStyle: React.CSSProperties = {
  fontFamily: "var(--vscode-editor-font-family, monospace)",
  background: "var(--vscode-textCodeBlock-background, #0d1117)",
  borderRadius: 3,
  padding: "1px 4px",
  fontSize: "0.95em",
};

const blockStyle: React.CSSProperties = {
  fontFamily: "var(--vscode-editor-font-family, monospace)",
  background: "var(--vscode-textCodeBlock-background, #0d1117)",
  border: "1px solid var(--vscode-panel-border, #30363d)",
  borderRadius: 4,
  padding: "6px 8px",
  margin: "4px 0 2px",
  whiteSpace: "pre",
  overflowX: "auto",
  fontSize: "0.95em",
  position: "relative",
};

/** Inline segments: text and `code` spans. */
function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const parts = text.split(/(`[^`]+`)/);
  parts.forEach((part, i) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      out.push(
        <code key={i} style={codeStyle}>
          {part.slice(1, -1)}
        </code>
      );
    } else if (part !== "") {
      out.push(<React.Fragment key={i}>{part}</React.Fragment>);
    }
  });
  return out;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <button
      title="Copy commands"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      style={{
        position: "absolute",
        top: 4,
        right: 4,
        padding: "0 6px",
        fontSize: 10,
        cursor: "pointer",
        opacity: 0.8,
      }}
    >
      {copied ? "✓ copied" : "copy"}
    </button>
  );
}

export function StepText({ text }: { text: string }) {
  // Split into prose and fenced blocks. A fence is ```lang?\n...\n```.
  const segments = text.split(/```(?:[a-z]*)\n([\s\S]*?)```/g);
  return (
    <>
      {segments.map((segment, i) =>
        i % 2 === 1 ? (
          <pre key={i} style={blockStyle}>
            <CopyButton text={segment.trimEnd()} />
            {segment.trimEnd()}
          </pre>
        ) : segment.trim() !== "" ? (
          <span key={i}>{renderInline(segment.replace(/\n+$/, ""))}</span>
        ) : null
      )}
    </>
  );
}
