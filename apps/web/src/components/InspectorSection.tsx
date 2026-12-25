import type { ReactNode } from "react";

import {
  toggleSection,
  useInspectorSections,
  type InspectorSectionId,
} from "./inspectorSections.js";

/**
 * One collapsible Inspector section (issue #216).
 *
 * The header is a real `<button>`: click, Enter and Space all toggle it, and `aria-expanded`
 * reports the state to assistive tech. A closed section keeps its header (label + chevron) and
 * drops only its body, so a long panel such as Styles cannot push the sections below it off-screen.
 * The chevron is decorative (`aria-hidden`); the state that matters is on the button.
 */
export function InspectorSection({
  id,
  label,
  testId,
  children,
}: {
  id: InspectorSectionId;
  label: string;
  testId?: string;
  children: ReactNode;
}) {
  const state = useInspectorSections();
  const open = state[id];

  return (
    <section data-testid={testId} data-open={open ? "true" : "false"}>
      <h2 className="mb-1 text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
        <button
          type="button"
          data-testid={`inspector-section-toggle-${id}`}
          aria-expanded={open}
          title={`${open ? "Collapse" : "Expand"} ${label}`}
          onClick={() => toggleSection(id)}
          className="flex w-full items-center justify-between gap-1 uppercase hover:text-neutral-200"
        >
          <span>{label}</span>
          <span aria-hidden="true" className="text-[10px] text-neutral-400">
            {open ? "▾" : "▸"}
          </span>
        </button>
      </h2>
      {open && <div className="flex flex-col gap-2">{children}</div>}
    </section>
  );
}
