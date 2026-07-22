import { MainView } from "./views/MainView";
import { ContextView } from "./views/ContextView";
import { AgentsView } from "./views/AgentsView";
import { KeysView } from "./views/KeysView";
import { TaskGraphView } from "./views/TaskGraphView";
import { SettingsView } from "./views/SettingsView";
import { FlowGraphView } from "./views/FlowGraphView";

export function App() {
  const view = document.body.dataset.view ?? "main";
  switch (view) {
    case "context":
      return <ContextView />;
    case "agents":
      return <AgentsView />;
    case "keys":
      return <KeysView />;
    case "taskgraph":
      return <TaskGraphView />;
    case "settings":
      return <SettingsView />;
    case "flowgraph":
      return <FlowGraphView />;
    case "main":
    default:
      return <MainView />;
  }
}
