/**
 * The offline icon picker, mounted inline in the Studio rail's Elements → Icons section (#210).
 *
 * Placement is the UX review note on the issue: the picker is a *drawer section*, not a modal, and
 * `Insert → Icon…` in the toolbar focuses this section instead of opening an overlay. The rail
 * owns where it is shown (`LeftStudioRail.tsx`); this component owns only the form.
 *
 * The geometry lives in `../lib/icons.ts`, already drawn inside the straight-segment subset
 * `@opub/pdf` paints (`packages/pdf/src/svg.ts`), so the thumbnail is rendered from the exact body
 * the insert serialises — a preview that looked different from the PDF would be the bug this design
 * avoids. The insert is ONE typed `CreateObject` command carrying the `AssetEntry`, so the frame and
 * its asset declaration land in the same undo step, exactly like a picked SVG.
 */
import { useEffect, useRef, useState } from "react";

import { useAssetStore } from "../io/assetStore.js";
import { ICON_FRAME_SIZE_PT, iconInsertAsset } from "../lib/iconInsert.js";
import {
  DEFAULT_ICON_COLOUR,
  ICONS,
  ICON_CATEGORIES,
  ICON_COLOUR_PATTERN,
  ICON_VIEW_BOX,
  filterIcons,
  findIcon,
  sanitizeIconBody,
  type IconCategory,
  type IconDefinition,
} from "../lib/icons.js";
import { createObjectCommand } from "../selection/objectActions.js";
import { useDocumentStore } from "../state/documentStore.js";
import { newObjectId } from "../state/newDocument.js";
import { showToast } from "../state/toastStore.js";

/** Swatches the colour field offers; the text field still accepts any `#RGB` / `#RRGGBB`. */
const SWATCHES: readonly string[] = [
  DEFAULT_ICON_COLOUR,
  "#ffffff",
  "#1d4ed8",
  "#0f766e",
  "#b91c1c",
  "#b45309",
  "#7e22ce",
  "#475569",
];

