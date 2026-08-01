import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import type { HostMessage, AgentConfig, AvailableModel, Provider } from "../../../shared/types";

export function AgentsView() {
  const vscode = useVsCodeApi();
  const [agents, setAgents] = React.useState<AgentConfig[]>([]);
  const [effectiveModels, setEffectiveModels] = React.useState<Record<string, { provider: string; modelId: string; source: string }>>({});
  const [models, setModels] = React.useState<AvailableModel[]>([]);
  const [selected, setSelected] = React.useState<AgentConfig | undefined>();
  const [loadingModels, setLoadingModels] = React.useState(false);

  React.useEffect(() => {
    vscode?.postMessage({ type: "webview-ready" });
    vscode?.postMessage({ type: "request-agents" });
    refreshModels();
  }, [vscode]);

  useHostMessages<HostMessage>((msg) => {
    switch (msg.type) {
      case "agents":
        setAgents(msg.agents);
        setEffectiveModels(msg.effectiveModels ?? {});
        setSelected((cur) => (cur ? msg.agents.find((a) => a.id === cur.id) : cur));
        break;
      case "available-models":
        setModels(msg.models);
        setLoadingModels(false);
        break;
    }
  });

  function refreshModels() {
    setLoadingModels(true);
    vscode?.postMessage({ type: "request-available-models" });
  }

  function update(patch: Partial<AgentConfig>) {
    if (!selected) return;
    const next = { ...selected, ...patch };
    setSelected(next);
    vscode?.postMessage({ type: "save-agent", agent: next });
  }

  function updateModel(patch: Partial<AgentConfig["modelConfig"]>) {
    if (!selected) return;
    const next = { ...selected, modelConfig: { ...selected.modelConfig, ...patch } };
    setSelected(next);
    vscode?.postMessage({ type: "save-agent", agent: next });
  }

  function pickModel(value: string) {
    if (!selected) return;
    const model = models.find((m) => `${m.provider}:${m.modelId}` === value);
    if (!model) return;
    const next = {
      ...selected,
      modelConfig: { ...selected.modelConfig, provider: model.provider as Provider, modelId: model.modelId },
      modelPinned: true,
    };
    setSelected(next);
    vscode?.postMessage({ type: "save-agent", agent: next });
  }

  /** Apply one model to every worker (and therefore every persona). */
  function applyToAll(value: string) {
    const model = models.find((m) => `${m.provider}:${m.modelId}` === value);
    if (!model || agents.length === 0) return;
    // NOTE: window.confirm() is blocked in VS Code webviews (silently
    // returns false) — confirmation is the two-step button in ApplyAllPicker.
    for (const agent of agents) {
      const next = {
        ...agent,
        modelConfig: { ...agent.modelConfig, provider: model.provider as Provider, modelId: model.modelId },
        modelPinned: true,
      };
      vscode?.postMessage({ type: "save-agent", agent: next });
    }
    // Reflect the change in the local list + keep the open editor row in sync.
    setAgents((cur) =>
      cur.map((a) => ({
        ...a,
        modelConfig: { ...a.modelConfig, provider: model.provider as Provider, modelId: model.modelId },
        modelPinned: true,
      }))
    );
    setSelected((cur) =>
      cur
        ? { ...cur, modelConfig: { ...cur.modelConfig, provider: model.provider as Provider, modelId: model.modelId }, modelPinned: true }
        : cur
    );
  }

  return (
    <div className="app">
      <h1>Agent Configuration</h1>
      <section className="apply-all-banner">
        <span className="field-label">Apply to all</span>
        <ApplyAllPicker models={models} onApply={applyToAll} disabled={agents.length === 0} />
        <span className="muted" style={{ fontSize: 11 }}>
          Sets one model for every worker (all personas inherit it). Click Apply, then Confirm.
        </span>
      </section>
      <section className="row">
        <label>
          Agent
          <select
            value={selected?.id ?? ""}
            onChange={(e) => setSelected(agents.find((a) => a.id === e.target.value))}
          >
            <option value="">Select agent…</option>
            {agents.map((a) => {
              const eff = effectiveModels[a.id];
              const isOverridden = eff && (eff.provider !== a.modelConfig.provider || eff.modelId !== a.modelConfig.modelId);
              return (
                <option key={a.id} value={a.id}>
                  {a.displayName}{isOverridden ? ` → ${eff.provider}/${eff.modelId}` : ` (${a.modelConfig.provider}/${a.modelConfig.modelId})`}
                </option>
              );
            })}
          </select>
        </label>
        <button onClick={refreshModels} disabled={loadingModels} title="Refresh model list">
          {loadingModels ? "Loading…" : "↻ Refresh models"}
        </button>
      </section>

      {selected && (
        <section>
          {/* Show effective model if an env-key override is active */}
          {(() => {
            const eff = effectiveModels[selected.id];
            const isOverridden = eff && (eff.provider !== selected.modelConfig.provider || eff.modelId !== selected.modelConfig.modelId);
            if (!isOverridden) return null;
            return (
              <div className="effective-model-banner" style={{
                padding: "8px 12px",
                marginBottom: 12,
                borderRadius: 6,
                backgroundColor: "var(--vscode-inputOption-activeBorder, #007acc)",
                color: "#fff",
                fontSize: 12,
              }}>
                <strong>Effective model:</strong> {eff.provider}/{eff.modelId}
                <br />
                <span style={{ opacity: 0.85 }}>
                  Configured as {selected.modelConfig.provider}/{selected.modelConfig.modelId}, but overridden by {eff.source}.
                </span>
              </div>
            );
          })()}
          <ModelPicker
            models={models}
            currentProvider={(effectiveModels[selected.id]?.provider ?? selected.modelConfig.provider) as Provider}
            currentModelId={effectiveModels[selected.id]?.modelId ?? selected.modelConfig.modelId}
            onPick={pickModel}
          />
          {models.length === 0 && !loadingModels && (
            <p className="muted" style={{ fontSize: 11 }}>
              No models found. Ensure Copilot is enabled or store an API key via Key Management.
            </p>
          )}

          <label>
            Temperature
            <input
              type="number"
              step="0.1"
              min="0"
              max="2"
              value={selected.modelConfig.temperature}
              onChange={(e) => updateModel({ temperature: Number(e.target.value) })}
            />
          </label>
          <label>
            Max tokens
            <input
              type="number"
              value={selected.modelConfig.maxTokens}
              onChange={(e) => updateModel({ maxTokens: Number(e.target.value) })}
            />
          </label>
          <label>
            Fallback model ID
            <input
              value={selected.modelConfig.fallbackModelId ?? ""}
              onChange={(e) => updateModel({ fallbackModelId: e.target.value })}
            />
          </label>
          <label>
            Visibility (comma-separated)
            <input
              value={selected.visibility.join(",")}
              onChange={(e) => update({ visibility: e.target.value.split(",").map((s) => s.trim()) })}
            />
          </label>
          <label>
            Tools (comma-separated)
            <input
              value={selected.tools.join(",")}
              onChange={(e) => update({ tools: e.target.value.split(",").map((s) => s.trim()) })}
            />
          </label>
          <label>
            Memory scopes (comma-separated)
            <input
              value={selected.memoryScopes.join(",")}
              onChange={(e) => update({ memoryScopes: e.target.value.split(",").map((s) => s.trim()) })}
            />
          </label>
          <label>
            Max impact files
            <input
              type="number"
              value={selected.maxImpactFiles ?? 0}
              onChange={(e) => update({ maxImpactFiles: Number(e.target.value) })}
            />
          </label>
        </section>
      )}
    </div>
  );
}

