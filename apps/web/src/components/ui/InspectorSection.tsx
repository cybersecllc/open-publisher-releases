/**
 * A collapsible Inspector section header (issue #270).
 *
 * The Inspector already had one of these for its long panels (`components/InspectorSection.tsx`,
 * issue #216), but it is welded to the section-persistence store. This is the primitive: no store,
 * no state, just `open` and `onOpenChange`, so a dialog or a future panel can use the same header
 * with the same spacing without adopting the Inspector's persisted collapse state.
 *
 * The header is a real `<button>` inside the `<h2>`: click, Enter and Space all toggle it, the
 * heading stays in heading navigation when the body is closed, and `aria-expanded` reports the
 * state while `aria-controls` points at the body it governs. The chevron is decorative
 * (`aria-hidden`); the state that matters lives on the button. A closed section keeps its header
 * and drops only its body — same behaviour and the same `gap-2` body rhythm as #216, so the two
 * cannot drift apart visually.
 */
import type { ReactNode } from "react";

export function InspectorSection({
  id,
  label,
  open,
  onOpenChange,
  children,
  hint,
  testId,
}: {
  /** Stable id for the section; the body's id and the toggle's test id derive from it. */
  id: string;
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  /** Optional one-line explanation shown under the header, open or closed. */
  hint?: ReactNode;
  testId?: string;
}) {
  const bodyId = `${id}-body`;

  return (
    <section data-testid={testId} data-open={open ? "true" : "false"}>
      <h2 className="mb-1 text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
        <button
          type="button"
          data-testid={`inspector-section-toggle-${id}`}
          aria-expanded={open}
          aria-controls={bodyId}
          title={`${open ? "Collapse" : "Expand"} ${label}`}
          onClick={() => onOpenChange(!open)}
          className="flex w-full items-center justify-between gap-1 uppercase hover:text-neutral-200"
        >
          <span>{label}</span>
          <span aria-hidden="true" className="text-[10px] text-neutral-400">
            {open ? "▾" : "▸"}
          </span>
        </button>
      </h2>
      {hint !== undefined && <p className="mb-1 text-[11px] text-neutral-400">{hint}</p>}
      {open && (
        <div id={bodyId} className="flex flex-col gap-2">
          {children}
        </div>
      )}
    </section>
  );
}
