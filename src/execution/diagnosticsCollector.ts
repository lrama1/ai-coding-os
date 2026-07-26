import * as vscode from "vscode";
import { CodeDiagnostic } from "./diagnosticsReport";

/**
 * Diagnostics collection from VS Code's language servers.
 *
 * Two things make this less trivial than calling `getDiagnostics`:
 *
 *  1. A language server only analyses files it knows about. Opening the
 *     document forces TypeScript, ESLint, Pylance, etc. to look at it.
 *  2. Analysis is asynchronous and arrives after the write. Reading
 *     immediately returns the *previous* state, which is worse than useless —
 *     it reports errors we just fixed and misses the ones we just made.
 *
 * So: open the files, then wait for the diagnostic stream to go quiet.
 */

/** Wait for no diagnostic changes for this long before trusting the result. */
const QUIET_PERIOD_MS = 600;

function toSeverity(s: vscode.DiagnosticSeverity): "error" | "warning" | undefined {
  if (s === vscode.DiagnosticSeverity.Error) return "error";
  if (s === vscode.DiagnosticSeverity.Warning) return "warning";
  return undefined;
}

function toCodeString(code: vscode.Diagnostic["code"]): string | undefined {
  if (code === undefined || code === null) return undefined;
  if (typeof code === "string" || typeof code === "number") return String(code);
  if (typeof code === "object" && "value" in code) return String(code.value);
  return undefined;
}

/**
 * Resolve once the diagnostic stream has been quiet for `QUIET_PERIOD_MS`,
 * or when `timeoutMs` elapses — whichever comes first.
 */
async function waitForDiagnostics(uris: vscode.Uri[], timeoutMs: number): Promise<void> {
  const watched = new Set(uris.map((u) => u.toString()));
  return new Promise<void>((resolve) => {
    let quietTimer: NodeJS.Timeout;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      clearTimeout(deadline);
      subscription.dispose();
      resolve();
    };

    const restartQuietTimer = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finish, QUIET_PERIOD_MS);
    };

    const subscription = vscode.languages.onDidChangeDiagnostics((e) => {
      if (e.uris.some((u) => watched.has(u.toString()))) restartQuietTimer();
    });

    const deadline = setTimeout(finish, timeoutMs);
    restartQuietTimer();
  });
}

export interface CollectOptions {
  /** Give up waiting after this long. */
  timeoutMs?: number;
  /** Include warnings as well as errors. Off by default — warnings are noise. */
  includeWarnings?: boolean;
}

/**
 * Collect diagnostics for the given files.
 *
 * Returns an empty array rather than throwing: a repair pass is an
 * enhancement, and failing to read diagnostics must not fail the run.
 */
export async function collectDiagnostics(
  filePaths: string[],
  opts: CollectOptions = {}
): Promise<CodeDiagnostic[]> {
  const unique = [...new Set(filePaths)];
  if (unique.length === 0) return [];

  const timeoutMs = opts.timeoutMs ?? 8000;
  const uris = unique.map((f) => vscode.Uri.file(f));

  // Opening the document is what makes the language server analyse it.
  await Promise.all(
    uris.map(async (uri) => {
      try {
        await vscode.workspace.openTextDocument(uri);
      } catch {
        // Deleted, binary, or unsupported — it simply yields no diagnostics.
      }
    })
  );

  await waitForDiagnostics(uris, timeoutMs);

  const out: CodeDiagnostic[] = [];
  for (const uri of uris) {
    let entries: readonly vscode.Diagnostic[];
    try {
      entries = vscode.languages.getDiagnostics(uri);
    } catch {
      continue;
    }
    for (const d of entries) {
      const severity = toSeverity(d.severity);
      if (!severity) continue;
      if (severity === "warning" && !opts.includeWarnings) continue;
      out.push({
        filePath: uri.fsPath,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity,
        message: d.message,
        source: d.source,
        code: toCodeString(d.code),
      });
    }
  }
  return out;
}
