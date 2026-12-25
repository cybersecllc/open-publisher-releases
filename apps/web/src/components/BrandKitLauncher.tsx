import { useState } from "react";

import { BrandKitPanel } from "./BrandKitPanel.js";

/**
 * Toolbar entry point for the Brand Kit (#207). Kept in its own component so `Toolbar.tsx` only
 * gains one element: the open/closed state, the anchor and the panel all live here.
 */
export function BrandKitLauncher() {
  const [open, setOpen] = useState(false);

  return (
    <div className="relative">
      <button
        type="button"
        data-testid="brand-kit-open"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Brand colours, fonts, snippets and colour themes"
        onClick={() => setOpen((value) => !value)}
        className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
      >
        Brand Kit ▾
      </button>
      <BrandKitPanel open={open} onClose={() => setOpen(false)} />
    </div>
  );
}
