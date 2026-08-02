import * as React from "react";
import { ReactFlow, Background, Controls, MiniMap, Handle, type Node, type Edge, Position, MarkerType } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import { StepText } from "../components/StepText";
import type { HostMessage, TaskGraphNode, AgentMessage } from "../../../shared/types";

/**
 * FlowGraphView — real-time task graph visualization using React Flow.
 *
 * Layout: compact grid with nodes arranged by dependency depth.
 * Parallel nodes (same depth) are side-by-side with tight spacing.
 * Sequential nodes (dependsOn) are connected top-to-bottom.
 * Communication edges are colored by message kind.
 */
export function FlowGraphView() {
  const vscode = useVsCodeApi();
  const [nodes, setNodes] = React.useState<TaskGraphNode[]>([]);
  const [messages, setMessages] = React.useState<AgentMessage[]>([]);
  const [setupSteps, setSetupSteps] = React.useState<string[]>([]);
  const [runId, setRunId] = React.useState<string | undefined>();
  const [selectedNodeId, setSelectedNodeId] = React.useState<string | undefined>();

  React.useEffect(() => {
    vscode?.postMessage({ type: "webview-ready" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    switch (msg.type) {
      case "task-graph-update":
        setNodes(msg.nodes);
        break;
      case "flow-graph-state":
        setNodes(msg.snapshot.graph.nodes);
        setRunId(msg.snapshot.runId);
        setMessages(msg.snapshot.messages);
        setSetupSteps(msg.snapshot.setupSteps ?? []);
        setSelectedNodeId(undefined);
        break;
      case "agent-message":
        setMessages((prev) => [...prev, msg.message]);
        break;
    }
  });

  const { flowNodes, flowEdges } = React.useMemo(
    () => buildFlowGraph(nodes, messages),
    [nodes, messages]
  );
  const selectedNode = nodes.find((node) => node.id === selectedNodeId);
  const activeRun = nodes.some(
    (node) => node.status === "pending" || node.status === "running" || node.status === "waiting"
  );
  const cancelRun = () => {
    if (runId) vscode?.postMessage({ type: "cancel-run", runId });
  };

  return (
    <div style={{ width: "100%", height: "100vh", background: "var(--vscode-editor-background, #0d1117)" }}>
      {activeRun && (
        <button
          onClick={cancelRun}
          title="Stop the current AI Coding OS run"
          style={{ position: "absolute", top: 12, right: 16, zIndex: 50, padding: "9px 14px", borderRadius: 4, border: "1px solid #ff7b72", background: "#d73a49", color: "#fff", fontWeight: 700, cursor: "pointer" }}
        >
          ■ Cancel Run
        </button>
      )}
      <WorkflowNextSteps nodes={nodes} setupSteps={setupSteps} />
      {nodes.length === 0 && <FlowLoadingBanner />}
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        fitView
        attributionPosition="bottom-right"
        nodeTypes={nodeTypes}
        proOptions={{ hideAttribution: true }}
        minZoom={0.2}
        maxZoom={2}
        fitViewOptions={{ padding: 0.2, includeHiddenNodes: false }}
        onNodeClick={(_, node) => setSelectedNodeId(node.id)}
        onPaneClick={() => setSelectedNodeId(undefined)}
      >
        <Background color="#1a1e24" gap={20} size={1} />
        <Controls showZoom={true} showFitView={true} showInteractive={false} />
        <MiniMap
          nodeStrokeColor="#333"
          nodeColor={(n) => {
            const status = n.data?.status;
            if (status === "running") return "#f0a020";
            if (status === "waiting") return "#a855f7";
            if (status === "done") return "#2ea043";
            if (status === "failed") return "#d73a49";
            return "#444";
          }}
          maskColor="rgba(0,0,0,0.7)"
          style={{ width: 120, height: 80 }}
        />
        <Legend />
      </ReactFlow>
      {selectedNode && (
        <NodeInspector
          node={selectedNode}
          nodes={nodes}
          onClose={() => setSelectedNodeId(undefined)}
          onRetry={
            runId && (selectedNode.status === "failed" || selectedNode.status === "skipped") && !activeRun
              ? () => vscode?.postMessage({ type: "retry-node", runId, nodeId: selectedNode.id })
              : undefined
          }
        />
      )}
    </div>
  );
}

/** Prominent state shown while the host is planning and the initial graph arrives. */
function FlowLoadingBanner() {
  return (
    <div
      style={{
        position: "absolute",
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
        zIndex: 30,
        minWidth: 300,
        padding: "20px 24px",
        textAlign: "center",
        background: "var(--vscode-editorWidget-background, #161b22)",
        border: "1px solid var(--vscode-focusBorder, #007fd4)",
        borderRadius: 6,
        boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
        color: "var(--vscode-editor-foreground, #d4d4d4)",
      }}
    >
      <div style={{ color: "var(--vscode-progressBar-background, #007fd4)", fontWeight: 700, fontSize: 15 }}>Agents are loading</div>
      <div style={{ marginTop: 7, opacity: 0.72, fontSize: 12 }}>Planning the workflow and preparing the Flow Graph…</div>
    </div>
  );
}

/** Compact agent node with status indicator. */
const AgentNode = ({ data }: { data: any }) => {
  const statusColors: Record<string, string> = {
    pending: "#6b6b6b",
    running: "#f0a020",
    // Distinct from running: this worker is blocked on a human, not working.
    waiting: "#a855f7",
    done: "#2ea043",
    failed: "#d73a49",
    skipped: "#8b949e",
  };
  const color = statusColors[data.status] ?? "#6b6b6b";
  const isRunning = data.status === "running" || data.status === "waiting";

  return (
    <div
      style={{
        padding: "8px 10px",
        borderRadius: "6px",
        border: `2px solid ${color}`,
        background: "var(--vscode-editor-background, #161b22)",
        color: "var(--vscode-editor-foreground, #d4d4d4)",
        width: "160px",
        minHeight: "60px",
        boxShadow: isRunning ? `0 0 10px ${color}66` : "none",
        position: "relative",
      }}
    >
      <Handle type="target" position={Position.Top} style={{ background: color, width: 8, height: 8 }} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: "11px", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {data.label}
        </span>
        <span
          style={{
            fontSize: "9px",
            textTransform: "uppercase",
            padding: "1px 5px",
            borderRadius: "3px",
            background: color,
            color: "#fff",
            flexShrink: 0,
          }}
        >
          {data.status === "waiting" ? "? needs input" : data.status}
        </span>
      </div>
      <div style={{ fontSize: "10px", opacity: 0.6, marginTop: 2 }}>{data.agentId}</div>
      {data.status === "waiting" && (
        <div style={{ fontSize: 9, color: "#d8b4fe", marginTop: 3 }}>Answer in the AI Coding OS panel</div>
      )}
      <Handle type="source" position={Position.Bottom} style={{ background: color, width: 8, height: 8 }} />
    </div>
  );
};

const nodeTypes = { agent: AgentNode };

/** Legend overlay showing edge type colors. */
function Legend() {
  const items = [
    { color: "#888", label: "Dependency" },
    { color: "#f0a020", label: "Question" },
    { color: "#2ea043", label: "Answer" },
    { color: "#0a95ff", label: "Finding" },
    { color: "#d73a49", label: "Decision" },
    { color: "#a855f7", label: "Request" },
    { color: "#22d3ee", label: "Info" },
  ];
  return (
    <div
      style={{
        position: "absolute",
        bottom: 12,
        left: 12,
        zIndex: 10,
        background: "rgba(22,27,34,0.9)",
        border: "1px solid #333",
        borderRadius: 4,
        padding: "6px 8px",
        fontSize: 9,
        color: "#d4d4d4",
        display: "flex",
        flexDirection: "column",
        gap: 2,
      }}
    >
      {items.map((item) => (
        <div key={item.label} style={{ display: "flex", alignItems: "center", gap: 5 }}>
          <div style={{ width: 10, height: 2, background: item.color, borderRadius: 1 }} />
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Click inspector for node status, scopes, and captured execution errors. */
function NodeInspector({ node, nodes, onClose, onRetry }: { node: TaskGraphNode; nodes: TaskGraphNode[]; onClose: () => void; onRetry?: () => void }) {
  const hasFailure = node.status === "failed" || node.status === "skipped";
  const errorText = hasFailure
    ? node.logs.slice(-3).join("\n") || "No error detail was recorded."
    : undefined;
  const dependents = nodes.filter((candidate) => (candidate.dependsOn ?? []).includes(node.id));
  const nodeNextSteps = getNodeNextSteps(node, dependents);
  return (
    <aside
      style={{
        position: "absolute",
        right: 16,
        bottom: 16,
        zIndex: 30,
        width: "min(440px, calc(100% - 32px))",
        maxHeight: "45vh",
        overflow: "auto",
        background: "var(--vscode-editorWidget-background, #161b22)",
        border: `1px solid ${hasFailure ? "#d73a49" : "var(--vscode-panel-border, #30363d)"}`,
        borderRadius: 4,
        padding: 12,
        color: "var(--vscode-editor-foreground, #d4d4d4)",
        fontSize: 12,
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.45)",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "start" }}>
        <div>
          <strong>{node.displayName ?? node.id}</strong>
          <div style={{ opacity: 0.65, marginTop: 2 }}>{node.agentId}{node.domain ? ` · ${node.domain}` : ""}</div>
        </div>
        <button onClick={onClose} title="Close node details" style={{ padding: "1px 6px" }}>×</button>
      </div>
      <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 10 }}>
        <span>
          <strong>Status: </strong>
          <span style={{ color: hasFailure ? "#f85149" : "#2ea043", textTransform: "uppercase" }}>{node.status}</span>
        </span>
        {onRetry && (
          <button
            onClick={onRetry}
            title="Re-run this node and everything downstream of it. Completed nodes keep their results."
            style={{ padding: "3px 10px", borderRadius: 3, border: "1px solid #2ea043", background: "#238636", color: "#fff", fontWeight: 600, cursor: "pointer" }}
          >
            ↻ Retry from here
          </button>
        )}
      </div>
      {node.dependsOn && node.dependsOn.length > 0 && (
        <div style={{ marginTop: 8 }}><strong>Depends on:</strong> {node.dependsOn.join(", ")}</div>
      )}
      {node.writeScopes && node.writeScopes.length > 0 && (
        <div style={{ marginTop: 8 }}><strong>Write scope:</strong> {node.writeScopes.join(", ")}</div>
      )}
      <div style={{ marginTop: 10 }}>
        <strong>Next steps</strong>
        <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
          {nodeNextSteps.map((step) => <li key={step} style={{ marginBottom: 3 }}><StepText text={step} /></li>)}
        </ul>
      </div>
      {typeof node.inputs?.prompt === "string" && (
        <div style={{ marginTop: 10 }}>
          <strong>Task</strong>
          <pre style={{ margin: "4px 0 0", padding: 8, whiteSpace: "pre-wrap", wordBreak: "break-word", background: "var(--vscode-textCodeBlock-background, #0d1117)", borderRadius: 3 }}>{node.inputs.prompt}</pre>
        </div>
      )}
      {errorText && (
        <div style={{ marginTop: 10 }}>
          <strong style={{ color: "#f85149" }}>{node.status === "skipped" ? "Skip reason" : "Error"}</strong>
          <pre style={{ margin: "4px 0 0", padding: 8, whiteSpace: "pre-wrap", wordBreak: "break-word", background: "rgba(215,58,73,0.12)", borderRadius: 3, color: "#ffb4b4" }}>{errorText}</pre>
        </div>
      )}
      {!errorText && node.logs.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <strong>Latest log</strong>
          <pre style={{ margin: "4px 0 0", padding: 8, whiteSpace: "pre-wrap", wordBreak: "break-word", background: "var(--vscode-textCodeBlock-background, #0d1117)", borderRadius: 3 }}>{node.logs.slice(-1).join("\n")}</pre>
        </div>
      )}
      {(() => {
        // The host writes the run result under `result`; worker nodes use
        // `text`. Read both so a finished run's root-cause/fix summary shows
        // here regardless of which key produced it.
        const output =
          typeof node.outputs?.result === "string"
            ? node.outputs.result
            : typeof node.outputs?.text === "string"
              ? node.outputs.text
              : undefined;
        if (output === undefined) return null;
        return (
          <details style={{ marginTop: 10 }}>
            <summary style={{ cursor: "pointer" }}><strong>Output details</strong> <span style={{ opacity: 0.65 }}>({output.length} chars)</span></summary>
            <pre style={{ maxHeight: "35vh", overflow: "auto", margin: "6px 0 0", padding: 8, whiteSpace: "pre-wrap", wordBreak: "break-word", background: "var(--vscode-textCodeBlock-background, #0d1117)", borderRadius: 3 }}>{output}</pre>
          </details>
        );
      })()}
    </aside>
  );
}

/** Compact developer-facing workflow guidance in place of the debug overlay. */
function WorkflowNextSteps({ nodes, setupSteps }: { nodes: TaskGraphNode[]; setupSteps: string[] }) {
  const flowComplete = nodes.length > 0 && nodes.every(
    (node) => node.status === "done" || node.status === "failed" || node.status === "skipped"
  );
  const failed = nodes.some((node) => node.status === "failed");
  // The host-derived setup steps (venv, installs, run commands) replace the
  // generic guidance once the run completes successfully — that is the
  // moment "how do I run this?" becomes the user's actual next step.
  const showSetup = flowComplete && !failed && setupSteps.length > 0;
  const steps = showSetup ? setupSteps : getWorkflowNextSteps(nodes);
  return (
    <aside
      style={{
        position: "absolute",
        top: 10,
        right: 10,
        zIndex: 20,
        width: showSetup ? "min(420px, calc(100% - 20px))" : "min(320px, calc(100% - 20px))",
        maxHeight: "70vh",
        overflowY: "auto",
        background: "var(--vscode-editorWidget-background, #161b22)",
        border: "1px solid var(--vscode-panel-border, #30363d)",
        borderRadius: 4,
        padding: "8px 10px",
        fontSize: 11,
        color: "var(--vscode-editor-foreground, #d4d4d4)",
        boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
      }}
    >
      <strong>{showSetup ? "Next steps — run your project" : "Next steps"}</strong>
      <ul style={{ margin: "5px 0 0", paddingLeft: 17 }}>
        {steps.map((step, i) => (
          <li key={i} style={{ marginBottom: showSetup ? 8 : 3 }}>
            <StepText text={step} />
          </li>
        ))}
      </ul>
    </aside>
  );
}

function getWorkflowNextSteps(nodes: TaskGraphNode[]): string[] {
  if (nodes.length === 0) return ["Run a prompt to create a workflow."];
  const failed = nodes.filter((node) => node.status === "failed");
  if (failed.length > 0) {
    return [
      `Open ${failed[0].displayName ?? failed[0].id} to review the error.`,
      "Resolve the failed worker before relying on downstream results.",
    ];
  }
  const waiting = nodes.filter((node) => node.status === "waiting");
  if (waiting.length > 0) {
    return [
      "The workflow is paused, not finished — proposed changes are awaiting your approval.",
      "Approve or reject them in the AI Coding OS panel; verification and any further fixes resume afterwards.",
    ];
  }
  const active = nodes.filter((node) => node.status === "pending" || node.status === "running");
  if (active.length > 0) {
    return [`${active.length} task${active.length === 1 ? " is" : "s are"} still running.`, "Select a node to inspect its task and current output."];
  }
  const skipped = nodes.filter((node) => node.status === "skipped");
  if (skipped.length > 0) {
    return ["Workflow stopped because upstream work was unsuccessful.", "Open a skipped node to identify its blocking dependency."];
  }
  const commands = new Set<string>();
  for (const node of nodes) {
    const output = typeof node.outputs?.text === "string" ? node.outputs.text : "";
    for (const match of output.matchAll(/\b(?:npm|pnpm|yarn)\s+run\s+[\w:-]+/g)) commands.add(match[0]);
  }
  const steps = ["Workflow completed. Select a node to inspect its task and output."];
  for (const command of Array.from(commands).slice(0, 3)) steps.push(`Run ${command} if you want to use the generated feature.`);
  if (commands.size === 0) steps.push("Review the Conversation panel for project-specific commands and verification details.");
  return steps;
}

function getNodeNextSteps(node: TaskGraphNode, dependents: TaskGraphNode[]): string[] {
  if (node.status === "failed") return ["Review the error above.", "The configured recovery attempts were exhausted; retry with additional context if needed."];
  if (node.status === "skipped") return ["Resolve the failed dependency shown above.", "Re-run the workflow after the dependency succeeds."];
  if (node.status === "waiting") return ["This task is paused awaiting your approval or an answer.", "Respond in the AI Coding OS panel to resume the workflow."];
  if (node.status === "pending" || node.status === "running") return ["Wait for this worker to finish.", "Inspect the task prompt to understand its scope."];
  if (dependents.length > 0) return [`Next: ${dependents.map((dependent) => dependent.displayName ?? dependent.id).join(", ")}.`];
  if (node.agentId === "verifier") return ["Review the verification details below.", "Use the Conversation panel for project-specific commands."];
  return ["This worker completed. Review its output details below."];
}

/**
 * Build React Flow nodes and edges with a compact, readable layout.
 *
 * Layout strategy:
 *   - Depth 0 (no deps): top row, evenly spaced
 *   - Depth 1+: below their dependencies
 *   - Parallel nodes: side-by-side with tight spacing
 *   - Edges: smooth bezier curves
 */
function buildFlowGraph(
  nodes: TaskGraphNode[],
  messages: AgentMessage[]
): { flowNodes: Node[]; flowEdges: Edge[] } {
  // Edge motion is an execution signal. Once every node reached a terminal
  // state, freeze the graph so completed history does not look active.
  const flowComplete = nodes.length > 0 && nodes.every(
    (node) => node.status === "done" || node.status === "failed" || node.status === "skipped"
  );
  // Calculate depth for each node
  const depthMap = new Map<string, number>();
  const calcDepth = (node: TaskGraphNode): number => {
    if (depthMap.has(node.id)) return depthMap.get(node.id)!;
    if (!node.dependsOn || node.dependsOn.length === 0) {
      depthMap.set(node.id, 0);
      return 0;
    }
    const maxDepth = Math.max(...node.dependsOn.map((depId) => {
      const dep = nodes.find((n) => n.id === depId);
      return dep ? calcDepth(dep) : 0;
    }));
    const depth = maxDepth + 1;
    depthMap.set(node.id, depth);
    return depth;
  };
  for (const n of nodes) calcDepth(n);

  // Group by depth
  const levels = new Map<number, TaskGraphNode[]>();
  for (const n of nodes) {
    const d = depthMap.get(n.id) ?? 0;
    if (!levels.has(d)) levels.set(d, []);
    levels.get(d)!.push(n);
  }

  // Compact spacing — all positive coordinates (no truncation)
  const NODE_W = 160;
  const NODE_H = 60;
  const H_SPACING = 20;
  const V_SPACING = 80;
  const PADDING = 40;

  const flowNodes: Node[] = [];
  for (const [depth, levelNodes] of levels) {
    // Left-align each level with padding (no negative x = no truncation)
    const totalW = levelNodes.length * NODE_W + (levelNodes.length - 1) * H_SPACING;
    const startX = PADDING + Math.max(0, (800 - totalW) / 2); // center within ~800px, min 40px from left
    levelNodes.forEach((n, i) => {
      flowNodes.push({
        id: n.id,
        type: "agent",
        position: {
          x: startX + i * (NODE_W + H_SPACING),
          y: PADDING + depth * (NODE_H + V_SPACING),
        },
        data: {
          label: n.displayName ?? n.instanceId ?? n.id,
          agentId: `${n.agentId}${n.domain && n.domain !== "general" ? ` · ${n.domain}` : ""}`,
          status: n.status,
          logs: n.logs,
        },
      });
    });
  }

  // Build dependency edges with smooth curves
  const flowEdges: Edge[] = [];
  for (const n of nodes) {
    if (!n.dependsOn) continue;
    for (const depId of n.dependsOn) {
      flowEdges.push({
        id: `dep-${depId}-${n.id}`,
        source: depId,
        target: n.id,
        animated: !flowComplete,
        markerEnd: { type: MarkerType.ArrowClosed, color: "#aaa", width: 20, height: 20 },
        style: { stroke: "#aaa", strokeWidth: 3 },
      });
    }
  }

  // Build communication edges from agent messages
  const agentToNodeIds = new Map<string, string[]>();
  const instanceToNodeId = new Map<string, string>();
  for (const n of nodes) {
    const ids = agentToNodeIds.get(n.agentId) ?? [];
    ids.push(n.id);
    agentToNodeIds.set(n.agentId, ids);
    if (n.instanceId) instanceToNodeId.set(n.instanceId, n.id);
  }

  const kindColors: Record<string, string> = {
    question: "#f0a020",
    answer: "#2ea043",
    finding: "#0a95ff",
    decision: "#d73a49",
    request: "#a855f7",
    info: "#22d3ee",
    handoff: "#fb923c",
  };

  for (const msg of messages) {
    const fromNodeId = (msg.fromInstanceId && instanceToNodeId.get(msg.fromInstanceId))
      ?? agentToNodeIds.get(msg.from)?.[0];
    if (!fromNodeId) continue;
    const color = kindColors[msg.kind] ?? "#888";

    if (msg.to === "all") {
      // Broadcast: dashed edges to all other nodes
      for (const n of nodes) {
        if (n.id === fromNodeId) continue;
        flowEdges.push({
          id: `comm-${msg.id}-${n.id}`,
          source: fromNodeId,
          target: n.id,
          animated: !flowComplete,
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
          style: { stroke: color, strokeWidth: 2.5, strokeDasharray: "6,4" },
          label: msg.kind,
          labelStyle: { fill: color, fontSize: 8, fontWeight: 600 },
          labelBgStyle: { fill: "rgba(22,27,34,0.9)", fillOpacity: 0.9 },
          labelBgPadding: [3, 1],
          labelBgBorderRadius: 2,
        });
      }
    } else {
      const toNodeId = (msg.toInstanceId && instanceToNodeId.get(msg.toInstanceId))
        ?? agentToNodeIds.get(msg.to)?.[0];
      if (!toNodeId) continue;
      flowEdges.push({
        id: `comm-${msg.id}`,
        source: fromNodeId,
        target: toNodeId,
        animated: !flowComplete,
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
        style: { stroke: color, strokeWidth: 2.5 },
        label: msg.kind,
        labelStyle: { fill: color, fontSize: 8, fontWeight: 600 },
        labelBgStyle: { fill: "rgba(22,27,34,0.9)", fillOpacity: 0.9 },
        labelBgPadding: [3, 1],
        labelBgBorderRadius: 2,
      });
    }
  }

  return { flowNodes, flowEdges };
}
