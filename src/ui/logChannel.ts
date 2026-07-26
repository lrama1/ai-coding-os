import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { AuditEntry } from "../shared/types";

/**
 * LogChannel — wraps a VS Code OutputChannel so that AI Coding OS log
 * output appears as a tab in the standard Output panel (alongside
 * Problems, Terminal, Debug Console, etc.) instead of being trapped
 * inside the webview.
 *
 * All audit entries and webview-originated log lines are routed here.
 *
 * The channel is also mirrored to a session file in the extension's global
 * storage, and the previous session's tail is replayed on startup when it is
 * recent. This is not decoration: scaffolding into an empty window adds the
 * FIRST workspace folder when the pipeline finishes, which restarts the
 * extension host — destroying the OutputChannel and, with it, every log line
 * of the run that just completed. (AuditLog's file lives under the workspace
 * root, which an empty window does not have, so nothing survived at all.)
 * The mirror file lives in global storage precisely because it must exist
 * when no workspace does.
 */
export class LogChannel implements vscode.Disposable {
    private readonly channel: vscode.OutputChannel;
    private readonly mirrorPath: string | undefined;

    /** Replay window: a restart hands over within seconds, not hours. */
    private static readonly RESTORE_MAX_AGE_MS = 10 * 60 * 1000;
    private static readonly RESTORE_MAX_LINES = 400;
    private static readonly MIRROR_MAX_BYTES = 1024 * 1024;

    constructor(name = "AI Coding OS", storageDir?: string) {
        this.channel = vscode.window.createOutputChannel(name);
        if (storageDir) {
            try {
                fs.mkdirSync(storageDir, { recursive: true });
                this.mirrorPath = path.join(storageDir, "session.log");
                this.restorePreviousSession();
            } catch {
                // Mirroring is an enhancement; the channel still works.
            }
        }
    }

    /** Append a formatted line to the Output channel. */
    appendLine(line: string): void {
        const ts = new Date().toLocaleTimeString();
        this.write(`[${ts}] ${line}`);
    }

    /** Append a raw line (no timestamp prefix) — used for continuations. */
    appendRaw(line: string): void {
        this.write(line);
    }

    /** Append an audit entry with its category. */
    appendAudit(entry: AuditEntry): void {
        const ts = new Date(entry.ts).toLocaleTimeString();
        this.write(`[${ts}] [${entry.category}] ${entry.message}`);
    }

    private write(line: string): void {
        this.channel.appendLine(line);
        if (!this.mirrorPath) return;
        try {
            // Cap the mirror so a chatty session cannot grow it unbounded.
            const stat = fs.existsSync(this.mirrorPath) ? fs.statSync(this.mirrorPath) : undefined;
            if (stat && stat.size > LogChannel.MIRROR_MAX_BYTES) {
                const tail = fs.readFileSync(this.mirrorPath, "utf8").slice(-Math.floor(LogChannel.MIRROR_MAX_BYTES / 2));
                fs.writeFileSync(this.mirrorPath, tail);
            }
            fs.appendFileSync(this.mirrorPath, line + "\n");
        } catch {
            // Never let logging break the run.
        }
    }

    /**
     * Replay the tail of the previous session into the fresh channel when the
     * previous session ended moments ago — i.e. an extension host restart,
     * not a new day's work.
     */
    private restorePreviousSession(): void {
        if (!this.mirrorPath || !fs.existsSync(this.mirrorPath)) return;
        try {
            const stat = fs.statSync(this.mirrorPath);
            const age = Date.now() - stat.mtimeMs;
            if (age > LogChannel.RESTORE_MAX_AGE_MS) {
                fs.unlinkSync(this.mirrorPath);
                return;
            }
            const lines = fs.readFileSync(this.mirrorPath, "utf8").split(/\r?\n/).filter((l) => l !== "");
            const tail = lines.slice(-LogChannel.RESTORE_MAX_LINES);
            if (tail.length === 0) return;
            this.channel.appendLine(`── restored ${tail.length} log line(s) from the previous extension host session ──`);
            for (const line of tail) this.channel.appendLine(line);
            this.channel.appendLine("── end of restored log ──");
        } catch {
            // A corrupt mirror must not break activation.
        }
    }

    /** Clear the Output channel contents. */
    clear(): void {
        this.channel.clear();
        if (this.mirrorPath) {
            try {
                fs.unlinkSync(this.mirrorPath);
            } catch {
                // Already gone.
            }
        }
    }

    /** Reveal the Output panel focused on this channel. */
    show(preserveFocus = false): void {
        this.channel.show(preserveFocus);
    }

    dispose(): void {
        this.channel.dispose();
    }
}