export interface IconPickerPanelProps {
  /**
   * Called after a successful insert. The rail uses it to move focus back to the page; a modal host
   * would use it to close. Optional, because the panel is useful with no host at all.
   */
  readonly onInserted?: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A thumbnail drawn from the exact body the insert serialises. */
function IconThumb({ icon, colour }: { icon: IconDefinition; colour: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${ICON_VIEW_BOX} ${ICON_VIEW_BOX}`}
      fill="none"
      stroke={colour}
      strokeWidth={2}
      className="h-6 w-6"
      // `sanitizeIconBody` admits only the geometry allowlist, so this cannot inject tags or handlers.
      dangerouslySetInnerHTML={{ __html: sanitizeIconBody(icon.body) }}
    />
  );
}

export function IconPickerPanel({ onInserted }: IconPickerPanelProps) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<IconCategory | null>(null);
  const [colour, setColour] = useState(DEFAULT_ICON_COLOUR);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [insertError, setInsertError] = useState<string | null>(null);
  const [insertedName, setInsertedName] = useState<string | null>(null);

  // The panel is mounted on demand (the rail renders it only while its section is showing), so
  // "a fresh open" is simply the mount: focus belongs in the search field, like every other
  // searchable rail section, and the defaults are the documented ones.
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const colourValid = ICON_COLOUR_PATTERN.test(colour.trim());
  const strokeColour = colourValid ? colour.trim() : DEFAULT_ICON_COLOUR;
  const matches = filterIcons(ICONS, query, category);
  const selected = selectedId === null ? undefined : findIcon(selectedId);

  const insert = (): void => {
    if (!colourValid) {
      setInsertError("Enter an icon color as #RGB or #RRGGBB.");
      return;
    }
    if (selected === undefined) {
      setInsertError("Choose an icon first.");
      return;
    }
    setInsertError(null);
    try {
      const { asset, bytes } = iconInsertAsset(selected, strokeColour);
      useAssetStore.getState().setAsset(asset.id, bytes);

      const state = useDocumentStore.getState();
      const page = state.document.pages[state.activePageIndex];
      if (page === undefined) {
        setInsertError("There is no active page to insert onto.");
        return;
      }
      const id = newObjectId("image");
      state.executeCommand(
        createObjectCommand({
          pageId: page.id,
          id,
          kind: "image",
          pageSetup: state.document.pageSetup,
          width: ICON_FRAME_SIZE_PT,
          height: ICON_FRAME_SIZE_PT,
          assetId: asset.id,
          asset,
        }),
      );
      state.setSelection([id]);
      setInsertedName(selected.name);
      showToast(`Inserted ${selected.name} icon.`, "success");
      onInserted?.();
    } catch (error) {
      setInsertError(errorMessage(error));
    }
  };

  return (
    <div data-testid="icon-panel" aria-label="Icons" className="flex flex-col gap-2">
      <input
        ref={searchRef}
        data-testid="icon-search"
        aria-label="Search icons"
        type="search"
        value={query}
        placeholder={`Search ${ICONS.length} icons…`}
        spellCheck={false}
        onChange={(event) => setQuery(event.target.value)}
        className="w-full rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
      />

      <div
        data-testid="icon-categories"
        role="radiogroup"
        aria-label="Icon categories"
        className="flex flex-wrap gap-1"
      >
        {ICON_CATEGORIES.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="radio"
            aria-checked={category === entry.id}
            data-testid={`icon-category-${entry.id}`}
            onClick={() => setCategory(category === entry.id ? null : entry.id)}
            className={`rounded border px-2 py-0.5 text-[10px] ${
              category === entry.id
                ? "border-sky-500 bg-sky-500/10 text-sky-200"
                : "border-neutral-600 text-neutral-300 hover:bg-neutral-700"
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      <div
        data-testid="icon-grid"
        role="listbox"
        aria-label="Icons"
        className="grid max-h-64 grid-cols-3 gap-1 overflow-y-auto"
      >
        {matches.map((icon) => (
          <button
            key={icon.id}
            type="button"
            role="option"
            aria-selected={icon.id === selectedId}
            aria-label={icon.name}
            data-testid={`icon-option-${icon.id}`}
            title={icon.name}
            onClick={() => setSelectedId(icon.id)}
            className={`flex flex-col items-center gap-1 rounded border px-1 py-1.5 ${
              icon.id === selectedId
                ? "border-sky-500 bg-sky-500/10"
                : "border-neutral-600 bg-neutral-900 hover:bg-neutral-700"
            }`}
          >
            <IconThumb icon={icon} colour={strokeColour} />
            <span className="max-w-full truncate text-[10px] text-neutral-300">{icon.name}</span>
          </button>
        ))}
      </div>

      {matches.length === 0 ? (
        <p data-testid="icon-empty" className="text-xs text-neutral-400">
          No icon matches “{query}”.
        </p>
      ) : null}

      <div className="flex items-center gap-2">
        <label htmlFor="icon-colour" className="text-xs text-neutral-300">
          Color
        </label>
        <input
          id="icon-colour"
          data-testid="icon-colour"
          aria-label="Icon color"
          type="text"
          value={colour}
          spellCheck={false}
          onChange={(event) => setColour(event.target.value)}
          className="w-20 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-[11px]"
        />
        <div className="flex flex-wrap gap-1" data-testid="icon-swatches">
          {SWATCHES.map((swatch) => (
            <button
              key={swatch}
              type="button"
              aria-label={`Use ${swatch}`}
              data-testid={`icon-swatch-${swatch.slice(1)}`}
              onClick={() => setColour(swatch)}
              className={`h-4 w-4 rounded border ${
                swatch === DEFAULT_ICON_COLOUR ? "border-neutral-500" : "border-neutral-400"
              }`}
              style={{ backgroundColor: swatch }}
            />
          ))}
        </div>
      </div>

      {!colourValid ? (
        <span className="text-xs text-red-400" role="alert">
          Use #RGB or #RRGGBB.
        </span>
      ) : null}

      {insertError !== null ? (
        <p data-testid="icon-error" role="alert" className="text-xs text-red-400">
          {insertError}
        </p>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="text-[11px] text-neutral-400">
          {selected === undefined ? "Choose an icon" : `Selected: ${selected.name}`}
        </span>
        <button
          type="button"
          data-testid="icon-insert"
          disabled={selected === undefined || !colourValid}
          onClick={insert}
          className="w-full rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Insert icon
        </button>
        {insertedName !== null ? (
          <span data-testid="icon-inserted" role="status" className="text-[11px] text-neutral-400">
            {insertedName} inserted — Ctrl+Z removes it.
          </span>
        ) : null}
      </div>
    </div>
  );
}
