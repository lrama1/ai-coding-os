import { MainView } from "./views/MainView";
import { SidebarView } from "./views/SidebarView";
import { ContextView } from "./views/ContextView";
import { AgentsView } from "./views/AgentsView";
import { KeysView } from "./views/KeysView";
import { TaskGraphView } from "./views/TaskGraphView";
import { SettingsView } from "./views/SettingsView";
import { FlowGraphView } from "./views/FlowGraphView";
import { ProjectSetupView } from "./views/ProjectSetupView";

export function App() {
  const view = document.body.dataset.view ?? "main";
  switch (view) {
    case "projectsetup":
      return <ProjectSetupView />;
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
    case "sidebar":
      // The activity-bar sidebar: exclusive accordion over Chat/Context/
      // Index/Agents/Settings.
      return <SidebarView />;
    case "main":
    default:
      return <MainView />;
  }
}
