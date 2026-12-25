/**
 * Local-first Brand Kit (issue #207, docs/SPEC.md §3.4).
 *
 * A marketing user's brand colours and preferred heading/body faces are *session-adjacent* state:
 * they belong on this machine, not in the `.opub` document, so they survive a reload without ever
 * entering a file the user shares. The kit is therefore a small versioned record in `localStorage`
 * (the same storage the export dialog remembers its last options in), with an injectable storage
 * so the whole store — validation, cap, persistence, corrupt-record recovery — is unit-testable in
 * Node.
 *
 * Everything here is plain data and pure functions; {@link createBrandKitStore} is a Zustand
 * vanilla store, and {@link useBrandKitStore} is the React binding the panel and (later) the
 * Inspector swatch rows read. Nothing in this module touches the document: applying a brand colour
 * is still an ordinary `SetObjectStyle`/`UpdateNamedStyle` command issued by the caller.
 */
import { BUNDLED_FAMILIES, type BundledFamily } from "@opub/templates";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

/** `localStorage` key holding the whole kit; versioned by the record's `schemaVersion`. */
export const BRAND_KIT_STORAGE_KEY = "opub.brandKit";

/** Bumped when the persisted record changes shape; an older/newer record is ignored, not migrated. */
export const BRAND_KIT_SCHEMA_VERSION = 1;

/** The panel refuses a thirteenth colour rather than silently evicting the first one. */
export const MAX_BRAND_COLORS = 12;

/** `#RRGGBB` only: a brand swatch is opaque, so a hex with an alpha suffix is a typo. */
const HEX_COLOR = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** What an inline error says when the input is not a hex colour. */
export const BRAND_COLOR_ERROR = "Enter a hex colour like #1F6FEB.";

export interface BrandKit {
  /** Opaque `#RRGGBB` swatches in the order the user added them. */
  readonly colors: readonly string[];
  readonly headingFont: BundledFamily;
  readonly bodyFont: BundledFamily;
}

/** The kit a first-time user starts with: the bundled default face and no colours. */
export const DEFAULT_BRAND_KIT: BrandKit = {
  colors: [],
  headingFont: "Inter",
  bodyFont: "Inter",
};

/** The slice of `Storage` the kit needs, declared structurally so tests can inject a fake. */
export interface BrandKitStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export type BrandColorResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string };

export type AddBrandColorResult =
  | { readonly ok: true; readonly kit: BrandKit; readonly value: string }
  | { readonly ok: false; readonly error: string };

/**
 * Validates one hex input and returns it in the canonical `#RRGGBB` form the document model
 * requires (`ColorWithAlphaSchema`). Three-digit shorthand is expanded, case is normalised, and a
 * leading `#` is optional — the panel's input is the only place a user types a colour, so being
 * forgiving here removes a whole class of "why was my colour rejected" support questions.
 */
export function parseBrandColor(
  input: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const match = HEX_COLOR.exec(input.trim());
  if (match === null) return { ok: false, error: BRAND_COLOR_ERROR };
  const digits = match[1]!.toUpperCase();
  const expanded =
    digits.length === 3
      ? digits
          .split("")
          .map((digit) => `${digit}${digit}`)
          .join("")
      : digits;
  return { ok: true, value: `#${expanded}` };
}

/** True for a value that already satisfies {@link parseBrandColor} — used when reading storage. */
export function isBrandColor(value: unknown): value is string {
  return typeof value === "string" && parseBrandColor(value).ok;
}

function isBundledFamily(value: unknown): value is BundledFamily {
  return typeof value === "string" && (BUNDLED_FAMILIES as readonly string[]).includes(value);
}

/**
 * Adds a colour, refusing duplicates (case-insensitively) and a thirteenth swatch with an inline
 * message. Returns a new kit; the caller decides whether to persist it.
 */
export function addBrandColor(kit: BrandKit, input: string): AddBrandColorResult {
  const parsed = parseBrandColor(input);
  if (!parsed.ok) return parsed;
  if (kit.colors.some((color) => color.toUpperCase() === parsed.value)) {
    return { ok: false, error: `${parsed.value} is already a brand colour.` };
  }
  if (kit.colors.length >= MAX_BRAND_COLORS) {
    return { ok: false, error: `A Brand Kit holds at most ${MAX_BRAND_COLORS} colours.` };
  }
  return { ok: true, kit: { ...kit, colors: [...kit.colors, parsed.value] }, value: parsed.value };
}

/** Removes a colour; unknown colours are a no-op so a stale panel row cannot corrupt the kit. */
export function removeBrandColor(kit: BrandKit, color: string): BrandKit {
  const target = color.toUpperCase();
  return {
    ...kit,
    colors: kit.colors.filter((candidate: string) => candidate.toUpperCase() !== target),
  };
}

/** The swatch row an Inspector colour picker renders, in the order the user saved them. */
export function brandSwatches(kit: BrandKit): readonly string[] {
  return kit.colors;
}

/** The minimum an object exposes for the "can this take a brand fill?" rule. */
export interface BrandColorTarget {
  readonly type: string;
  readonly shapeKind?: string;
}

/**
 * `true` when a brand colour can be painted onto `object` as a fill: a text frame and a non-line /
 * non-arrow shape have a fillable interior, while an image, table or group has none and a line or
 * arrow has no fill to recolour.
 *
 * Kept here, not in the panel, so the rule is unit-tested with no DOM and the panel stays a thin
 * render over it — the same split the rest of this module follows.
 */
export function canTakeBrandFill(object: BrandColorTarget): boolean {
  if (object.type === "text") return true;
  if (object.type === "shape") return object.shapeKind !== "line" && object.shapeKind !== "arrow";
  return false;
}

