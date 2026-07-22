import * as vscode from "vscode";
import { AgentId, AgentMessage } from "../shared/types";
import { AuditLog } from "./auditLog";

// Re-export for consumers that import from this file
export { AgentMessage };

/**
 * AgentMessageBus — a shared blackboard where agents communicate.
 *
 * Pattern: any agent can post a message (to a specific peer or broadcast
 * to "all"). Agents poll the bus for messages addressed to them or to
 * "all" since their last check. The bus is per-prompt-run — it's created
 * fresh for each `runPrompt` call and disposed when the run completes.
 *
 * This enables real peer-to-peer collaboration:
 *   - Refactor can ask Test "what edge cases should I handle?"
 *   - Debugger can broadcast a finding "the bug is in auth.ts:42"
 *   - Test can tell Refactor "I need a mock for the DB layer"
 *   - Any agent can hand off to another without going through Architect
 *
 * The bus also fires a VS Code event so the UI can display the live
 * conversation between agents.
 */
export class AgentMessageBus implements vscode.Disposable {
  private messages: AgentMessage[] = [];
  private counter = 0;
  private readonly emitter = new vscode.EventEmitter<AgentMessage>();
  /** Fires whenever a message is posted. The UI listens to render the conversation. */
  readonly onMessage = this.emitter.event;

  constructor(private audit: AuditLog) {}

  /** Post a message to a specific agent or broadcast to all. */
  post(from: AgentId, to: AgentId | "all", kind: AgentMessage["kind"], text: string, opts?: { nodeId?: string; filePath?: string; line?: number; fromInstanceId?: string; toInstanceId?: string }): AgentMessage {
    const msg: AgentMessage = {
      id: `msg-${++this.counter}`,
      from,
      to,
      kind,
      text,
      timestamp: Date.now(),
      ...opts,
    };
    this.messages.push(msg);
    this.emitter.fire(msg);
    this.audit.log("agent", `[${from} → ${to}] ${kind}: ${text}`, opts);
    return msg;
  }

  /**
   * Get all messages visible to `agentId`: messages addressed to that
   * agent, messages addressed to "all", and messages the agent itself sent.
   * Optionally filtered to messages since a given timestamp.
   */
  getMessages(agentId: AgentId, since?: number): AgentMessage[] {
    return this.messages.filter(
      (m) =>
        m.timestamp >= (since ?? 0) &&
        (m.to === "all" || m.to === agentId || m.from === agentId)
    );
  }

  /** Get messages addressed to a runtime instance, its worker type, or all. */
  getMessagesForInstance(instanceId: string, workerId: AgentId, since?: number): AgentMessage[] {
    return this.messages.filter(
      (m) =>
        m.timestamp >= (since ?? 0) &&
        (m.to === "all" ||
          m.to === workerId ||
          m.from === workerId ||
          m.toInstanceId === instanceId ||
          m.fromInstanceId === instanceId)
    );
  }

  /** Get the full conversation log (for UI display). */
  getAll(): AgentMessage[] {
    return [...this.messages];
  }

  /** Ask a question to a specific agent and wait for the answer. */
  async ask(from: AgentId, to: AgentId, question: string, opts?: { nodeId?: string }): Promise<string> {
    this.post(from, to, "question", question, opts);
    // The actual answer comes back via the delegate mechanism in AgentHost —
    // the bus just records the question. The caller should use ctx.delegate
    // to get the answer and then post it as a "finding".
    // This method exists so agents have a clear "ask" API; the wiring to
    // actually invoke the target agent is in AgentHost.runSingleAgent.
    return "";
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
