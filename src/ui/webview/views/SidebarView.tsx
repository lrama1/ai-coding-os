import * as React from "react";
import { useVsCodeApi, useHostMessages } from "../useVsCodeApi";
import { Accordion, AccordionSection } from "../components/Accordion";
import { MainView } from "./MainView";
import { SettingsView } from "./SettingsView";
import { ContextSection } from "../components/ContextSection";
import { IndexSection } from "../components/IndexSection";
import { AgentsSection } from "../components/AgentsSection";
import type { HostMessage, IndexStatus, SidebarSection } from "../../../shared/types";

/**
 * Root of the sidebar webview: an EXCLUSIVE accordion over Chat, Context,
 * Index, Agents and Settings. One section is expanded at a time and fills
 * the whole sidebar; clicking another header swaps to it.
 *
 * Native sidebar sections can't do this (no API to collapse a sibling
 * view), which is why these panels moved into one webview.
 */
export function SidebarView() {
  const vscode = useVsCodeApi();
  // Restore the last expanded section across webview hides/reloads.
  const initial: SidebarSection = (vscode?.getState?.()?.expandedSection as SidebarSection) ?? "chat";
  const [expandedId, setExpandedId] = React.useState<SidebarSection>(initial);
  const [status, setStatus] = React.useState<IndexStatus | undefined>();

  useHostMessages<HostMessage>((msg) => {
    if (msg.type === "expand-section") expand(msg.section);
    if (msg.type === "index-status") setStatus(msg.status);
  });

  function expand(id: SidebarSection) {
    setExpandedId(id);
    const prev = vscode?.getState?.() ?? {};
    vscode?.setState?.({ ...prev, expandedSection: id });
  }

  const sections: AccordionSection[] = [
    { id: "chat", title: "Chat", render: () => <MainView /> },
    { id: "context", title: "Context", render: () => <ContextSection /> },
    {
      id: "index",
      title: "Index",
      badge: status ? `${status.state} · ${status.filesIndexed}` : undefined,
      render: () => <IndexSection />,
    },
    { id: "agents", title: "Agents", render: () => <AgentsSection /> },
    { id: "settings", title: "Settings", render: () => <SettingsView /> },
  ];

  return (
    <Accordion
      sections={sections}
      expandedId={expandedId}
      onExpand={(id) => expand(id as SidebarSection)}
    />
  );
}