/** True when the two kits hold the same colours and fonts (used to avoid a redundant write). */
export function sameBrandKit(left: BrandKit, right: BrandKit): boolean {
  return (
    left.headingFont === right.headingFont &&
    left.bodyFont === right.bodyFont &&
    left.colors.length === right.colors.length &&
    left.colors.every((color, index) => color === right.colors[index])
  );
}

/** The versioned record written to `localStorage`. */
export function serializeBrandKit(kit: BrandKit): string {
  return JSON.stringify({
    schemaVersion: BRAND_KIT_SCHEMA_VERSION,
    colors: kit.colors,
    headingFont: kit.headingFont,
    bodyFont: kit.bodyFont,
  });
}

/**
 * Reads a persisted kit defensively.
 *
 * The record is written by an older build, hand-edited, or half-written when the tab closed; none
 * of those may stop the editor from starting. A foreign schema version, invalid JSON, or a
 * non-object falls back to {@link DEFAULT_BRAND_KIT}; individual bad fields are dropped (invalid
 * colours, unknown faces) and the colour list is de-duplicated and capped.
 */
export function parsePersistedBrandKit(raw: string | null): BrandKit {
  if (raw === null) return DEFAULT_BRAND_KIT;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return DEFAULT_BRAND_KIT;
  }
  if (typeof value !== "object" || value === null) return DEFAULT_BRAND_KIT;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== BRAND_KIT_SCHEMA_VERSION) return DEFAULT_BRAND_KIT;

  const colors: string[] = [];
  if (Array.isArray(record.colors)) {
    for (const candidate of record.colors) {
      const parsed =
        typeof candidate === "string" ? parseBrandColor(candidate) : { ok: false as const };
      if (!parsed.ok) continue;
      if (colors.includes(parsed.value)) continue;
      colors.push(parsed.value);
      if (colors.length === MAX_BRAND_COLORS) break;
    }
  }

  return {
    colors,
    headingFont: isBundledFamily(record.headingFont)
      ? record.headingFont
      : DEFAULT_BRAND_KIT.headingFont,
    bodyFont: isBundledFamily(record.bodyFont) ? record.bodyFont : DEFAULT_BRAND_KIT.bodyFont,
  };
}

/** Reads the kit, treating an unavailable or hostile storage as "no kit yet". */
export function loadBrandKit(storage: BrandKitStorage | null): BrandKit {
  if (storage === null) return DEFAULT_BRAND_KIT;
  try {
    return parsePersistedBrandKit(storage.getItem(BRAND_KIT_STORAGE_KEY));
  } catch {
    return DEFAULT_BRAND_KIT;
  }
}

/** Writes the kit; a quota or private-mode failure is swallowed (the in-memory kit still works). */
export function saveBrandKit(storage: BrandKitStorage | null, kit: BrandKit): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(BRAND_KIT_STORAGE_KEY, serializeBrandKit(kit));
    return true;
  } catch {
    return false;
  }
}

/** What the panel and the Inspector swatch rows read. */
export interface BrandKitApi extends BrandKit {
  addColor: (input: string) => BrandColorResult;
  removeColor: (color: string) => void;
  setHeadingFont: (family: BundledFamily) => void;
  setBodyFont: (family: BundledFamily) => void;
  /** Replaces the whole kit (used when another tab's change is adopted, or by tests). */
  replace: (kit: BrandKit) => void;
}

/**
 * Builds a kit store over `storage`. The store owns no React; the module-level
 * {@link brandKitStore} is the one the app renders from, so a test can build an isolated store on
 * a fake storage and prove persistence across a simulated reload.
 */
export function createBrandKitStore(storage: BrandKitStorage | null) {
  const initial = loadBrandKit(storage);
  return createStore<BrandKitApi>()((set, get) => {
    const commit = (kit: BrandKit): void => {
      set({ colors: kit.colors, headingFont: kit.headingFont, bodyFont: kit.bodyFont });
      saveBrandKit(storage, kit);
    };
    return {
      colors: initial.colors,
      headingFont: initial.headingFont,
      bodyFont: initial.bodyFont,

      addColor: (input) => {
        const result = addBrandColor(get(), input);
        if (!result.ok) return result;
        commit(result.kit);
        return { ok: true, value: result.value };
      },

      removeColor: (color) => {
        const next = removeBrandColor(get(), color);
        if (next.colors.length === get().colors.length) return;
        commit(next);
      },

      setHeadingFont: (family) => {
        if (!isBundledFamily(family)) return;
        commit({ colors: get().colors, headingFont: family, bodyFont: get().bodyFont });
      },

      setBodyFont: (family) => {
        if (!isBundledFamily(family)) return;
        commit({ colors: get().colors, headingFont: get().headingFont, bodyFont: family });
      },

      replace: (kit) => {
        const normalized: BrandKit = {
          colors: kit.colors.filter(isBrandColor).slice(0, MAX_BRAND_COLORS),
          headingFont: isBundledFamily(kit.headingFont)
            ? kit.headingFont
            : DEFAULT_BRAND_KIT.headingFont,
          bodyFont: isBundledFamily(kit.bodyFont) ? kit.bodyFont : DEFAULT_BRAND_KIT.bodyFont,
        };
        if (sameBrandKit(normalized, get())) return;
        commit(normalized);
      },
    };
  });
}

/** `localStorage`, or nothing where there is no DOM (SSR, a Node test, a blocked storage). */
function browserStorage(): BrandKitStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The app's single kit store — loaded once at module import, so the first paint already has it. */
export const brandKitStore = createBrandKitStore(browserStorage());

/** React binding over {@link brandKitStore}: `useBrandKitStore((kit) => kit.colors)`. */
export function useBrandKitStore<T>(selector: (state: BrandKitApi) => T): T {
  return useStore(brandKitStore, selector);
}
