import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, AgentConfig, CatalogAgentDefinition } from "../../../shared/types";

/**
 * Agents section of the sidebar accordion. Replaces the native
 * AgentsTreeProvider tree view: roles first (with their effective
 * provider/model after env-key overrides), then workers. The full editor
 * still lives in the Agent Config tab — this section is a status list
 * plus the door to it.
 */
export function AgentsSection() {
  const vscode = useVsCodeApi();
  const [agents, setAgents] = React.useState<AgentConfig[]>([]);
  const [roles, setRoles] = React.useState<CatalogAgentDefinition[]>([]);
  const [effectiveModels, setEffectiveModels] = React.useState<
    Record<string, { provider: string; modelId: string; source: string }>
  >({});

  React.useEffect(() => {
    vscode?.postMessage({ type: "request-agents" });
    vscode?.postMessage({ type: "request-roles" });
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    switch (msg.type) {
      case "agents":
        setAgents(msg.agents);
        setEffectiveModels(msg.effectiveModels ?? {});
        break;
      case "roles":
        setRoles(msg.roles);
        break;
    }
  });

  function effectiveFor(agentId: string, fallback?: AgentConfig): string {
    const eff = effectiveModels[agentId];
    if (eff) return `${eff.provider}/${eff.modelId}`;
    if (fallback) return `${fallback.modelConfig.provider}/${fallback.modelConfig.modelId}`;
    return "";
  }

  return (
    <div className="embedded-view">
      <div className="section-subtitle muted">Roles</div>
      <div className="agent-list">
        {roles.map((role) => {
          const worker = agents.find((a) => a.id === role.defaultWorkerId);
          const model = worker ? effectiveFor(worker.id, worker) : "";
          return (
            <div key={role.id} className="agent-row" title={`${role.description}\nDefault worker: ${role.defaultWorkerId}`}>
              <span className="agent-name">{role.displayName}</span>
              {model && <span className="agent-model muted">{model}</span>}
            </div>
          );
        })}
      </div>
      <div className="section-subtitle muted">Workers</div>
      <div className="agent-list">
        {agents.map((a) => {
          const eff = effectiveModels[a.id];
          const overridden =
            eff && (eff.provider !== a.modelConfig.provider || eff.modelId !== a.modelConfig.modelId);
          return (
            <div
              key={a.id}
              className="agent-row"
              title={
                overridden
                  ? `Configured: ${a.modelConfig.provider}/${a.modelConfig.modelId}\nEffective: ${eff.provider}/${eff.modelId}\nReason: ${eff.source}`
                  : `${a.modelConfig.provider}/${a.modelConfig.modelId}`
              }
            >
              <span className="agent-name">{a.displayName}</span>
              <span className="agent-model muted">
                {overridden ? `→ ${eff.provider}/${eff.modelId}` : `${a.modelConfig.provider}/${a.modelConfig.modelId}`}
              </span>
            </div>
          );
        })}
      </div>
      <button
        onClick={() => vscode?.postMessage({ type: "open-agent-config" })}
        title="Open the full agent editor in an editor tab"
      >
        Configure Agents…
      </button>
    </div>
  );
}
