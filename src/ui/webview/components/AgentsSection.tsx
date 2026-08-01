import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, AgentConfig, CatalogAgentDefinition } from "../../../shared/types";

/**
 * Agents section of the sidebar accordion. Replaces the native
 * AgentsTreeProvider tree view: personas first (the user-facing roles, each
 * linked to its default worker and effective model after env-key overrides),
 * then workers (the internal engines where models and limits are actually
 * configured). The full editor still lives in the Agent Config tab — this
 * section is a status list plus the door to it.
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
      <div
        className="section-subtitle muted"
        title="The personas you pick in the prompt selector. Each one delegates to one or more workers below."
      >
        Personas — pick one to talk to
      </div>
      <div className="agent-list">
        {roles.map((role) => {
          const worker = agents.find((a) => a.id === role.defaultWorkerId);
          const model = worker ? effectiveFor(worker.id, worker) : "";
          return (
            <div key={role.id} className="agent-row" title={`${role.description}\nDelegates to worker: ${role.defaultWorkerId}`}>
              <span className="agent-name">{role.displayName}</span>
              <span className="agent-model muted">
                {worker && <span className="agent-worker-link">⤷ {role.defaultWorkerId}</span>}
                {model && ` ${model}`}
              </span>
            </div>
          );
        })}
      </div>
      <div
        className="section-subtitle muted"
        title="The internal engines that do the work. Model, temperature, tools, and limits are configured per worker."
      >
        Workers — configure models & limits
      </div>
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
