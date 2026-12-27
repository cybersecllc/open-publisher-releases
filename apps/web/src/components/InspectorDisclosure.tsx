/**
 * A secondary Inspector group that starts collapsed (issue #584).
 *
 * `Link` and `Shadow` sit near the top of every selected object even when the object carries
 * neither, costing ~150px of scroll for controls the user is not using. This disclosure keeps the
 * same header/chevron language as `InspectorSection` (#216) but holds its open state locally: it is
 * only used for these two optional groups, which start open exactly when the selected object
 * already has a link or a shadow (`defaultOpen`) and otherwise stay out of the way.
 */

import { useState, type ReactNode } from "react";

export function InspectorDisclosure({
  label,
  testId,
  toggleTestId,
  defaultOpen = false,
  children,
}: {
  label: string;
  testId: string;
  toggleTestId: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section data-testid={testId} data-open={open ? "true" : "false"}>
      <h2 className="mb-1 text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
        <button
          type="button"
          data-testid={toggleTestId}
          aria-expanded={open}
          title={`${open ? "Collapse" : "Expand"} ${label}`}
          onClick={() => setOpen((current) => !current)}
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
