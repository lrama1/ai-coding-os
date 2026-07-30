import * as React from "react";

/**
 * Exclusive accordion — exactly one section is expanded at a time and it
 * takes ALL remaining vertical space. Clicking a collapsed header expands
 * it (and collapses the current one); clicking the expanded header does
 * nothing (there is no "all collapsed" state — an empty sidebar helps
 * nobody).
 *
 * This exists because native VS Code sidebar sections cannot do this: the
 * API has no way to collapse a sibling view, so multiple expanded sections
 * split the space and the user manages splitter handles by hand.
 */

export interface AccordionSection {
  id: string;
  title: string;
  /** Small counter/status text rendered right-aligned in the header. */
  badge?: string;
  render: () => React.ReactNode;
}

interface Props {
  sections: AccordionSection[];
  expandedId: string;
  onExpand: (id: string) => void;
}

export function Accordion({ sections, expandedId, onExpand }: Props) {
  // Track which sections have been opened at least once. Bodies are
  // mounted lazily (first expand) but NEVER unmounted afterwards — the
  // Chat section holds in-flight run state (progress, current run id)
  // that a collapse must not destroy. Collapsed bodies are hidden with
  // CSS, not removed.
  const [everExpanded, setEverExpanded] = React.useState<Set<string>>(() => new Set([expandedId]));
  React.useEffect(() => {
    setEverExpanded((prev) => (prev.has(expandedId) ? prev : new Set(prev).add(expandedId)));
  }, [expandedId]);

  return (
    <div className="accordion">
      {sections.map((s) => {
        const expanded = s.id === expandedId;
        return (
          <div key={s.id} className={`accordion-section${expanded ? " accordion-expanded" : ""}`}>
            <button
              className="accordion-header"
              onClick={() => onExpand(s.id)}
              aria-expanded={expanded}
              title={expanded ? s.title : `Show ${s.title}`}
            >
              <span className={`accordion-chevron${expanded ? " accordion-chevron-open" : ""}`}>›</span>
              <span className="accordion-title">{s.title}</span>
              {s.badge && <span className="accordion-badge">{s.badge}</span>}
            </button>
            {everExpanded.has(s.id) && (
              <div className="accordion-body" style={expanded ? undefined : { display: "none" }}>
                {s.render()}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
