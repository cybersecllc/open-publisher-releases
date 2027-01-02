/**
 * A colour swatch button with a popover editor (issue #270).
 *
 * One primitive for every colour the Inspector edits, so fill, stroke, text and page-border fields
 * cannot drift into three different pickers. The popover holds:
 *
 *   - a native `<input type="color">`, which is the OS colour wheel;
 *   - a hex text field, for the value designers actually paste (`#4f46e5`, `4f46e5`, `4f4`);
 *   - a "None" toggle, because "no fill" is a real value and not the colour `#000000`;
 *   - a curated set of quick swatches, named for screen readers;
 *   - a Brand Kit slot. It takes an optional `brandSwatch` prop and renders a placeholder when
 *     there is none, so adopting a Brand Kit later is wiring a prop rather than rebuilding the
 *     picker. The slot deliberately imports nothing from the Brand Kit.
 *
 * The value is `string | null` — a normalized lowercase `#rrggbb`, or `null` for None. Nothing here
 * knows which schema field it edits; the caller passes `onChange` and stores the result through its
 * own typed Command, so a colour edit is undoable like any other.
 *
 * Controlled by construction (`open` + `onOpenChange`), which is what lets the keyboard contract be
 * tested without a DOM: `isPopoverCloseKey` is the Escape rule the popover's `onKeyDown` applies.
 */
import type { KeyboardEvent } from "react";

import { isEyeDropperSupported, pickColorFromScreen } from "../../lib/eyedropper.js";

/** A curated swatch: a normalized hex and the name a screen reader hears. */
export interface Swatch {
  readonly hex: string;
  readonly name: string;
}

/**
 * Quick swatches: ink and paper, three greys, then one of each print-safe hue. Kept small on
 * purpose — the hex field and the colour wheel are the precise tools.
 */
export const QUICK_SWATCHES: readonly Swatch[] = [
  { hex: "#111111", name: "Ink" },
  { hex: "#404040", name: "Charcoal" },
  { hex: "#737373", name: "Grey" },
  { hex: "#d4d4d4", name: "Silver" },
  { hex: "#ffffff", name: "Paper" },
  { hex: "#dc2626", name: "Red" },
  { hex: "#ea580c", name: "Orange" },
  { hex: "#ca8a04", name: "Amber" },
  { hex: "#16a34a", name: "Green" },
  { hex: "#0891b2", name: "Cyan" },
  { hex: "#2563eb", name: "Blue" },
  { hex: "#7c3aed", name: "Violet" },
];

/**
 * Normalizes user-entered colour text to `#rrggbb`, or `null` when it is not a colour.
 *
 * Accepts the `#` or not, in three digits (`#4f4` → `#44ff44`) or six, in either case, and always
 * answers lowercase so equal colours compare equal — `#4F46E5` and `4f46e5` must be one value.
 */
