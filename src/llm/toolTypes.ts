/**
 * Provider-agnostic tool-calling types.
 *
 * Kept in its own module (no `vscode` import) so the tool catalog and its
 * executor can be unit tested without an extension host.
 */

/** A tool the model may call. `inputSchema` is JSON Schema. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
}

/** A single tool invocation requested by the model. */
export interface ToolCall {
  /** Provider-assigned id; must be echoed back with the result. */
  id: string;
  name: string;
  args: Record<string, any>;
}

/**
 * Drives a tool-calling conversation. The provider client owns the message
 * shapes; the caller owns what the tools actually do.
 */
export interface ToolLoopOptions {
  tools: ToolDefinition[];
  /** Run one tool call and return its textual result. Must not throw. */
  execute(call: ToolCall): Promise<string>;
  /**
   * Hard cap on model round-trips. The final turn is sent without tools so
   * the model is forced to answer instead of asking for more.
   */
  maxTurns: number;
  /** Observability hook, called once per model turn. */
  onTurn?(info: { turn: number; text: string; calls: ToolCall[] }): void;
  /** Run-level stop signal; aborts the in-flight provider request. */
  signal?: AbortSignal;
}

export interface ToolLoopResult {
  /** The model's final answer (text from the last turn that made no calls). */
  text: string;
  /** How many model round-trips were used. */
  turns: number;
  /** How many tool calls were executed in total. */
  toolCalls: number;
  /** True when the loop hit `maxTurns` before the model stopped calling tools. */
  exhausted: boolean;
}
