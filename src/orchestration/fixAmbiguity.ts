/**
 * Model-declared fix ambiguity.
 *
 * Some bugs have two materially different correct fixes, and picking wrong
 * wastes a whole approve→verify→heal cycle. The canonical case: a failing
 * assertion where the code might be wrong OR the test might encode the wrong
 * expectation. Choosing silently means the agent might "fix" the test to
 * match broken behaviour.
 *
 * The decision of WHETHER a fix is ambiguous belongs to the model, not to a
 * regex over the diagnosis: only the model has read the code. So the
 * debugger is asked to append an optional block, and this module parses it.
 * No block (the normal case) means no question — a diagnosis with one
 * obvious fix must never cost the user an interruption.
 *
 * No `vscode` import — unit tested directly.
 */

export interface FixOption {
  /** Short label, e.g. "Fix the implementation". */
  label: string;
  /** What this approach actually changes. */
  detail?: string;
}

export interface FixAmbiguity {
  /** The question to put to the user. */
  question: string;
  options: FixOption[];
  /** The option the model would take unprompted; always one of `options`. */
  recommended: string;
}

/** Appended to the debugger's system prompt when it is allowed to ask. */
export const AMBIGUITY_PROTOCOL = `## When the correct fix is genuinely ambiguous

Occasionally a failure has two materially DIFFERENT correct fixes, and
choosing wrongly makes things worse — the classic case is a failing
assertion where either the implementation is wrong or the test encodes the
wrong expectation. Only in that situation, end your answer with this block:

AMBIGUOUS-FIX
QUESTION: <one sentence asking which approach to take>
OPTION: <short label> | <what this changes>
OPTION: <short label> | <what this changes>
RECOMMENDED: <the exact label of the option you would choose>
END-AMBIGUOUS-FIX

Rules:
- Omit the block entirely when one fix is clearly correct. That is the normal
  case, and a needless question wastes the user's attention.
- Never use it to ask permission, to confirm your analysis, or to ask what
  the user wants built. It is only for a genuine fork in HOW to fix.
- Give 2 or 3 options, each a real, complete approach.
- RECOMMENDED must match one OPTION label exactly; you proceed with it if
  nobody answers.`;

const START = /^\s*AMBIGUOUS-FIX\s*$/im;

/**
 * Parse the ambiguity block, or undefined when absent or malformed.
 *
 * Malformed is treated exactly like absent: a broken block must degrade to
 * "no question", never to an error that costs the diagnosis.
 */
export function parseFixAmbiguity(text: string): FixAmbiguity | undefined {
  if (!START.test(text)) return undefined;
  const lines = text.split(/\r?\n/);
  const startIndex = lines.findIndex((l) => /^\s*AMBIGUOUS-FIX\s*$/i.test(l));
  if (startIndex < 0) return undefined;

  let question = "";
  let recommended = "";
  const options: FixOption[] = [];
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (/^END-AMBIGUOUS-FIX$/i.test(line)) break;
    const q = line.match(/^QUESTION:\s*(.+)$/i);
    if (q) {
      question = q[1].trim();
      continue;
    }
    const o = line.match(/^OPTION:\s*(.+)$/i);
    if (o) {
      const [rawLabel, ...rest] = o[1].split("|");
      const label = rawLabel.trim();
      if (label) options.push({ label, detail: rest.join("|").trim() || undefined });
      continue;
    }
    const r = line.match(/^RECOMMENDED:\s*(.+)$/i);
    if (r) recommended = r[1].trim();
  }

  if (!question || options.length < 2) return undefined;
  // A recommendation that names no real option cannot be acted on; fall back
  // to the first option so there is always a usable default.
  const matched = options.find((o) => o.label.toLowerCase() === recommended.toLowerCase());
  return {
    question,
    options,
    recommended: matched?.label ?? options[0].label,
  };
}

/** Remove the block so it never reaches the user's report. */
export function stripFixAmbiguity(text: string): string {
  return text
    .replace(/^\s*AMBIGUOUS-FIX\s*$[\s\S]*?^\s*END-AMBIGUOUS-FIX\s*$/gim, "")
    // No END marker (truncated response): drop from the marker onwards.
    .replace(/^\s*AMBIGUOUS-FIX\s*$[\s\S]*/gim, "")
    .trimEnd();
}