/**
 * ModelPicker — a search box + native <select> dropdown.
 *
 * The search box filters which models appear in the <select>. Using a native
 * select (rather than a custom popover) avoids focus/event issues that broke
 * the previous combobox implementation.
 */
function ModelPicker(props: {
  models: AvailableModel[];
  currentProvider: Provider;
  currentModelId: string;
  onPick: (value: string) => void;
}) {
  const { models, currentProvider, currentModelId, onPick } = props;
  const [query, setQuery] = React.useState("");

  const currentValue = `${currentProvider}:${currentModelId}`;

  const filtered = React.useMemo(() => {
    if (!query.trim()) return models;
    const q = query.toLowerCase();
    return models.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q)
    );
  }, [models, query]);

  // Group filtered models by provider for <optgroup>
  const grouped = React.useMemo(() => {
    const out: Array<{ provider: Provider; items: AvailableModel[] }> = [];
    const byProvider = new Map<Provider, AvailableModel[]>();
    for (const m of filtered) {
      const arr = byProvider.get(m.provider) ?? [];
      arr.push(m);
      byProvider.set(m.provider, arr);
    }
    for (const [provider, items] of byProvider) {
      out.push({ provider, items });
    }
    return out;
  }, [filtered]);

  return (
    <div className="model-picker">
      <span className="field-label">Model</span>
      <input
        type="text"
        className="model-search"
        placeholder="Filter models…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <select
        className="model-select"
        value={currentValue}
        onChange={(e) => onPick(e.target.value)}
      >
        {/* Always render the current value first so the dropdown shows the
            assigned model even before the model list loads or if it is
            filtered out / not available. */}
        {!filtered.some(
          (m) => m.provider === currentProvider && m.modelId === currentModelId
        ) && (
          <option value={currentValue}>
            [{providerLabel(currentProvider)}] {currentProvider}/{currentModelId}
          </option>
        )}
        {filtered.length === 0 && (
          <option value={currentValue} disabled>
            No models match "{query}"
          </option>
        )}
        {grouped.map((g) => (
          <optgroup key={g.provider} label={providerLabel(g.provider)}>
            {g.items.map((m) => (
              <option key={`${m.provider}:${m.modelId}`} value={`${m.provider}:${m.modelId}`}>
                [{providerLabel(g.provider)}] {m.displayName}
                {m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}K ctx)` : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <span className="muted model-count">
        {filtered.length} of {models.length} models
      </span>
    </div>
  );
}

/**
 * ApplyAllPicker — search + select + button to push one model to every
 * worker. Kept separate from ModelPicker because it isn't bound to a
 * "current" value: it starts empty and only acts on explicit Apply.
 */
function ApplyAllPicker(props: {
  models: AvailableModel[];
  onApply: (value: string) => void;
  disabled: boolean;
}) {
  const { models, onApply, disabled } = props;
  const [query, setQuery] = React.useState("");
  const [choice, setChoice] = React.useState("");
  const [armed, setArmed] = React.useState(false);
  const armTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Changing the selection cancels any pending confirmation.
  React.useEffect(() => {
    setArmed(false);
    if (armTimer.current) clearTimeout(armTimer.current);
  }, [choice]);

  React.useEffect(() => () => { if (armTimer.current) clearTimeout(armTimer.current); }, []);

  function handleClick() {
    if (!choice) return;
    if (!armed) {
      // First click arms the confirmation; it auto-disarms after 5s.
      setArmed(true);
      if (armTimer.current) clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed(false), 5000);
      return;
    }
    if (armTimer.current) clearTimeout(armTimer.current);
    setArmed(false);
    onApply(choice);
  }

  const filtered = React.useMemo(() => {
    if (!query.trim()) return models;
    const q = query.toLowerCase();
    return models.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q)
    );
  }, [models, query]);

  const grouped = React.useMemo(() => {
    const out: Array<{ provider: Provider; items: AvailableModel[] }> = [];
    const byProvider = new Map<Provider, AvailableModel[]>();
    for (const m of filtered) {
      const arr = byProvider.get(m.provider) ?? [];
      arr.push(m);
      byProvider.set(m.provider, arr);
    }
    for (const [provider, items] of byProvider) out.push({ provider, items });
    return out;
  }, [filtered]);

  return (
    <span className="apply-all-picker">
      <input
        type="text"
        className="model-search"
        placeholder="Filter models…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <select className="model-select" value={choice} onChange={(e) => setChoice(e.target.value)}>
        <option value="">Select a model…</option>
        {grouped.map((g) => (
          <optgroup key={g.provider} label={providerLabel(g.provider)}>
            {g.items.map((m) => (
              <option key={`${m.provider}:${m.modelId}`} value={`${m.provider}:${m.modelId}`}>
                [{providerLabel(g.provider)}] {m.displayName}
                {m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}K ctx)` : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <button
        disabled={disabled || !choice}
        onClick={handleClick}
        className={armed ? "apply-all-confirm" : undefined}
        title="Set this model on every worker"
      >
        {armed ? `Confirm: apply to all?` : "Apply to all"}
      </button>
    </span>
  );
}

function providerLabel(p: Provider): string {
  switch (p) {
    case "copilot":
      return "GitHub Copilot";
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "openrouter":
      return "OpenRouter";
    case "local":
      return "Local";
    case "cohere":
      return "Cohere";
    default:
      return p;
  }
}