export function normalizeHexColor(input: string): string | null {
  // Defensive: this is fed straight from DOM values, which can be absent on a fresh popover.
  if (typeof input !== "string") return null;
  const text = input.trim().replace(/^#/, "");
  if (!/^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(text)) return null;
  const full =
    text.length === 3
      ? text
          .split("")
          .map((character) => character + character)
          .join("")
      : text;
  return `#${full.toLowerCase()}`;
}

/** The key that closes the popover. Escape only: no other key may dismiss an edit in progress. */
export const POPOVER_CLOSE_KEY = "Escape";

export function isPopoverCloseKey(key: string): boolean {
  return key === POPOVER_CLOSE_KEY;
}

export function ColorPopover({
  id,
  label,
  value,
  onChange,
  open,
  onOpenChange,
  brandSwatch = null,
  disabled = false,
  testId,
}: {
  /** Id of the trigger; the popover's hex field derives its own id from it. */
  id: string;
  label: string;
  /** Normalized `#rrggbb`, or `null` for None. */
  value: string | null;
  onChange: (value: string | null) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Brand Kit colour for the slot, when a kit is connected. `null` renders the empty slot. */
  brandSwatch?: string | null;
  /** Locked objects: the trigger is disabled and cannot open the popover. */
  disabled?: boolean;
  testId?: string;
}) {
  const labelId = `${id}-label`;
  const hexId = `${id}-hex`;

  function commitHex(input: HTMLInputElement): void {
    const hex = normalizeHexColor(input.value);
    if (hex === null) {
      // Not a colour: restore what the document holds instead of clearing the fill to a typo.
      input.value = value ?? "";
      return;
    }
    // Unchanged field: the popover auto-focuses the hex input, so clicking None or a swatch blurs
    // it with the current value still typed. Committing that would issue a second, identical
    // SetObjectStyle command before the click's own command — an extra undo step the user never
    // took (and a stale undo stack under the click).
    if (hex === value) {
      input.value = hex;
      return;
    }
    input.value = hex;
    onChange(hex);
  }

  return (
    <div className="relative flex items-center justify-between gap-2 py-0.5">
      <span id={labelId} className="text-neutral-400">
        {label}
      </span>
      <button
        type="button"
        id={id}
        data-testid={testId === undefined ? undefined : `${testId}-trigger`}
        aria-labelledby={labelId}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={`${label}: ${value ?? "None"} — choose a color`}
        onClick={() => onOpenChange(!open)}
        className="flex h-5 w-8 items-center justify-center overflow-hidden rounded border border-neutral-600 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {value === null ? (
          <span aria-hidden="true" className="text-[10px] text-neutral-400">
            None
          </span>
        ) : (
          <span aria-hidden="true" className="h-full w-full" style={{ backgroundColor: value }} />
        )}
        <span className="sr-only">{value ?? "None"}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={`${label} color`}
          data-testid={testId === undefined ? undefined : `${testId}-popover`}
          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
            if (!isPopoverCloseKey(event.key)) return;
            // Escape closes the popover, not the dialog that may contain it.
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }}
          className="absolute top-full right-0 z-20 mt-1 flex w-56 flex-col gap-2 rounded border border-neutral-600 bg-neutral-800 p-2 whitespace-normal shadow-lg"
        >
          <span className="flex items-center gap-2">
            <input
              type="color"
              aria-label={`${label} color wheel`}
              value={value ?? "#000000"}
              onChange={(event) => {
                const hex = normalizeHexColor(event.currentTarget.value);
                if (hex !== null) onChange(hex);
              }}
              className="h-6 w-8 cursor-pointer rounded border border-neutral-600 bg-neutral-900"
            />
            <label htmlFor={hexId} className="text-[11px] text-neutral-400">
              Hex
            </label>
            <input
              id={hexId}
              type="text"
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              data-testid={testId === undefined ? undefined : `${testId}-hex`}
              defaultValue={value ?? ""}
              placeholder="#rrggbb"
              onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                commitHex(event.currentTarget);
              }}
              onBlur={(event) => commitHex(event.currentTarget)}
              className="w-20 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 font-mono text-[11px] text-neutral-200"
            />
          </span>

          {/*
            EyeDropper (#484): a third way in, next to the wheel and the hex field. It samples the
            composited screen and commits the normalized `#rrggbb` through the same `onChange`, so
            the caller's typed command (and its undo step) is unchanged. Hidden where the platform
            has no `EyeDropper` — a button that cannot pick is worse than no button.
          */}
          {isEyeDropperSupported() && (
            <button
              type="button"
              data-testid={testId === undefined ? undefined : `${testId}-pick`}
              aria-label={`Pick ${label} from the screen`}
              title={`Pick ${label} from the screen`}
              onClick={() => {
                void pickColorFromScreen()
                  .then((hex) => {
                    if (hex !== null) onChange(hex);
                  })
                  // A picker that failed for any reason other than Escape leaves the value alone.
                  .catch(() => undefined);
              }}
              className="rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-200 hover:border-neutral-400"
            >
              Pick from screen
            </button>
          )}

          <button
            type="button"
            aria-pressed={value === null}
            data-testid={testId === undefined ? undefined : `${testId}-none`}
            onClick={() => onChange(null)}
            className="rounded border border-neutral-600 px-1 py-0.5 text-[11px] text-neutral-200 hover:border-neutral-400 aria-pressed:border-brand-600 aria-pressed:bg-brand-600 aria-pressed:text-white"
          >
            None
          </button>

          <div
            className="grid grid-cols-6 gap-1"
            role="group"
            aria-label={`${label} quick swatches`}
          >
            {QUICK_SWATCHES.map((swatch) => (
              <button
                key={swatch.hex}
                type="button"
                aria-label={`Use ${swatch.name}`}
                aria-pressed={value === swatch.hex}
                title={`${swatch.name} ${swatch.hex}`}
                onClick={() => onChange(swatch.hex)}
                style={{ backgroundColor: swatch.hex }}
                className="h-5 w-5 rounded border border-neutral-500 aria-pressed:ring-2 aria-pressed:ring-brand-600"
              />
            ))}
          </div>

          <div
            data-testid={testId === undefined ? undefined : `${testId}-brand-slot`}
            className="flex items-center gap-2 border-t border-neutral-700 pt-1.5"
          >
            <span className="text-[11px] text-neutral-400">Brand Kit</span>
            {brandSwatch === null ? (
              <span
                className="text-[11px] text-neutral-400"
                title="Connect a Brand Kit to pin its colors here"
              >
                not connected
              </span>
            ) : (
              <button
                type="button"
                aria-label={`Use brand color ${brandSwatch}`}
                aria-pressed={value === brandSwatch}
                onClick={() => onChange(brandSwatch)}
                style={{ backgroundColor: brandSwatch }}
                className="h-5 w-5 rounded border border-neutral-500 aria-pressed:ring-2 aria-pressed:ring-brand-600"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
