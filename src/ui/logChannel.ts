import * as vscode from "vscode";
import { AuditEntry } from "../shared/types";

/**
 * LogChannel — wraps a VS Code OutputChannel so that AI Coding OS log
 * output appears as a tab in the standard Output panel (alongside
 * Problems, Terminal, Debug Console, etc.) instead of being trapped
 * inside the webview.
 *
 * All audit entries and webview-originated log lines are routed here.
 * The webview keeps a small "Show Log" button that calls `show()` to
 * focus the Output panel on demand.
 */
export class LogChannel implements vscode.Disposable {
    private readonly channel: vscode.OutputChannel;

    constructor(name = "AI Coding OS") {
        this.channel = vscode.window.createOutputChannel(name);
    }

    /** Append a formatted line to the Output channel. */
    appendLine(line: string): void {
        const ts = new Date().toLocaleTimeString();
        this.channel.appendLine(`[${ts}] ${line}`);
    }

    /** Append a raw line (no timestamp prefix) — used for continuations. */
    appendRaw(line: string): void {
        this.channel.appendLine(line);
    }

    /** Append an audit entry with its category. */
    appendAudit(entry: AuditEntry): void {
        const ts = new Date(entry.ts).toLocaleTimeString();
        this.channel.appendLine(`[${ts}] [${entry.category}] ${entry.message}`);
    }

    /** Clear the Output channel contents. */
    clear(): void {
        this.channel.clear();
    }

    /** Reveal the Output panel focused on this channel. */
    show(preserveFocus = false): void {
        this.channel.show(preserveFocus);
    }

    dispose(): void {
        this.channel.dispose();
    }
}
